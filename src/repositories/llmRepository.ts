import { DatabaseSync } from 'node:sqlite';
import fs from 'fs';
import { Logger } from '../services/logger.service';

/**
 * Chat-intelligence persistence — everything the local-LLM chat analysis /
 * moderation / recap pipeline needs, in its own repository (like GrantRepository)
 * so StreamerStateRepository stays focused. One DB file (WAL), multi-connection
 * safe. All tables live in the same SQLite database path as the rest of the app.
 *
 * Tables:
 *  - llm_endpoints      one row per model endpoint (primary / verifier, admin CRUD)
 *  - llm_requests       telemetry per LLM request (usage + llama.cpp timings)
 *  - llm_health_checks  endpoint Test history (inline "Last test" + the log)      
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
    /** 'llama.cpp' | 'vllm' | 'openai' — drives per-engine request shaping. */
    engine: string | null;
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
    review_reason: string | null;    // the human reviewer's note (optional)
    reviewed_by: string | null;      // who marked it (MM username / 'warden')
    reviewed_at: string | null;
    mm_post: string | null;          // JSON {server_url, channel_id, post_id} of the card thread
    created_at: string;
}

export const DEFAULT_CATEGORIES = ['on_topic', 'question_to_streamer', 'off_topic', 'self_promotion', 'spam_or_scam', 'harassment'];

/**
 * Built-in default channel rules — auto-saved to bot_settings
 * (channel_rules_default) on first use, so nobody has to write rules by hand.
 * A crew override there replaces this everywhere.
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
                updated_at TEXT,
                engine TEXT DEFAULT 'llama.cpp'
            )
        `);
        // Older DBs created the table before the engine column existed.
        try {
            const cols = this.db.prepare('PRAGMA table_info(llm_endpoints)').all() as any[];
            if (!cols.some((c: any) => c && c.name === 'engine')) {
                this.db.exec('ALTER TABLE llm_endpoints ADD COLUMN engine TEXT DEFAULT \'llama.cpp\'');
            }
        } catch { /* concurrent migration */ }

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
                error TEXT,
                created_at TEXT
            )
        `);
        // Older DBs created the table before the error column existed.
        try {
            const cols = this.db.prepare('PRAGMA table_info(llm_requests)').all() as any[];
            if (!cols.some((c: any) => c && c.name === 'error')) {
                this.db.exec('ALTER TABLE llm_requests ADD COLUMN error TEXT');
            }
        } catch { /* concurrent migration */ }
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
                kind TEXT DEFAULT 'health',
                prompt TEXT,
                output TEXT,
                created_at TEXT
            )
        `);
        // Older DBs created the table before the kind/prompt/output columns.
        try {
            const cols = this.db.prepare('PRAGMA table_info(llm_health_checks)').all() as any[];
            if (!cols.some((c: any) => c && c.name === 'kind')) {
                this.db.exec('ALTER TABLE llm_health_checks ADD COLUMN kind TEXT DEFAULT \'health\'');
            }
            if (!cols.some((c: any) => c && c.name === 'prompt')) {
                this.db.exec('ALTER TABLE llm_health_checks ADD COLUMN prompt TEXT');
            }
            if (!cols.some((c: any) => c && c.name === 'output')) {
                this.db.exec('ALTER TABLE llm_health_checks ADD COLUMN output TEXT');
            }
        } catch { /* concurrent migration */ }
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
        // Human-review columns (verdict updates + the flag's MM thread pointer).
        // Older DBs created the table before these existed — additive ALTERs.
        try {
            const cols = this.db.prepare('PRAGMA table_info(chat_flags)').all() as any[];
            const have = new Set((cols || []).map((c: any) => c && c.name));
            if (!have.has('review_reason')) this.db.exec('ALTER TABLE chat_flags ADD COLUMN review_reason TEXT');
            if (!have.has('reviewed_by')) this.db.exec('ALTER TABLE chat_flags ADD COLUMN reviewed_by TEXT');
            if (!have.has('reviewed_at')) this.db.exec('ALTER TABLE chat_flags ADD COLUMN reviewed_at TEXT');
            if (!have.has('mm_post')) this.db.exec('ALTER TABLE chat_flags ADD COLUMN mm_post TEXT');
            // 1 = this flag was included in a posted spam batch (never re-posted).
            if (!have.has('batched')) this.db.exec('ALTER TABLE chat_flags ADD COLUMN batched INTEGER DEFAULT 0');
        } catch { /* concurrent migration */ }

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
                description TEXT,
                tags TEXT,
                spike_hour INTEGER,
                caption_prompt TEXT,
                caption_output TEXT,
                caption_model TEXT,
                caption_images TEXT,
                caption_tokens_in INTEGER,
                caption_tokens_out INTEGER,
                caption_prompt_per_s REAL,
                caption_predicted_per_s REAL,
                caption_ms INTEGER,
                caption_retries INTEGER DEFAULT 0,
                cp_url TEXT,
                cp_uploaded_at TEXT,
                created_at TEXT
            )
        `);
        // Older DBs created the table before the caption-telemetry columns.
        try {
            const cols = this.db.prepare('PRAGMA table_info(clip_entries)').all() as any[];
            const have = new Set((cols || []).map((c: any) => c && c.name));
            const add: Array<[string, string]> = [
                ['description', 'TEXT'],
                ['caption_images', 'TEXT'],
                ['caption_prompt', 'TEXT'],
                ['caption_output', 'TEXT'],
                ['caption_model', 'TEXT'],
                ['caption_tokens_in', 'INTEGER'],
                ['caption_tokens_out', 'INTEGER'],
                ['caption_prompt_per_s', 'REAL'],
                ['caption_predicted_per_s', 'REAL'],
                ['caption_ms', 'INTEGER'],
                ['caption_retries', 'INTEGER DEFAULT 0'],
                ['cp_url', 'TEXT'],
                ['cp_uploaded_at', 'TEXT'],
            ];
            for (const [name, def] of add) {
                if (!have.has(name)) this.db.exec(`ALTER TABLE clip_entries ADD COLUMN ${name} ${def}`);
            }
        } catch { /* concurrent migration */ }
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_clip_entries_channel ON clip_entries (channel, created_at)');

        // Public comments on saved clips (logged-in writers; public readers).
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS clip_comments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                clip_id TEXT NOT NULL,
                user_id INTEGER NOT NULL,
                body TEXT NOT NULL,
                hidden INTEGER DEFAULT 0,
                created_at TEXT NOT NULL
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_clip_comments_clip ON clip_comments (clip_id, id)');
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
        engine?: string | null;
    }): void {
        if (!this.db) throw new Error('Database not initialized');
        const n = (v: any, def: number) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? Math.round(x) : def; };
        const engine = String(e.engine || '').trim().toLowerCase();
        const engineVal = engine && ['llama.cpp', 'vllm', 'openai'].includes(engine) ? engine : 'llama.cpp';
        this.db.prepare(`
            INSERT INTO llm_endpoints
                (name, base_url, model, api_key_env, max_concurrency, context_tokens, max_output_tokens, temperature, timeout_seconds, supports_images, enabled, updated_at, engine)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(name) DO UPDATE SET
                base_url = excluded.base_url, model = excluded.model, api_key_env = excluded.api_key_env,
                max_concurrency = excluded.max_concurrency, context_tokens = excluded.context_tokens,
                max_output_tokens = excluded.max_output_tokens, temperature = excluded.temperature,
                timeout_seconds = excluded.timeout_seconds, supports_images = excluded.supports_images,
                enabled = excluded.enabled, updated_at = excluded.updated_at, engine = excluded.engine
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
            engineVal,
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
        error?: string | null;
    }): void {
        if (!this.db) return;
        const num = (v: any) => { const x = Number(v); return Number.isFinite(x) && x >= 0 ? x : null; };
        this.db.prepare(`
            INSERT INTO llm_requests
                (endpoint, channel, window_start, window_end, prompt_tokens, completion_tokens, prompt_per_second, predicted_per_second, duration_ms, status, error, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
            e.error ? String(e.error).slice(0, 300) : null,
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
    logHealthCheck(e: {
        endpoint: string;
        ok: boolean;
        detail?: string | null;
        ms?: number;
        kind?: 'health' | 'completion' | 'models';
        prompt?: string | null;
        output?: string | null;
    }): void {
        if (!this.db) return;
        this.db.prepare(`
            INSERT INTO llm_health_checks (endpoint, ok, detail, ms, kind, prompt, output, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            String(e.endpoint || ''),
            e.ok ? 1 : 0,
            e.detail ? String(e.detail).slice(0, 400) : null,
            Number.isFinite(Number(e.ms)) ? Number(e.ms) : null,
            e.kind || 'health',
            e.prompt ? String(e.prompt).slice(0, 2000) : null,
            e.output ? String(e.output).slice(0, 2000) : null,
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
    }): number | null {
        if (!this.db) return null;
        const res = this.db.prepare(`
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
        return typeof res.lastInsertRowid === 'bigint' ? Number(res.lastInsertRowid) : (Number(res.lastInsertRowid) || null);
    }

    listFlags(opts: {
        limit?: number;
        channel?: string | null;
        verdict?: string | null;
        /** 'flags' → rule violations only · 'notable' → non-violations only. */
        kind?: 'flags' | 'notable' | null;
        /** Whitelisted orderings (see sorts below); default newest. */
        sort?: string | null;
        /** Free-text search over username / message / category (LIKE %term%). */
        search?: string | null;
    } = {}): ChatFlagRow[] {
        if (!this.db) return [];
        const limit = Math.min(300, Math.max(1, Number(opts.limit) || 100));
        const where: string[] = [];
        const params: any[] = [];
        if (opts.channel) { where.push('channel = ?'); params.push(String(opts.channel).toLowerCase().replace(/^#/, '')); }
        if (opts.verdict) { where.push('verdict = ?'); params.push(String(opts.verdict)); }
        if (opts.kind === 'flags') where.push('rule_violation = 1');
        else if (opts.kind === 'notable') where.push('rule_violation = 0');
        if (opts.search) {
            const like = `%${String(opts.search).slice(0, 80)}%`;
            where.push('(username LIKE ? OR message LIKE ? OR category LIKE ?)');
            params.push(like, like, like);
        }
        const sorts: Record<string, string> = {
            newest: 'id DESC',
            oldest: 'id ASC',
            confidence: 'confidence DESC, id DESC',
            channel: 'channel COLLATE NOCASE ASC, id DESC',
        };
        const order = sorts[String(opts.sort || '').toLowerCase()] || sorts.newest;
        const sql = `SELECT * FROM chat_flags ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${order} LIMIT ?`;
        params.push(limit);
        return (this.db.prepare(sql).all(...params) as unknown as ChatFlagRow[]) || [];
    }

    /** Distinct channels that have at least one flag/notable row, A–Z (the
     *  two-section moderation page's channel filters). */
    flagChannels(): Array<string> {
        if (!this.db) return [];
        const rows = this.db.prepare(
            "SELECT DISTINCT channel FROM chat_flags WHERE COALESCE(channel, '') != '' ORDER BY channel COLLATE NOCASE ASC"
        ).all() as unknown as Array<{ channel: string }>;
        return (rows || []).map((r) => String(r.channel));
    }

    /** ±radius chat lines around a flagged message (by its msg_id) — the
     *  "manage the chat message" context on the flag detail page. Uses the
     *  (channel, rowid) index; returns [] when the row aged out of the 30-day
     *  window (or there's no msg_id). Oldest → newest. */
    chatContextAround(channel: string, msgId: string | null, radius = 5): Array<Record<string, any>> {
        if (!this.db || !msgId) return [];
        const ch = String(channel || '').toLowerCase().replace(/^#/, '').trim();
        if (!ch) return [];
        const r = Math.min(20, Math.max(1, Number(radius) || 5));
        try {
            const hit = this.db.prepare('SELECT rowid FROM chat_messages WHERE channel = ? AND msg_id = ?')
                .get(ch, String(msgId)) as { rowid: number } | undefined;
            if (!hit) return [];
            const rows = this.db.prepare(
                'SELECT * FROM chat_messages WHERE channel = ? AND rowid BETWEEN ? AND ? ORDER BY rowid ASC'
            ).all(ch, hit.rowid - r, hit.rowid + r) as unknown as Array<Record<string, any>>;
            return Array.isArray(rows) ? rows : [];
        } catch {
            return [];
        }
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

    /** Human review: verdict + optional reason + who + when (reflects in MM). */
    setFlagReview(id: number, verdict: 'verified' | 'dismissed' | 'review' | 'pending', reason?: string | null, reviewer?: string | null): void {
        if (!this.db) return;
        this.db.prepare('UPDATE chat_flags SET verdict = ?, review_reason = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?')
            .run(verdict, reason || null, reviewer || null, new Date().toISOString(), Number(id));
    }

    /** Remember which MM thread hosts this flag's card (for in-thread updates). */
    setFlagMmPost(id: number, mmPost: { server_url: string, channel_id: string, post_id: string } | null): void {
        if (!this.db) return;
        this.db.prepare('UPDATE chat_flags SET mm_post = ? WHERE id = ?')
            .run(mmPost ? JSON.stringify(mmPost) : null, Number(id));
    }

    /** Boot-time DB audit + WAL checkpoint. Counts let a redeploy self-document
     *  whether chat data survived; checkpoint(TRUNCATE) flushes the WAL into
     *  the main DB file. Returns the snapshot (or null when unavailable). */
    bootAudit(): { flagsPending: number, flagsTotal: number, recaps: number, messages: number, walBytes: number } | null {
        if (!this.db) return null;
        try {
            const one = (sql: string): number => {
                try { const r = this.db!.prepare(sql).get() as any; return Number(r?.c || 0); } catch { return -1; }
            };
            let walBytes = 0;
            try { walBytes = fs.statSync(`${this.dbPath}-wal`).size; } catch { /* no wal file */ }
            const counts = {
                flagsPending: one('SELECT COUNT(*) AS c FROM chat_flags WHERE verdict = \'pending\''),
                flagsTotal: one('SELECT COUNT(*) AS c FROM chat_flags'),
                recaps: one('SELECT COUNT(*) AS c FROM chat_recaps'),
                messages: one('SELECT COUNT(*) AS c FROM chat_messages'),
                walBytes,
            };
            try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* non-fatal */ }
            return counts;
        } catch {
            return null;
        }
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
        description?: string | null;
        tags?: string[] | null;
        spikeHour?: number | null;
        captionPrompt?: string | null;
        captionOutput?: string | null;
        captionModel?: string | null;
        captionImages?: string | null;
        captionTokensIn?: number | null;
        captionTokensOut?: number | null;
        captionPromptPerS?: number | null;
        captionPredictedPerS?: number | null;
        captionMs?: number | null;
        captionRetries?: number | null;
        cpUrl?: string | null;
        cpUploadedAt?: string | null;
    }): void {
        if (!this.db) return;
        // Optional numerics: absent → NULL (so ON CONFLICT COALESCE keeps the
        // stored value); provided → the real number.
        const num = (v: any): number | null => (Number.isFinite(Number(v)) ? Number(v) : null);
        this.db.prepare(`
            INSERT INTO clip_entries
                (clip_id, channel, title, url, thumbnail, creator, views, clipped_at, caption, description, tags, spike_hour,
                 caption_prompt, caption_output, caption_model, caption_images, caption_tokens_in, caption_tokens_out,
                 caption_prompt_per_s, caption_predicted_per_s, caption_ms, caption_retries, cp_url, cp_uploaded_at, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(clip_id) DO UPDATE SET
                -- Metadata (title/thumbnail/creator/url/views) is only replaced
                -- when the caller actually provides it; a caption-only update
                -- (re-caption) must never wipe them.
                title = COALESCE(excluded.title, title),
                url = COALESCE(excluded.url, url),
                thumbnail = COALESCE(excluded.thumbnail, thumbnail),
                creator = COALESCE(excluded.creator, creator),
                views = COALESCE(excluded.views, views),
                caption = COALESCE(excluded.caption, caption),
                description = COALESCE(excluded.description, description),
                tags = COALESCE(excluded.tags, tags),
                spike_hour = COALESCE(excluded.spike_hour, spike_hour),
                caption_prompt = COALESCE(excluded.caption_prompt, caption_prompt),
                caption_output = COALESCE(excluded.caption_output, caption_output),
                caption_model = COALESCE(excluded.caption_model, caption_model),
                caption_images = COALESCE(excluded.caption_images, caption_images),
                caption_tokens_in = COALESCE(excluded.caption_tokens_in, caption_tokens_in),
                caption_tokens_out = COALESCE(excluded.caption_tokens_out, caption_tokens_out),
                caption_prompt_per_s = COALESCE(excluded.caption_prompt_per_s, caption_prompt_per_s),
                caption_predicted_per_s = COALESCE(excluded.caption_predicted_per_s, caption_predicted_per_s),
                caption_ms = COALESCE(excluded.caption_ms, caption_ms),
                caption_retries = COALESCE(excluded.caption_retries, caption_retries),
                cp_url = COALESCE(excluded.cp_url, cp_url),
                cp_uploaded_at = COALESCE(excluded.cp_uploaded_at, cp_uploaded_at)
        `).run(
            String(e.clip_id || ''),
            String(e.channel || '').toLowerCase().replace(/^#/, ''),
            e.title || null,
            e.url || null,
            e.thumbnail || null,
            e.creator || null,
            num(e.views),
            e.clippedAt || null,
            e.caption || null,
            e.description || null,
            Array.isArray(e.tags) && e.tags.length ? JSON.stringify(e.tags) : null,
            e.spikeHour ?? null,
            e.captionPrompt ? String(e.captionPrompt).slice(0, 3000) : null,
            e.captionOutput ? String(e.captionOutput).slice(0, 1000) : null,
            e.captionModel ? String(e.captionModel).slice(0, 120) : null,
            e.captionImages ? String(e.captionImages).slice(0, 4000) : null,
            num(e.captionTokensIn),
            num(e.captionTokensOut),
            num(e.captionPromptPerS),
            num(e.captionPredictedPerS),
            num(e.captionMs),
            num(e.captionRetries),
            e.cpUrl ? String(e.cpUrl).slice(0, 2048) : null,
            e.cpUploadedAt ? String(e.cpUploadedAt).slice(0, 64) : null,
            new Date().toISOString(),
        );
    }

    clipExists(clipId: string): boolean {
        if (!this.db) return false;
        const row = this.db.prepare('SELECT 1 FROM clip_entries WHERE clip_id = ?').get(String(clipId || '')) as { 1: number } | undefined;
        return Boolean(row);
    }

    /** One clip row (for re-caption / chat lookup) or null. */
    getClip(clipId: string): Record<string, any> | null {
        if (!this.db) return null;
        const row = this.db.prepare('SELECT * FROM clip_entries WHERE clip_id = ?').get(String(clipId || '')) as Record<string, any> | undefined;
        return row || null;
    }

    listClips(opts: { limit?: number; channel?: string | null; q?: string | null; spikeOnly?: boolean; caption?: 'all' | 'captioned' | 'missing' | string | null; sort?: string | null; savedOnly?: boolean } = {}): Array<Record<string, any>> {
        if (!this.db) return [];
        const limit = Math.min(300, Math.max(1, Number(opts.limit) || 100));
        const where: string[] = [];
        const params: any[] = [];
        const channel = String(opts.channel || '').replace(/^#/, '').trim().toLowerCase();
        if (channel) { where.push('LOWER(channel) = ?'); params.push(channel); }
        const q = String(opts.q || '').trim();
        if (q) {
            const like = `%${q}%`;
            where.push('(LOWER(COALESCE(channel,\'\')) LIKE ? OR LOWER(COALESCE(title,\'\')) LIKE ? OR LOWER(COALESCE(creator,\'\')) LIKE ?)');
            params.push(like, like, like);
        }
        if (opts.spikeOnly) { where.push('spike_hour IS NOT NULL'); }
        const caption = String(opts.caption || 'all');
        if (caption === 'captioned') { where.push('COALESCE(caption, \'\') != \'\''); }
        else if (caption === 'missing') { where.push('COALESCE(caption, \'\') = \'\''); }
        // The public collection shows only clips saved to Copyparty.
        if (opts.savedOnly) { where.push("COALESCE(cp_url, '') != ''"); }
        // Whitelist-only ORDER BY — never interpolate user input.
        const SORTS: Record<string, string> = {
            newest: 'clipped_at DESC, created_at DESC',
            oldest: 'clipped_at ASC, created_at ASC',
            views: 'COALESCE(views, 0) DESC',
            title: 'title COLLATE NOCASE ASC',
            channel: 'channel COLLATE NOCASE ASC',
        };
        const orderBy = SORTS[String(opts.sort || 'newest').toLowerCase()] || SORTS.newest;
        const sql = `SELECT * FROM clip_entries ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${orderBy} LIMIT ?`;
        params.push(limit);
        return this.db.prepare(sql).all(...params) as unknown as Array<Record<string, any>>;
    }

    /** Distinct channels that have at least one saved clip, A–Z (toolbar filter). */
    distinctChannels(): Array<string> {
        if (!this.db) return [];
        const rows = this.db.prepare(
            "SELECT DISTINCT channel FROM clip_entries WHERE COALESCE(channel, '') != '' ORDER BY channel COLLATE NOCASE ASC"
        ).all() as unknown as Array<{ channel: string }>;
        return (rows || []).map((r) => String(r.channel));
    }

    // ----- clip_comments ------------------------------------------------------

    /** Public comments on a clip, newest-first (beforeId cursor = older pages). */
    listClipComments(clipId: string, opts: { limit?: number; beforeId?: number | null } = {}): { items: Array<Record<string, any>>, nextBefore: number | null } {
        if (!this.db) return { items: [], nextBefore: null };
        const limit = Math.min(50, Math.max(1, Number(opts.limit) || 20));
        const beforeId = Number.isFinite(Number(opts.beforeId)) ? Number(opts.beforeId) : null;
        const sql = beforeId
            ? 'SELECT * FROM clip_comments WHERE clip_id = ? AND hidden = 0 AND id < ? ORDER BY id DESC LIMIT ?'
            : 'SELECT * FROM clip_comments WHERE clip_id = ? AND hidden = 0 ORDER BY id DESC LIMIT ?';
        const rows = (beforeId
            ? this.db.prepare(sql).all(String(clipId || ''), beforeId, limit + 1)
            : this.db.prepare(sql).all(String(clipId || ''), limit + 1)) as unknown as Array<Record<string, any>>;
        const hasMore = rows.length > limit;
        const items = rows.slice(0, limit).map((r) => ({
            id: Number(r.id), clip_id: String(r.clip_id), user_id: Number(r.user_id),
            body: String(r.body || ''), created_at: String(r.created_at || ''),
        }));
        const last = items[items.length - 1];
        return { items, nextBefore: hasMore && last ? Number(last.id) : null };
    }

    countClipComments(clipId: string): number {
        if (!this.db) return 0;
        const row = this.db.prepare('SELECT COUNT(*) AS n FROM clip_comments WHERE clip_id = ? AND hidden = 0').get(String(clipId || '')) as { n: number } | undefined;
        return Number(row?.n) || 0;
    }

    addClipComment(clipId: string, userId: number, body: string): Record<string, any> | null {
        if (!this.db) return null;
        const text = String(body || '').slice(0, 500).trim();
        if (!text) return null;
        const created = new Date().toISOString();
        const res = this.db.prepare(
            'INSERT INTO clip_comments (clip_id, user_id, body, created_at) VALUES (?, ?, ?, ?)'
        ).run(String(clipId || ''), Number(userId) || 0, text, created);
        return {
            id: Number(res.lastInsertRowid || 0),
            clip_id: String(clipId || ''), user_id: Number(userId) || 0,
            body: text, created_at: created,
        };
    }

    getClipCommentById(id: number): Record<string, any> | undefined {
        if (!this.db) return undefined;
        const row = this.db.prepare('SELECT * FROM clip_comments WHERE id = ?').get(Number(id) || 0) as Record<string, any> | undefined;
        return row || undefined;
    }

    hideClipComment(id: number): void {
        if (!this.db) return;
        this.db.prepare('UPDATE clip_comments SET hidden = 1 WHERE id = ?').run(Number(id) || 0);
    }

    // ----- chat_messages reads (same DB; newest-first, bounded) -----------------

    /** Captured messages for a channel since an ISO timestamp (newest-first).
     *  `opts` filter the "clean window": messages removed by a channel mod
     *  (`deleted_at`), moderator/crew messages (`moderator`), and known
     *  moderator-bot usernames (nightbot, sery_bot, …) are skipped by default —
     *  the analysis/stats reads want real human chatter, never noise the
     *  streamer's own moderation already handled. */
    listMessagesSince(channel: string, sinceIso: string | null, limit = 1000, opts: { excludeDeleted?: boolean; excludeMods?: boolean; excludedUsernames?: string[] } = {}): Array<Record<string, any>> {
        if (!this.db) return [];
        const ch = String(channel || '').toLowerCase().replace(/^#/, '').trim();
        if (!ch) return [];
        const lim = Math.min(5000, Math.max(1, Number(limit) || 1000));
        const filters: string[] = [];
        const fparams: any[] = [];
        if (opts.excludeDeleted !== false) filters.push('deleted_at IS NULL');
        if (opts.excludeMods !== false) filters.push('COALESCE(moderator, 0) = 0');
        const bots = (opts.excludedUsernames || [])
            .map((u) => String(u).toLowerCase().trim())
            .filter(Boolean);
        if (bots.length) {
            filters.push(`LOWER(username) NOT IN (${bots.map(() => '?').join(',')})`);
            fparams.push(...bots);
        }
        const filterSql = filters.length ? ` AND ${filters.join(' AND ')}` : '';
        const sql = sinceIso
            ? `SELECT * FROM chat_messages WHERE channel = ? AND tmi_sent_ts IS NOT NULL AND tmi_sent_ts >= ?${filterSql} ORDER BY tmi_sent_ts DESC LIMIT ?`
            : `SELECT * FROM chat_messages WHERE channel = ?${filterSql} ORDER BY tmi_sent_ts DESC LIMIT ?`;
        const params: any[] = sinceIso ? [ch, new Date(sinceIso).getTime(), ...fparams, lim] : [ch, ...fparams, lim];
        try {
            return this.db.prepare(sql).all(...params) as unknown as Array<Record<string, any>>;
        } catch {
            // Fallback for rows with NULL tmi_sent_ts (older captures): use created_at.
            const sql2 = sinceIso
                ? `SELECT * FROM chat_messages WHERE channel = ? AND created_at >= ?${filterSql} ORDER BY created_at DESC LIMIT ?`
                : `SELECT * FROM chat_messages WHERE channel = ?${filterSql} ORDER BY created_at DESC LIMIT ?`;
            const params2: any[] = sinceIso ? [ch, sinceIso, ...fparams, lim] : [ch, ...fparams, lim];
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

    /** Captured messages inside a window (newest-first), for clip chat context. */
    listMessagesBetween(channel: string, fromIso: string, toIso: string, limit = 12): Array<Record<string, any>> {
        if (!this.db) return [];
        const ch = String(channel || '').toLowerCase().replace(/^#/, '').trim();
        if (!ch) return [];
        const lim = Math.min(50, Math.max(1, Number(limit) || 12));
        const from = new Date(fromIso).getTime();
        const to = new Date(toIso).getTime();
        if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return [];
        try {
            return this.db.prepare(
                'SELECT * FROM chat_messages WHERE channel = ? AND tmi_sent_ts IS NOT NULL AND tmi_sent_ts BETWEEN ? AND ? ORDER BY tmi_sent_ts DESC LIMIT ?'
            ).all(ch, from, to, lim) as unknown as Array<Record<string, any>>;
        } catch {
            return [];
        }
    }

    /** Already-flagged? Guards re-runs from inserting duplicate pending flags. */
    flagExists(channel: string, msgId: string | null, category: string): boolean {
        if (!this.db) return false;
        const ch = String(channel || '').toLowerCase().replace(/^#/, '').trim();
        if (!ch || !msgId || !category) return false;
        const row = this.db.prepare(
            'SELECT 1 FROM chat_flags WHERE channel = ? AND msg_id = ? AND category = ? AND verdict = \'pending\' LIMIT 1'
        ).get(ch, String(msgId), String(category)) as { 1: number } | undefined;
        return Boolean(row);
    }

    // ----- spam batching -------------------------------------------------------

    /** Pending spam flags not yet included in a posted batch, per channel (A–Z
     *  then confidence DESC). The flush job groups these into one
     *  "Spam batch — #channel" card per channel. */
    listPendingBatchFlags(opts: { limit?: number; categories?: string[]; channel?: string | null } = {}): Array<Record<string, any>> {
        if (!this.db) return [];
        const categories = (opts.categories || []).map((c: any) => String(c).trim()).filter(Boolean);
        const limit = Math.min(200, Math.max(1, Number(opts.limit) || 50));
        const where: string[] = ["verdict = 'pending'", 'COALESCE(batched, 0) = 0', 'rule_violation = 1'];
        const params: any[] = [];
        if (categories.length) {
            where.push(`category IN (${categories.map(() => '?').join(',')})`);
            params.push(...categories);
        }
        if (opts.channel) {
            where.push('channel = ?');
            params.push(String(opts.channel).toLowerCase().replace(/^#/, '').trim());
        }
        const sql = `SELECT * FROM chat_flags WHERE ${where.join(' AND ')} ORDER BY channel COLLATE NOCASE ASC, confidence DESC, id ASC LIMIT ?`;
        params.push(limit);
        try {
            return (this.db.prepare(sql).all(...params) as unknown as Array<Record<string, any>>) || [];
        } catch {
            return [];
        }
    }

    /** How many pending batchable (spam) flags one channel is carrying right
     *  now — the raid-flush check (flush immediately past the card cap). */
    countPendingBatchFlags(channel: string, categories: string[]): number {
        if (!this.db) return 0;
        const cats = (categories || []).map((c: any) => String(c).trim()).filter(Boolean);
        if (!cats.length || !channel) return 0;
        const row = this.db.prepare(
            `SELECT COUNT(*) AS c FROM chat_flags WHERE verdict = 'pending' AND COALESCE(batched, 0) = 0 AND rule_violation = 1 AND channel = ? AND category IN (${cats.map(() => '?').join(',')})`
        ).get(String(channel).toLowerCase().replace(/^#/, '').trim(), ...cats) as { c: number } | undefined;
        return Number(row?.c || 0);
    }

    /** Mark a set of flags as included in a posted batch (+ remember which MM
     *  thread hosts the batch card so the warden UI can reply in-thread). */
    markFlagsBatched(ids: number[], mmPost: { server_url: string, channel_id: string, post_id: string } | null): void {
        if (!this.db || !ids || !ids.length) return;
        const json = mmPost ? JSON.stringify(mmPost) : null;
        const upd = this.db.prepare('UPDATE chat_flags SET batched = 1, mm_post = COALESCE(?, mm_post) WHERE id = ?');
        for (const id of ids) upd.run(json, Number(id));
    }

    /** message row by msg_id (flag-time re-checks: still present? mod? bot?). */
    getChatMessageByMsgId(msgId: string | null): Record<string, any> | null {
        if (!this.db || !msgId) return null;
        const row = this.db.prepare('SELECT * FROM chat_messages WHERE msg_id = ?').get(String(msgId)) as Record<string, any> | undefined;
        return row || null;
    }
}
