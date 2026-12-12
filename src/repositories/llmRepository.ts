import { DatabaseSync } from 'node:sqlite';
import { Logger } from '../services/logger.service';

/**
 * Chat-intelligence persistence — everything the local-LLM chat analysis /
 * moderation / recap pipeline needs, in its own repository (like GrantRepository)
 * so StreamerStateRepository stays focused. One DB file (WAL), multi-connection
 * safe. All tables live in the same SQLite database path as the rest of the app.
 *
 * Tables:
 *  - llm_endpoints      one row per model endpoint (primary / verifier, admin CRUD)
 *  - channel_config     per-channel analysis settings (window, rules, glossary, categories)
 *  - llm_requests       telemetry per LLM request (usage + llama.cpp timings)
 *  - chat_recaps        LLM window summaries (drive !recap / welcome flavor)
 *  - chat_flags         flagged messages awaiting human review (verdict state machine)
 *  - chat_channel_stats daily deterministic aggregates ("counting in SQL, never in the model")
 *  - clip_entries       crawled Twitch clips + optional LLM captions
 */

export interface LlmEndpointRow {
    name: string;
    base_url: string;
    model: string | null;
    api_key_env: string | null;
    max_concurrency: number;
    context_tokens: number;
    max_output_tokens: number;
    temperature: number;
    timeout_seconds: number;
    supports_images: number;
    enabled: number;
    updated_at: string | null;
}

export interface ChannelConfigRow {
    channel: string;
    window_minutes: number;
    max_messages: number;
    rules_text: string;
    emote_glossary: string | null;   // JSON {}
    categories: string | null;       // JSON []
    enabled: number;
}

export interface ChatFlagRow {
    id: number;
    channel: string;
    msg_id: string | null;
    user_id: string | null;
    username: string | null;
    category: string | null;
    rule_violation: number;
    reason: string | null;
    evidence: string | null;
    message: string | null;
    confidence: number;
    verdict: string; // pending | verified | dismissed | review
    second_opinion: string | null;   // JSON {endpoint, answer, confidence, created_at}
    created_at: string;
}

export const DEFAULT_CATEGORIES = ['on_topic', 'question_to_streamer', 'off_topic', 'self_promotion', 'spam_or_scam', 'harassment'];
export const DEFAULT_WINDOW_MINUTES = 60;
export const DEFAULT_MAX_MESSAGES = 150;

/**
 * Seeded channel rules for every new channel_config row — so nobody has to
 * write per-channel rules. A global override (bot_settings channel_rules_default)
 * can replace this everywhere; an explicit per-channel rules_text always wins.
 */
export const DEFAULT_CHANNEL_RULES = [
    'Washodo community channel — friends hang out to talk about the stream, VODs, games, anime, and life. Be kind and welcoming; this is a 24/7 VOD replay channel when nobody is live.',
    'Allowed and welcome: on-topic talk, questions for the streamer or bot, small talk, sharing hype — and showing off your art: sketches, screenshots, or sharing your commissions is fine and encouraged.',
    'Not allowed: spam or repeating the same message; harassment, insults, or attacks on anyone (streamer, mods, or other viewers); mass-advertising — including repeatedly dropping commission prices, waiting-list promos, or store links across many messages; links to shops, gambling, or crypto; scams, phishing, or "free drops" offers.',
].join('\n');

/**
 * Recommended endpoint settings per role — shown as guidance in the admin form
 * (Warden → Chat LLM) and never enforced. Each field gets its own one-line
 * reason so the hints read distinctly instead of repeating a role blurb.
 */
export const ENDPOINT_ROLE_SUGGESTIONS: Record<string, Record<string, { value: number, note: string }>> = {
    primary: {
        max_output_tokens: { value: 2048, note: 'the analysis job caps replies at 256 tokens; this ceiling only matters for future on-demand text' },
        temperature: { value: 0.2, note: 'low + consistent temperature keeps classification and summaries factual, not creative' },
        timeout_seconds: { value: 600, note: 'local llama.cpp queues behind other agents — ten minutes covers cold loads and busy windows' },
    },
    verifier: {
        max_output_tokens: { value: 2048, note: 'only short structured second opinions flow here, on demand — 2048 is plenty' },
        temperature: { value: 0.2, note: 'deterministic by design: the verifier judges, it does not riff' },
        timeout_seconds: { value: 600, note: 'same batch-friendly ceiling; verifier calls are rare, so a generous cap is free' },
    },
};

export class LlmRepository {
    private db: DatabaseSync | null = null;
    private dbPath = process.env.DATABASE_PATH || './data/streamers.db';

    /** Open the DB + make sure every table exists (idempotent migrations). */
    async init(): Promise<void> {
        this.db = new DatabaseSync(this.dbPath);
        try {
            this.db.exec('PRAGMA journal_mode = WAL');
            this.db.exec('PRAGMA synchronous = NORMAL');
        } catch (err) {
            Logger.warn('LlmRepository', `WAL journal mode unavailable; using default. | Context: ${(err as Error)?.message}`);
        }
        this.db.exec('PRAGMA busy_timeout = 5000');

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS llm_endpoints (
                name TEXT PRIMARY KEY,
                base_url TEXT NOT NULL,
                model TEXT,
                api_key_env TEXT,
                max_concurrency INTEGER DEFAULT 1,
                context_tokens INTEGER DEFAULT 8192,
                max_output_tokens INTEGER DEFAULT 1024,
                temperature REAL DEFAULT 0.2,
                timeout_seconds INTEGER DEFAULT 300,
                supports_images INTEGER DEFAULT 0,
                enabled INTEGER DEFAULT 1,
                updated_at TEXT
            )
        `);

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS channel_config (
                channel TEXT PRIMARY KEY,
                window_minutes INTEGER DEFAULT 60,
                max_messages INTEGER DEFAULT 150,
                rules_text TEXT DEFAULT '',
                emote_glossary TEXT,
                categories TEXT,
                enabled INTEGER DEFAULT 1,
                updated_at TEXT
            )
        `);

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS llm_requests (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                endpoint TEXT,
                channel TEXT,
                window_start TEXT,
                window_end TEXT,
                prompt_tokens INTEGER,
                completion_tokens INTEGER,
                prompt_per_second REAL,
                predicted_per_second REAL,
                duration_ms INTEGER,
                status TEXT,
                created_at TEXT
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_llm_requests_created ON llm_requests (created_at)');

        // Endpoint health-check history — every time "Test" is pressed, the
        // result lands here so the current row and the history stay visible.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS llm_health_checks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                endpoint TEXT,
                ok INTEGER DEFAULT 0,
                detail TEXT,
                ms INTEGER,
                created_at TEXT
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_llm_health_checks_created ON llm_health_checks (endpoint, created_at)');

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS chat_recaps (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                channel TEXT NOT NULL,
                window_start TEXT,
                window_end TEXT,
                summary TEXT NOT NULL,
                highlights TEXT,
                model TEXT,
                created_at TEXT
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_chat_recaps_channel ON chat_recaps (channel, created_at)');

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS chat_flags (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                channel TEXT NOT NULL,
                msg_id TEXT,
                user_id TEXT,
                username TEXT,
                category TEXT,
                rule_violation INTEGER DEFAULT 0,
                reason TEXT,
                evidence TEXT,
                message TEXT,
                confidence REAL DEFAULT 0,
                verdict TEXT DEFAULT 'pending',
                second_opinion TEXT,
                created_at TEXT
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_chat_flags_verdict ON chat_flags (verdict, channel)');

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS chat_channel_stats (
                channel TEXT NOT NULL,
                day TEXT NOT NULL,
                unique_chatters INTEGER DEFAULT 0,
                total_messages INTEGER DEFAULT 0,
                top_chatters TEXT,
                top_emotes TEXT,
                peak_hour INTEGER,
                PRIMARY KEY (channel, day)
            )
        `);

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS clip_entries (
                clip_id TEXT PRIMARY KEY,
                channel TEXT NOT NULL,
                title TEXT,
                url TEXT,
                thumbnail TEXT,
                creator TEXT,
                views INTEGER DEFAULT 0,
                clipped_at TEXT,
                caption TEXT,
                tags TEXT,
                spike_hour INTEGER,
                created_at TEXT
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_clip_entries_channel ON clip_entries (channel, created_at)');
    }

    // ----- llm_endpoints ------------------------------------------------------

    getEndpoints(): LlmEndpointRow[] {
        if (!this.db) return [];
        return (this.db.prepare('SELECT * FROM llm_endpoints ORDER BY name').all() as unknown as LlmEndpointRow[]) || [];
    }

    getEndpoint(name: string): LlmEndpointRow | null {
        if (!this.db || !name) return null;
        const row = this.db.prepare('SELECT * FROM llm_endpoints WHERE name = ?').get(String(name).trim()) as LlmEndpointRow | undefined;
        return row || null;
    }

    /** The configured endpoint for a purpose by name (empty → primary). */
    getEnabledEndpoint(name?: string | null): LlmEndpointRow | null {
        const row = this.getEndpoint(name && String(name).trim() ? String(name).trim() : 'primary');
        return row && Number(row.enabled) === 1 ? row : null;
    }

    saveEndpoint(e: {
        name: string;
        base_url: string;
        model?: string | null;
        api_key_env?: string | null;
        max_concurrency?: number;
        context_tokens?: number;
        max_output_tokens?: number;
        temperature?: number;
        timeout_seconds?: number;
        supports_images?: boolean;
        enabled?: boolean;
    }): void {
        if (!this.db) throw new Error('Database not initialized');
        const n = (v: any, def: number) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? Math.round(x) : def; };
        this.db.prepare(`
            INSERT INTO llm_endpoints
                (name, base_url, model, api_key_env, max_concurrency, context_tokens, max_output_tokens, temperature, timeout_seconds, supports_images, enabled, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(name) DO UPDATE SET
                base_url = excluded.base_url, model = excluded.model, api_key_env = excluded.api_key_env,
                max_concurrency = excluded.max_concurrency, context_tokens = excluded.context_tokens,
                max_output_tokens = excluded.max_output_tokens, temperature = excluded.temperature,
                timeout_seconds = excluded.timeout_seconds, supports_images = excluded.supports_images,
                enabled = excluded.enabled, updated_at = excluded.updated_at
        `).run(
            String(e.name || '').trim(),
            String(e.base_url || '').trim(),
            e.model ? String(e.model).trim() : null,
            e.api_key_env ? String(e.api_key_env).trim() : null,
            n(e.max_concurrency, 1),
            n(e.context_tokens, 8192),
            n(e.max_output_tokens, 1024),
            Number.isFinite(Number(e.temperature)) ? Number(e.temperature) : 0.2,
            n(e.timeout_seconds, 300),
            e.supports_images ? 1 : 0,
            e.enabled === false ? 0 : 1,
            new Date().toISOString(),
        );
    }

    removeEndpoint(name: string): void {
        if (!this.db) return;
        this.db.prepare('DELETE FROM llm_endpoints WHERE name = ?').run(String(name || '').trim());
    }

    setEndpointEnabled(name: string, enabled: boolean): void {
        if (!this.db) return;
        this.db.prepare('UPDATE llm_endpoints SET enabled = ?, updated_at = ? WHERE name = ?')
            .run(enabled ? 1 : 0, new Date().toISOString(), String(name || '').trim());
    }

    // ----- channel_config -----------------------------------------------------

    getChannelConfigs(): ChannelConfigRow[] {
        if (!this.db) return [];
        return (this.db.prepare('SELECT * FROM channel_config ORDER BY channel').all() as unknown as ChannelConfigRow[]) || [];
    }

    getChannelConfig(channel: string): ChannelConfigRow | null {
        if (!this.db) return null;
        const row = this.db.prepare('SELECT * FROM channel_config WHERE channel = ?')
            .get(String(channel || '').toLowerCase().replace(/^#/, '')) as ChannelConfigRow | undefined;
        return row || null;
    }

    upsertChannelConfig(cfg: {
        channel: string;
        window_minutes?: number;
        max_messages?: number;
        rules_text?: string;
        emote_glossary?: Record<string, string> | null;
        categories?: string[] | null;
        enabled?: boolean;
    }, defaultRules?: string | null): ChannelConfigRow {
        if (!this.db) throw new Error('Database not initialized');
        const ch = String(cfg.channel || '').toLowerCase().replace(/^#/, '').trim();
        const n = (v: any, def: number) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? Math.round(x) : def; };
        const existing = this.getChannelConfig(ch) || ({} as ChannelConfigRow);
        const isNew = !(existing as any).channel;
        const categories = cfg.categories !== undefined && cfg.categories !== null ? JSON.stringify(Array.isArray(cfg.categories) ? cfg.categories : DEFAULT_CATEGORIES) : (existing.categories || JSON.stringify(DEFAULT_CATEGORIES));
        const glossary = cfg.emote_glossary !== undefined && cfg.emote_glossary !== null ? JSON.stringify(cfg.emote_glossary) : (existing.emote_glossary || null);
        // New rows get the default rules (built-in or the global override from
        // bot_settings); existing rows keep what they already have.
        const rules = cfg.rules_text !== undefined && cfg.rules_text !== null
            ? String(cfg.rules_text)
            : String(existing.rules_text || (isNew ? (defaultRules || DEFAULT_CHANNEL_RULES) : ''));
        this.db.prepare(`
            INSERT INTO channel_config
                (channel, window_minutes, max_messages, rules_text, emote_glossary, categories, enabled, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(channel) DO UPDATE SET
                window_minutes = excluded.window_minutes, max_messages = excluded.max_messages,
                rules_text = excluded.rules_text, emote_glossary = excluded.emote_glossary,
                categories = excluded.categories, enabled = excluded.enabled, updated_at = excluded.updated_at
        `).run(
            ch,
            n(cfg.window_minutes ?? existing.window_minutes, DEFAULT_WINDOW_MINUTES),
            n(cfg.max_messages ?? existing.max_messages, DEFAULT_MAX_MESSAGES),
            rules,
            glossary,
            categories,
            cfg.enabled === undefined ? (Number(existing.enabled) !== 0 ? 1 : 1) : (cfg.enabled ? 1 : 0),
            new Date().toISOString(),
        );
        const row = this.getChannelConfig(ch) as ChannelConfigRow;
        return row;
    }

    // ----- llm_requests -------------------------------------------------------

    logLlmRequest(e: {
        endpoint: string;
        channel?: string | null;
        windowStart?: string | null;
        windowEnd?: string | null;
        promptTokens?: number | null;
        completionTokens?: number | null;
        promptPerSecond?: number | null;
        predictedPerSecond?: number | null;
        durationMs?: number | null;
        status: string;
    }): void {
        if (!this.db) return;
        const num = (v: any) => { const x = Number(v); return Number.isFinite(x) && x >= 0 ? x : null; };
        this.db.prepare(`
            INSERT INTO llm_requests
                (endpoint, channel, window_start, window_end, prompt_tokens, completion_tokens, prompt_per_second, predicted_per_second, duration_ms, status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            String(e.endpoint || ''),
            e.channel ? String(e.channel).toLowerCase().replace(/^#/, '') : null,
            e.windowStart || null,
            e.windowEnd || null,
            num(e.promptTokens),
            num(e.completionTokens),
            num(e.promptPerSecond),
            num(e.predictedPerSecond),
            num(e.durationMs),
            String(e.status || 'ok'),
            new Date().toISOString(),
        );
    }

    listLlmRequests(opts: { limit?: number; endpoint?: string | null; channel?: string | null } = {}): Array<Record<string, any>> {
        if (!this.db) return [];
        const limit = Math.min(500, Math.max(1, Number(opts.limit) || 100));
        const where: string[] = [];
        const params: any[] = [];
        if (opts.endpoint) { where.push('endpoint = ?'); params.push(String(opts.endpoint)); }
        if (opts.channel) { where.push('channel = ?'); params.push(String(opts.channel).toLowerCase().replace(/^#/, '')); }
        const sql = `SELECT * FROM llm_requests ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`;
        params.push(limit);
        return this.db.prepare(sql).all(...params) as unknown as Array<Record<string, any>>;
    }

    // ----- llm_health_checks ---------------------------------------------------

    /** Record one endpoint health-check result (the admin "Test" button). */
    logHealthCheck(e: { endpoint: string; ok: boolean; detail?: string | null; ms?: number }): void {
        if (!this.db) return;
        this.db.prepare(`
            INSERT INTO llm_health_checks (endpoint, ok, detail, ms, created_at)
            VALUES (?, ?, ?, ?, ?)
        `).run(
            String(e.endpoint || ''),
            e.ok ? 1 : 0,
            e.detail ? String(e.detail).slice(0, 400) : null,
            Number.isFinite(Number(e.ms)) ? Number(e.ms) : null,
            new Date().toISOString(),
        );
    }

    /** Recent health checks, newest first. */
    listHealthChecks(opts: { limit?: number; endpoint?: string | null } = {}): Array<Record<string, any>> {
        if (!this.db) return [];
        const limit = Math.min(200, Math.max(1, Number(opts.limit) || 20));
        const where: string[] = [];
        const params: any[] = [];
        if (opts.endpoint) { where.push('endpoint = ?'); params.push(String(opts.endpoint)); }
        const sql = `SELECT * FROM llm_health_checks ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`;
        params.push(limit);
        return this.db.prepare(sql).all(...params) as unknown as Array<Record<string, any>>;
    }

    // ----- chat_recaps --------------------------------------------------------

    insertRecap(e: { channel: string; windowStart: string; windowEnd: string; summary: string; highlights?: string[] | null; model?: string | null }): void {
        if (!this.db) return;
        this.db.prepare(`
            INSERT INTO chat_recaps (channel, window_start, window_end, summary, highlights, model, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
            String(e.channel || '').toLowerCase().replace(/^#/, ''),
            e.windowStart || null,
            e.windowEnd || null,
            String(e.summary || ''),
            Array.isArray(e.highlights) && e.highlights.length ? JSON.stringify(e.highlights) : null,
            e.model || null,
            new Date().toISOString(),
        );
    }

    getLatestRecap(channel: string): Record<string, any> | null {
        if (!this.db) return null;
        const row = this.db.prepare('SELECT * FROM chat_recaps WHERE channel = ? ORDER BY id DESC LIMIT 1')
            .get(String(channel || '').toLowerCase().replace(/^#/, '')) as Record<string, any> | undefined;
        return row || null;
    }

    listRecaps(opts: { limit?: number; channel?: string | null } = {}): Array<Record<string, any>> {
        if (!this.db) return [];
        const limit = Math.min(500, Math.max(1, Number(opts.limit) || 100));
        const where: string[] = [];
        const params: any[] = [];
        if (opts.channel) { where.push('channel = ?'); params.push(String(opts.channel).toLowerCase().replace(/^#/, '')); }
        const sql = `SELECT * FROM chat_recaps ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`;
        params.push(limit);
        return this.db.prepare(sql).all(...params) as unknown as Array<Record<string, any>>;
    }

    // ----- chat_flags ---------------------------------------------------------

    insertFlag(e: {
        channel: string;
        msg_id?: string | null;
        user_id?: string | null;
        username?: string | null;
        category: string;
        ruleViolation: boolean;
        reason?: string | null;
        evidence?: string | null;
        message?: string | null;
        confidence?: number;
    }): void {
        if (!this.db) return;
        this.db.prepare(`
            INSERT INTO chat_flags (channel, msg_id, user_id, username, category, rule_violation, reason, evidence, message, confidence, verdict, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
        `).run(
            String(e.channel || '').toLowerCase().replace(/^#/, ''),
            e.msg_id || null,
            e.user_id || null,
            e.username || null,
            String(e.category || ''),
            e.ruleViolation ? 1 : 0,
            e.reason || null,
            e.evidence || null,
            e.message || null,
            Number.isFinite(Number(e.confidence)) ? Number(e.confidence) : 0,
            new Date().toISOString(),
        );
    }

    listFlags(opts: { limit?: number; channel?: string | null; verdict?: string | null } = {}): ChatFlagRow[] {
        if (!this.db) return [];
        const limit = Math.min(300, Math.max(1, Number(opts.limit) || 100));
        const where: string[] = [];
        const params: any[] = [];
        if (opts.channel) { where.push('channel = ?'); params.push(String(opts.channel).toLowerCase().replace(/^#/, '')); }
        if (opts.verdict) { where.push('verdict = ?'); params.push(String(opts.verdict)); }
        const sql = `SELECT * FROM chat_flags ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`;
        params.push(limit);
        return (this.db.prepare(sql).all(...params) as unknown as ChatFlagRow[]) || [];
    }

    getFlag(id: number): ChatFlagRow | null {
        if (!this.db) return null;
        const row = this.db.prepare('SELECT * FROM chat_flags WHERE id = ?').get(Number(id)) as ChatFlagRow | undefined;
        return row || null;
    }

    countFlags(verdict?: string | null): number {
        if (!this.db) return 0;
        if (verdict) {
            const row = this.db.prepare('SELECT COUNT(*) AS c FROM chat_flags WHERE verdict = ?').get(verdict) as { c: number };
            return Number(row?.c || 0);
        }
        const row = this.db.prepare('SELECT COUNT(*) AS c FROM chat_flags').get() as { c: number };
        return Number(row?.c || 0);
    }

    setFlagVerdict(id: number, verdict: 'verified' | 'dismissed' | 'review' | 'pending', secondOpinion?: Record<string, any> | null): void {
        if (!this.db) return;
        this.db.prepare('UPDATE chat_flags SET verdict = ?, second_opinion = ? WHERE id = ?')
            .run(verdict, secondOpinion ? JSON.stringify(secondOpinion) : null, Number(id));
    }

    // ----- chat_channel_stats -------------------------------------------------

    upsertChannelStats(e: { channel: string; day: string; uniqueChatters: number; totalMessages: number; topChatters?: Array<{ username: string, count: number }> | null; topEmotes?: Array<{ emote: string, count: number }> | null; peakHour?: number | null }): void {
        if (!this.db) return;
        this.db.prepare(`
            INSERT INTO chat_channel_stats (channel, day, unique_chatters, total_messages, top_chatters, top_emotes, peak_hour)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(channel, day) DO UPDATE SET
                unique_chatters = excluded.unique_chatters, total_messages = excluded.total_messages,
                top_chatters = excluded.top_chatters, top_emotes = excluded.top_emotes, peak_hour = excluded.peak_hour
        `).run(
            String(e.channel || '').toLowerCase().replace(/^#/, ''),
            String(e.day || ''),
            Number(e.uniqueChatters) || 0,
            Number(e.totalMessages) || 0,
            Array.isArray(e.topChatters) && e.topChatters.length ? JSON.stringify(e.topChatters) : null,
            Array.isArray(e.topEmotes) && e.topEmotes.length ? JSON.stringify(e.topEmotes) : null,
            e.peakHour ?? null,
        );
    }

    getChannelStats(channel: string, days = 14): Array<Record<string, any>> {
        if (!this.db) return [];
        const cutoff = new Date(Date.now() - Number(days) * 86400000).toISOString().slice(0, 10);
        return (this.db.prepare('SELECT * FROM chat_channel_stats WHERE channel = ? AND day >= ? ORDER BY day DESC LIMIT 60')
            .all(String(channel || '').toLowerCase().replace(/^#/, ''), cutoff) as unknown as Array<Record<string, any>>) || [];
    }

    // ----- clip_entries -------------------------------------------------------

    upsertClip(e: {
        clip_id: string;
        channel: string;
        title?: string | null;
        url?: string | null;
        thumbnail?: string | null;
        creator?: string | null;
        views?: number;
        clippedAt?: string | null;
        caption?: string | null;
        tags?: string[] | null;
        spikeHour?: number | null;
    }): void {
        if (!this.db) return;
        this.db.prepare(`
            INSERT INTO clip_entries (clip_id, channel, title, url, thumbnail, creator, views, clipped_at, caption, tags, spike_hour, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(clip_id) DO UPDATE SET
                views = excluded.views, caption = excluded.caption, tags = excluded.tags, spike_hour = excluded.spike_hour
        `).run(
            String(e.clip_id || ''),
            String(e.channel || '').toLowerCase().replace(/^#/, ''),
            e.title || null,
            e.url || null,
            e.thumbnail || null,
            e.creator || null,
            Number(e.views) || 0,
            e.clippedAt || null,
            e.caption || null,
            Array.isArray(e.tags) && e.tags.length ? JSON.stringify(e.tags) : null,
            e.spikeHour ?? null,
            new Date().toISOString(),
        );
    }

    clipExists(clipId: string): boolean {
        if (!this.db) return false;
        const row = this.db.prepare('SELECT 1 FROM clip_entries WHERE clip_id = ?').get(String(clipId || '')) as { 1: number } | undefined;
        return Boolean(row);
    }

    listClips(opts: { limit?: number; channel?: string | null } = {}): Array<Record<string, any>> {
        if (!this.db) return [];
        const limit = Math.min(300, Math.max(1, Number(opts.limit) || 100));
        const where: string[] = [];
        const params: any[] = [];
        if (opts.channel) { where.push('channel = ?'); params.push(String(opts.channel).toLowerCase().replace(/^#/, '')); }
        const sql = `SELECT * FROM clip_entries ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY clipped_at DESC, created_at DESC LIMIT ?`;
        params.push(limit);
        return this.db.prepare(sql).all(...params) as unknown as Array<Record<string, any>>;
    }

    // ----- chat_messages reads (same DB; newest-first, bounded) -----------------

    /** Captured messages for a channel since an ISO timestamp (newest-first). */
    listMessagesSince(channel: string, sinceIso: string | null, limit = 1000): Array<Record<string, any>> {
        if (!this.db) return [];
        const ch = String(channel || '').toLowerCase().replace(/^#/, '').trim();
        if (!ch) return [];
        const lim = Math.min(5000, Math.max(1, Number(limit) || 1000));
        const sql = sinceIso
            ? 'SELECT * FROM chat_messages WHERE channel = ? AND tmi_sent_ts IS NOT NULL AND tmi_sent_ts >= ? ORDER BY tmi_sent_ts DESC LIMIT ?'
            : 'SELECT * FROM chat_messages WHERE channel = ? ORDER BY tmi_sent_ts DESC LIMIT ?';
        const params: any[] = sinceIso
            ? [ch, new Date(sinceIso).getTime(), lim]
            : [ch, lim];
        try {
            return this.db.prepare(sql).all(...params) as unknown as Array<Record<string, any>>;
        } catch {
            // Fallback for rows with NULL tmi_sent_ts (older captures): use created_at.
            const sql2 = sinceIso
                ? 'SELECT * FROM chat_messages WHERE channel = ? AND created_at >= ? ORDER BY created_at DESC LIMIT ?'
                : 'SELECT * FROM chat_messages WHERE channel = ? ORDER BY created_at DESC LIMIT ?';
            const params2: any[] = sinceIso ? [ch, sinceIso, lim] : [ch, lim];
            return (this.db.prepare(sql2).all(...params2) as unknown as Array<Record<string, any>>) || [];
        }
    }

    /** How many messages landed between two ISO timestamps (burst/spike checks). */
    countMessagesBetween(channel: string, fromIso: string, toIso: string): number {
        if (!this.db) return 0;
        const ch = String(channel || '').toLowerCase().replace(/^#/, '').trim();
        if (!ch) return 0;
        const from = new Date(fromIso).getTime();
        const to = new Date(toIso).getTime();
        if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return 0;
        const row = this.db.prepare(
            'SELECT COUNT(*) AS c FROM chat_messages WHERE channel = ? AND tmi_sent_ts IS NOT NULL AND tmi_sent_ts BETWEEN ? AND ?'
        ).get(ch, from, to) as { c: number } | undefined;
        return Number(row?.c || 0);
    }
}
