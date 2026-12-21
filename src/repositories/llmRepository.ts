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
 *  - clip_edits         manual title/caption/description/tag edits + history
 *  - clip_tags          similar-tag merge registry (canonical spellings)
 */

/** Normalize a single clip tag: lowercase, trimmed, stripped of # and special
 *  chars, max 32 chars. Returns '' when nothing usable remains. */
function normalizeClipTag(raw: string): string {
    return String(raw || '')
        .toLowerCase()
        .replace(/^#/, '')
        .replace(/\s+/g, ' ')
        .replace(/[^a-z0-9 _-]/g, '')
        .trim()
        .slice(0, 32);
}

// --- Similar-tag merging ---------------------------------------------------
// Two tags are "the same" when their merge keys match, so "reaction" ≡
// "reactions" and "GTA VI" ≡ "GTA6" automatically collapse into one tag.
// The displayed spelling is folded the same way ("GTA VI" → "gta 6"): per
// word, roman numerals become digits, "ies" becomes "y", and a plain trailing
// "s" (plural) is dropped — matching how people actually write clip tags.
// The KEY (display without spaces) is what's compared and merged on.

/** Roman numerals → digits for merge keys ("GTA VI" ≡ "GTA6"). */
const TAG_ROMAN: Record<string, string> = {
    i: '1', ii: '2', iii: '3', iv: '4', v: '5', vi: '6',
    vii: '7', viii: '8', ix: '9', x: '10', xi: '11', xii: '12',
};

/** Fold one word: roman→digit, "ies"→"y", drop a plain trailing "s". */
function foldTagWord(w: string): string {
    if (TAG_ROMAN[w]) return TAG_ROMAN[w];
    if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
    if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us')) return w.slice(0, -1);
    return w;
}

/** Canonical display spelling for one raw tag ("Reactions!" → "reaction",
 *  "GTA VI" → "gta 6"). '' when nothing usable remains. */
export function clipTagDisplay(raw: string): string {
    const t = String(raw || '')
        .toLowerCase()
        .replace(/^#/, '')
        .replace(/[^a-z0-9 ]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!t) return '';
    return t.split(' ').filter(Boolean).map(foldTagWord).join(' ').slice(0, 40);
}

/** Merge key for a tag: the folded display with spaces removed, so "gta 6"
 *  and "gta6" collide. '' below 2 chars (too small to be meaningful). */
export function clipTagKey(raw: string): string {
    const d = clipTagDisplay(raw);
    if (!d) return '';
    const key = d.replace(/ /g, '');
    return key.length >= 2 ? key : '';
}

/** Nicest spelling for a merge key: more words ("gta 6" > "gta6"), then
 *  shorter ("reaction" > "reactions"), then A–Z. Deterministic. */
function bestTagDisplay(candidates: Iterable<string>): string {
    let best = '';
    let bestScore = -1;
    for (const c of candidates) {
        const s = String(c || '').trim().toLowerCase();
        if (!s) continue;
        const words = s.split(' ').filter(Boolean).length;
        const score = words * 100000 + Math.max(0, 100 - Math.min(s.length, 100));
        if (score > bestScore) { best = s; bestScore = score; }
    }
    return best;
}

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
                speech TEXT,
                model TEXT,
                created_at TEXT
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_chat_recaps_channel ON chat_recaps (channel, created_at)');
        try {
            const cols = this.db.prepare('PRAGMA table_info(chat_recaps)').all() as any[];
            if (!(cols || []).some((c: any) => c && c.name === 'speech')) {
                this.db.exec('ALTER TABLE chat_recaps ADD COLUMN speech TEXT');
            }
        } catch { /* concurrent migration */ }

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
                hand_reviewed INTEGER DEFAULT 0,
                transcript TEXT,
                transcript_at TEXT,
                transcribe_job_id TEXT,
                cp_url TEXT,
                cp_uploaded_at TEXT,
                public_visible INTEGER DEFAULT 1,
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
                ['hand_reviewed', 'INTEGER DEFAULT 0'],
                ['cp_url', 'TEXT'],
                ['cp_uploaded_at', 'TEXT'],
                ['public_visible', 'INTEGER DEFAULT 1'],
                ['transcript', 'TEXT'],
                ['transcript_at', 'TEXT'],
                ['transcribe_job_id', 'TEXT'],
            ];
            for (const [name, def] of add) {
                if (!have.has(name)) this.db.exec(`ALTER TABLE clip_entries ADD COLUMN ${name} ${def}`);
            }
        } catch { /* concurrent migration */ }
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_clip_entries_channel ON clip_entries (channel, created_at)');

        // Clip caption threads waiting for a whisper transcript that wasn't
        // ready when the card was posted. Persisted (not in-memory) so a
        // restart can resume the "send the Transcription reply later" job.
        // refs_json = [{server_url, channel_id, post_id}] for every Mattermost
        // thread the clip caption was posted to.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS pending_transcript_threads (
                clip_id TEXT PRIMARY KEY,
                refs_json TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending',
                attempts INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
        `);

        // Internal (Washodo Friends) clips: moments cut from VODs by the Scribe
        // worker. Ward stores METADATA + Copyparty permalinks only — the media
        // bytes live on Copyparty (Scribe uploads them), never in data/.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS internal_clips (
                id TEXT PRIMARY KEY,
                channel TEXT NOT NULL,
                vod_id TEXT, vod_title TEXT, vod_url TEXT,
                start_seconds INTEGER, end_seconds INTEGER, duration_seconds INTEGER,
                title TEXT,
                status TEXT, progress REAL,
                error_code TEXT, error TEXT,
                job_id TEXT,
                video_url TEXT, poster_url TEXT, folder_url TEXT,
                wall_clock_start TEXT, wall_clock_end TEXT,
                chat_snippet TEXT, chat_count INTEGER,
                chat_offset_seconds INTEGER DEFAULT 0,
                transcript TEXT, transcript_at TEXT,
                mm_posted_at TEXT,
                caption TEXT, caption_desc TEXT, caption_at TEXT,
                hand_reviewed INTEGER DEFAULT 0,
                public_visible INTEGER DEFAULT 0, public_at TEXT,
                created_by TEXT, created_at TEXT
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_internal_clips_channel ON internal_clips (channel, created_at)');
        // Older DBs may have internal_clips without the later columns.
        try {
            const cols = this.db.prepare('PRAGMA table_info(internal_clips)').all() as any[];
            const have = new Set((cols || []).map((c: any) => c && c.name));
            const add: Array<[string, string]> = [
                ['transcript', 'TEXT'],
                ['transcript_at', 'TEXT'],
                ['mm_posted_at', 'TEXT'],
                ['caption', 'TEXT'],
                ['caption_desc', 'TEXT'],
                ['caption_at', 'TEXT'],
                ['hand_reviewed', 'INTEGER DEFAULT 0'],
                ['public_visible', 'INTEGER DEFAULT 0'],
                ['public_at', 'TEXT'],
            ];
            for (const [name, def] of add) {
                if (!have.has(name)) this.db.exec(`ALTER TABLE internal_clips ADD COLUMN ${name} ${def}`);
            }
        } catch { /* concurrent migration */ }
        // Index AFTER the migration ALTERs: creating an index on columns that an
        // older DB doesn't have yet fails before the ALTER can run (prod boot
        // crash-loop — see idx_internal_clips_public).
        try {
            this.db.exec('CREATE INDEX IF NOT EXISTS idx_internal_clips_public ON internal_clips (public_visible, public_at)');
        } catch { /* concurrent migration */ }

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

        // Public comments on internal moments (mirror of clip_comments).
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS moment_comments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                moment_id TEXT NOT NULL,
                user_id INTEGER NOT NULL,
                body TEXT NOT NULL,
                hidden INTEGER DEFAULT 0,
                created_at TEXT NOT NULL
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_moment_comments_moment ON moment_comments (moment_id, id)');

        // Manual clip edits (title/caption/description/tags) — snapshots for
        // the history + one-click revert on the /warden/clips/<id> detail page.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS clip_edits (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                clip_id TEXT NOT NULL,
                editor TEXT,
                action TEXT NOT NULL DEFAULT 'edit',
                title_before TEXT, caption_before TEXT, description_before TEXT, tags_before TEXT,
                title_after TEXT, caption_after TEXT, description_after TEXT, tags_after TEXT,
                created_at TEXT NOT NULL
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_clip_edits_clip ON clip_edits (clip_id, id)');

        // Similar-tag merge registry: one canonical spelling per key so
        // "reaction" ≡ "reactions" and "gta 6" ≡ "gta6" (see mergeClipTags()).
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS clip_tags (
                key TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                aliases TEXT,
                updated_at TEXT
            )
        `);

        // Converge any pre-existing tags on the canonical spellings
        // (idempotent; rewrites only rows whose tags actually changed).
        try {
            const s = this.syncTagRegistry();
            if (s.updated > 0) Logger.info('LlmRepository', `Similar-tag backfill merged stored tags | Context: ${JSON.stringify(s)}`);
        } catch { /* non-fatal */ }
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

    insertRecap(e: { channel: string; windowStart: string; windowEnd: string; summary: string; highlights?: string[] | null; speech?: string | null; model?: string | null }): void {
        if (!this.db) return;
        this.db.prepare(`
            INSERT INTO chat_recaps (channel, window_start, window_end, summary, highlights, speech, model, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            String(e.channel || '').toLowerCase().replace(/^#/, ''),
            e.windowStart || null,
            e.windowEnd || null,
            String(e.summary || ''),
            Array.isArray(e.highlights) && e.highlights.length ? JSON.stringify(e.highlights) : null,
            e.speech || null,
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

    getRecapById(id: number): Record<string, any> | null {
        if (!this.db) return null;
        const row = this.db.prepare('SELECT * FROM chat_recaps WHERE id = ?').get(Number(id)) as Record<string, any> | undefined;
        return row || null;
    }

    /** Backfill a stored recap's speech (the per-card "Add speech" button). */
    setRecapSpeech(id: number, speechJson: string): boolean {
        if (!this.db) return false;
        const r = this.db.prepare('UPDATE chat_recaps SET speech = ? WHERE id = ?').run(String(speechJson || ''), Number(id));
        return Number((r as any)?.changes) > 0;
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
            this.mergeClipTags(e.tags),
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

    /** Store a whisper transcript for a clip (condensed JSON). We COPY from
     *  Scribe so its 7-day retention can never remove our copy. */
    saveClipTranscript(clipId: string, input: { language?: string | null; duration?: number | null; segments?: Array<Record<string, any>> | null; jobId?: string | null }): void {
        if (!this.db) return;
        const payload: Record<string, any> = {};
        if (input.language) payload.language = String(input.language);
        if (Number.isFinite(Number(input.duration))) payload.duration = Number(input.duration);
        if (Array.isArray(input.segments) && input.segments.length) payload.segments = input.segments;
        this.db.prepare(
            'UPDATE clip_entries SET transcript = ?, transcript_at = ?, transcribe_job_id = COALESCE(?, transcribe_job_id) WHERE clip_id = ?'
        ).run(
            JSON.stringify(payload),
            new Date().toISOString(),
            input.jobId ? String(input.jobId) : null,
            String(clipId || ''),
        );
    }

    /** Parsed transcript for a clip, or null when none is stored/corrupt. */
    getClipTranscript(clipId: string): { language?: string; duration?: number; segments?: Array<Record<string, any>>; transcriptAt?: string | null } | null {
        if (!this.db) return null;
        const row = this.db.prepare('SELECT transcript, transcript_at FROM clip_entries WHERE clip_id = ?').get(String(clipId || '')) as any | undefined;
        if (!row || !row.transcript) return null;
        try {
            const parsed = JSON.parse(row.transcript) || {};
            return { ...parsed, transcriptAt: row.transcript_at || null };
        } catch {
            return null;
        }
    }

    /** Persist (or replace) the Mattermost threads waiting on a clip
     *  transcription reply. `refs` replace the stored list — callers merge
     *  before saving when a new caption thread joins an already-pending clip. */
    savePendingTranscriptThread(clipId: string, refs: Array<{ server_url: string, channel_id: string, post_id: string }>, status = 'pending', attempts = 0): void {
        if (!this.db) return;
        const now = new Date().toISOString();
        this.db.prepare(`
            INSERT INTO pending_transcript_threads (clip_id, refs_json, status, attempts, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(clip_id) DO UPDATE SET
                refs_json = excluded.refs_json,
                status = excluded.status,
                attempts = excluded.attempts,
                updated_at = excluded.updated_at
        `).run(
            String(clipId || ''),
            JSON.stringify(Array.isArray(refs) ? refs : []),
            String(status || 'pending'),
            Math.max(0, Number(attempts) || 0),
            now,
            now,
        );
    }

    /** Every clip whose Transcription reply is still owed (thread refs parsed). */
    listPendingTranscriptThreads(): Array<{ clip_id: string, refs: Array<{ server_url: string, channel_id: string, post_id: string }>, status: string, attempts: number, created_at: string, updated_at: string }> {
        if (!this.db) return [];
        const rows = this.db.prepare('SELECT * FROM pending_transcript_threads ORDER BY created_at ASC').all() as Array<Record<string, any>> || [];
        return (rows || []).map((r) => {
            let refs: Array<{ server_url: string, channel_id: string, post_id: string }> = [];
            try {
                const parsed = JSON.parse(String(r.refs_json || '[]'));
                if (Array.isArray(parsed)) refs = parsed.filter((x: any) => x && String(x.server_url) && String(x.channel_id) && String(x.post_id)).map((x: any) => ({
                    server_url: String(x.server_url), channel_id: String(x.channel_id), post_id: String(x.post_id),
                }));
            } catch { /* malformed refs — drop */ }
            return {
                clip_id: String(r.clip_id || ''),
                refs,
                status: String(r.status || 'pending'),
                attempts: Number(r.attempts) || 0,
                created_at: String(r.created_at || ''),
                updated_at: String(r.updated_at || ''),
            };
        });
    }

    /** Forget a pending transcription reply (delivered, or given up on). */
    clearPendingTranscriptThread(clipId: string): void {
        if (!this.db) return;
        this.db.prepare('DELETE FROM pending_transcript_threads WHERE clip_id = ?').run(String(clipId || ''));
    }

    /** Scalar comment count per clip; reused by the 'comments' sort AND the
     *  `withCounts` select column (must stay in sync — it filters deleted
     *  comments like the UI does). */
    private static readonly CLIP_COMMENT_COUNT_SQL =
        "(SELECT COUNT(*) FROM clip_comments cc WHERE cc.clip_id = clip_entries.clip_id AND cc.hidden = 0)";

    /** Whitelisted clip sort keys → SQL ORDER BY expressions (never interpolate user input). */
    static readonly CLIP_SORTS: Record<string, string> = {
        newest: 'clipped_at DESC, created_at DESC',
        oldest: 'clipped_at ASC, created_at ASC',
        views: 'COALESCE(views, 0) DESC',
        comments: `${LlmRepository.CLIP_COMMENT_COUNT_SQL} DESC`,
        title: 'title COLLATE NOCASE ASC',
        channel: 'channel COLLATE NOCASE ASC',
    };

    /** Ordered sort options for dropdowns (public library + Warden) — value ↔ label. */
    static readonly CLIP_SORT_OPTIONS: Array<{ value: string; label: string }> = [
        { value: 'newest', label: 'Most recent' },
        { value: 'views', label: 'Most viewed' },
        { value: 'comments', label: 'Most commented' },
        { value: 'oldest', label: 'Oldest' },
        { value: 'title', label: 'Title A–Z' },
        { value: 'channel', label: 'Channel A–Z' },
    ];

    listClips(opts: { limit?: number; channel?: string | null; q?: string | null; spikeOnly?: boolean; caption?: 'all' | 'captioned' | 'missing' | string | null; sort?: string | null; savedOnly?: boolean; visibleOnly?: boolean; tag?: string | null; withCounts?: boolean } = {}): Array<Record<string, any>> {
        if (!this.db) return [];
        const limit = Math.min(300, Math.max(1, Number(opts.limit) || 100));
        const where: string[] = [];
        const params: any[] = [];
        const channel = String(opts.channel || '').replace(/^#/, '').trim().toLowerCase();
        if (channel) { where.push('LOWER(channel) = ?'); params.push(channel); }
        const q = String(opts.q || '').trim();
        if (q) {
            const like = `%${q}%`;
            where.push('(LOWER(COALESCE(channel,\'\')) LIKE ? OR LOWER(COALESCE(title,\'\')) LIKE ? OR LOWER(COALESCE(creator,\'\')) LIKE ? OR LOWER(COALESCE(tags,\'\')) LIKE ?)');
            params.push(like, like, like, like);
        }
        const tag = normalizeClipTag(String(opts.tag || ''));
        if (tag) {
            // Tags are a JSON array string; substring match so free-text like
            // "fun" finds "funny" (normalizeClipTag keeps terms simple/lower).
            // Merge-aware: ALSO match every known spelling of the same merge
            // key, so filtering "gta6" finds clips stored as "gta 6".
            const key = clipTagKey(tag);
            const variants = new Set<string>([tag]);
            if (key) {
                const reg = this.db.prepare('SELECT name, aliases FROM clip_tags WHERE key = ?').get(key) as { name: string, aliases: string } | undefined;
                if (reg) {
                    if (String(reg.name || '').trim()) variants.add(String(reg.name).trim().toLowerCase());
                    try {
                        for (const a of JSON.parse(String(reg.aliases || '[]'))) {
                            const s = String(a).trim().toLowerCase();
                            if (s) variants.add(s);
                        }
                    } catch { /* best-effort alias list */ }
                }
            }
            const likes = [...variants].filter(Boolean).map(() => 'LOWER(COALESCE(tags, \'\')) LIKE ?');
            where.push(`(${likes.join(' OR ')})`);
            for (const v of variants) params.push(`%${String(v).toLowerCase()}%`);
        }
        if (opts.spikeOnly) { where.push('spike_hour IS NOT NULL'); }
        const caption = String(opts.caption || 'all');
        // TRIM-aware: whitespace-only captions count as missing (matches the
        // caption job's String(row.caption||'').trim() skip check, so the
        // "caption missing" page and the queue always agree on what needs one).
        if (caption === 'captioned') { where.push("COALESCE(TRIM(caption), '') != ''"); }
        else if (caption === 'missing') { where.push("COALESCE(TRIM(caption), '') = ''"); }
        // The public collection shows only clips saved to Copyparty.
        if (opts.savedOnly) { where.push("COALESCE(cp_url, '') != ''"); }
        // ...and only the ones the crew hasn't hidden from the public page.
        if (opts.visibleOnly) { where.push('COALESCE(public_visible, 1) = 1'); }
        // The public library shows comment counts on cards — fetch them as a
        // scalar subquery column instead of N per-clip COUNT queries.
        const select = opts.withCounts ? `SELECT clip_entries.*, ${LlmRepository.CLIP_COMMENT_COUNT_SQL} AS comment_count` : 'SELECT *';
        // Whitelist-only ORDER BY — never interpolate user input.
        const orderBy = LlmRepository.CLIP_SORTS[String(opts.sort || 'newest').toLowerCase()] || LlmRepository.CLIP_SORTS.newest;
        const sql = `${select} FROM clip_entries ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${orderBy} LIMIT ?`;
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

    // ----- internal_clips ------------------------------------------------------

    upsertInternalClip(e: {
        id: string;
        channel: string;
        vodId?: string | null; vodTitle?: string | null; vodUrl?: string | null;
        startSeconds?: number | null; endSeconds?: number | null; durationSeconds?: number | null;
        title?: string | null;
        status?: string | null; progress?: number | null;
        errorCode?: string | null; error?: string | null;
        jobId?: string | null;
        videoUrl?: string | null; posterUrl?: string | null; folderUrl?: string | null;
        wallClockStart?: string | null; wallClockEnd?: string | null;
        chatSnippet?: string | null; chatCount?: number | null;
        chatOffsetSeconds?: number | null;
        transcript?: string | null; transcriptAt?: string | null;
        mmPostedAt?: string | null;
        caption?: string | null; captionDesc?: string | null; captionAt?: string | null;
        createdBy?: string | null;
    }): void {
        if (!this.db) return;
        const id = String(e.id || '').trim();
        if (!id) return;
        const num = (v: any): number | null => (Number.isFinite(Number(v)) ? Number(v) : null);
        this.db.prepare(`
            INSERT INTO internal_clips (
                id, channel, vod_id, vod_title, vod_url,
                start_seconds, end_seconds, duration_seconds, title,
                status, progress, error_code, error, job_id,
                video_url, poster_url, folder_url,
                wall_clock_start, wall_clock_end,
                chat_snippet, chat_count, chat_offset_seconds,
                transcript, transcript_at, mm_posted_at,
                caption, caption_desc, caption_at, created_by, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                vod_id = COALESCE(excluded.vod_id, vod_id),
                vod_title = COALESCE(excluded.vod_title, vod_title),
                vod_url = COALESCE(excluded.vod_url, vod_url),
                start_seconds = COALESCE(excluded.start_seconds, start_seconds),
                end_seconds = COALESCE(excluded.end_seconds, end_seconds),
                duration_seconds = COALESCE(excluded.duration_seconds, duration_seconds),
                title = COALESCE(excluded.title, title),
                status = COALESCE(excluded.status, status),
                progress = COALESCE(excluded.progress, progress),
                error_code = COALESCE(excluded.error_code, error_code),
                error = COALESCE(excluded.error, error),
                job_id = COALESCE(excluded.job_id, job_id),
                video_url = COALESCE(excluded.video_url, video_url),
                poster_url = COALESCE(excluded.poster_url, poster_url),
                folder_url = COALESCE(excluded.folder_url, folder_url),
                wall_clock_start = COALESCE(excluded.wall_clock_start, wall_clock_start),
                wall_clock_end = COALESCE(excluded.wall_clock_end, wall_clock_end),
                chat_snippet = COALESCE(excluded.chat_snippet, chat_snippet),
                chat_count = COALESCE(excluded.chat_count, chat_count),
                chat_offset_seconds = COALESCE(excluded.chat_offset_seconds, chat_offset_seconds),
                transcript = COALESCE(excluded.transcript, transcript),
                transcript_at = COALESCE(excluded.transcript_at, transcript_at),
                mm_posted_at = COALESCE(excluded.mm_posted_at, mm_posted_at),
                caption = COALESCE(excluded.caption, caption),
                caption_desc = COALESCE(excluded.caption_desc, caption_desc),
                caption_at = COALESCE(excluded.caption_at, caption_at),
                created_by = COALESCE(excluded.created_by, created_by)
        `).run(
            id,
            String(e.channel || '').toLowerCase().replace(/^#/, ''),
            e.vodId || null,
            e.vodTitle || null,
            e.vodUrl || null,
            num(e.startSeconds),
            num(e.endSeconds),
            num(e.durationSeconds),
            e.title || null,
            e.status || null,
            num(e.progress),
            e.errorCode || null,
            e.error || null,
            e.jobId || null,
            e.videoUrl || null,
            e.posterUrl || null,
            e.folderUrl || null,
            e.wallClockStart || null,
            e.wallClockEnd || null,
            e.chatSnippet || null,
            num(e.chatCount),
            num(e.chatOffsetSeconds),
            e.transcript || null,
            e.transcriptAt || null,
            e.mmPostedAt || null,
            e.caption || null,
            e.captionDesc || null,
            e.captionAt || null,
            e.createdBy || null,
            new Date().toISOString(),
        );
    }

    listInternalClips(opts: { channel?: string | null; q?: string | null; status?: string | null; transcriptState?: 'needs' | 'transcribed' | 'quiet' | 'ready' | null; limit?: number } = {}): Array<Record<string, any>> {
        if (!this.db) return [];
        const limit = Math.min(300, Math.max(1, Number(opts.limit) || 50));
        const where: string[] = [];
        const params: any[] = [];
        // Internal_clips stores the transcript as a JSON blob; a clip "needs" a
        // transcription when it never got one OR one came back empty (quiet).
        const segsNonEmpty = "(COALESCE(json_array_length(json_extract(transcript, '$.segments')), 0) > 0)";
        const channel = String(opts.channel || '').replace(/^#/, '').trim().toLowerCase();
        if (channel) { where.push('LOWER(channel) = ?'); params.push(channel); }
        const q = String(opts.q || '').trim();
        if (q) {
            const like = `%${q}%`;
            where.push('(LOWER(COALESCE(channel,\'\')) LIKE ? OR LOWER(COALESCE(title,\'\')) LIKE ? OR LOWER(COALESCE(vod_title,\'\')) LIKE ?)');
            params.push(like, like, like);
        }
        const status = String(opts.status || '').trim();
        if (status) { where.push('status = ?'); params.push(status); }
        switch (String(opts.transcriptState || '')) {
            case 'needs':
                where.push(`NOT ${segsNonEmpty}`); // never attempted OR quiet
                break;
            case 'quiet':
                where.push(`transcript IS NOT NULL AND transcript <> '' AND NOT ${segsNonEmpty}`);
                break;
            case 'transcribed':
                where.push(segsNonEmpty);
                break;
            case 'ready':
                where.push(`status = 'completed' AND ${segsNonEmpty} AND COALESCE(caption, '') <> ''`);
                break;
            default:
                break;
        }
        const sql = `SELECT * FROM internal_clips ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT ?`;
        params.push(limit);
        return this.db.prepare(sql).all(...params) as unknown as Array<Record<string, any>>;
    }

    /** Transcription/public-ready counts for the catch-up strip on /warden/vod-clips. */
    internalClipStats(): { total: number; needs: number; transcribed: number; quiet: number; ready: number } {
        if (!this.db) return { total: 0, needs: 0, transcribed: 0, quiet: 0, ready: 0 };
        const db = this.db; // narrowed copy so the closure below stays non-null
        const segsNonEmpty = "(COALESCE(json_array_length(json_extract(transcript, '$.segments')), 0) > 0)";
        const one = (sql: string): number => {
            try {
                const r = db.prepare(sql).get() as { c: number } | undefined;
                return Number(r?.c) || 0;
            } catch { return 0; }
        };
        const total = one('SELECT COUNT(*) AS c FROM internal_clips');
        const transcribed = one(`SELECT COUNT(*) AS c FROM internal_clips WHERE ${segsNonEmpty}`);
        const quiet = one(`SELECT COUNT(*) AS c FROM internal_clips WHERE transcript IS NOT NULL AND transcript <> '' AND NOT ${segsNonEmpty}`);
        const ready = one(`SELECT COUNT(*) AS c FROM internal_clips WHERE status = 'completed' AND ${segsNonEmpty} AND COALESCE(caption, '') <> ''`);
        return { total, needs: Math.max(0, total - transcribed), transcribed, quiet, ready };
    }

    getInternalClip(id: string): Record<string, any> | null {
        if (!this.db) return null;
        const row = this.db.prepare('SELECT * FROM internal_clips WHERE id = ?').get(String(id || '')) as Record<string, any> | undefined;
        return row || null;
    }

    /** Find an internal clip by its Scribe job id (webhook fast-path). */
    getInternalClipByJobId(jobId: string): Record<string, any> | null {
        if (!this.db || !jobId) return null;
        const row = this.db.prepare('SELECT * FROM internal_clips WHERE job_id = ? LIMIT 1').get(String(jobId)) as Record<string, any> | undefined;
        return row || null;
    }

    deleteInternalClip(id: string): boolean {
        if (!this.db) return false;
        const r = this.db.prepare('DELETE FROM internal_clips WHERE id = ?').run(String(id || ''));
        return Number((r as any)?.changes) > 0;
    }

    /** Overwrite a clip's stored transcript (re-transcribe / manual edit).
     *  Intentionally NOT COALESCE — this REPLACES the transcript. */
    setInternalClipTranscript(id: string, transcriptJson: string): boolean {
        if (!this.db || !id) return false;
        const r = this.db.prepare('UPDATE internal_clips SET transcript = ?, transcript_at = ? WHERE id = ?').run(
            String(transcriptJson || '') || null,
            new Date().toISOString(),
            String(id),
        );
        return Number((r as any)?.changes) > 0;
    }

    /** Toggle the public appearance of an internal clip (the /moments library). */
    setInternalClipPublic(id: string, visible: boolean): boolean {
        if (!this.db || !id) return false;
        const r = this.db.prepare(
            'UPDATE internal_clips SET public_visible = ?, public_at = COALESCE(?, public_at) WHERE id = ?'
        ).run(visible ? 1 : 0, visible ? new Date().toISOString() : null, String(id));
        return Number((r as any)?.changes) > 0;
    }

    /** Internal clips shown on the public /moments page (newest first). */
    listPublicMoments(limit = 60): Array<Record<string, any>> {
        if (!this.db) return [];
        const lim = Math.min(200, Math.max(1, Number(limit) || 60));
        return this.db.prepare(
            `SELECT * FROM internal_clips WHERE public_visible = 1
             ORDER BY COALESCE(public_at, created_at) DESC LIMIT ?`
        ).all(lim) as unknown as Array<Record<string, any>>;
    }

    /** Edit the crew-facing fields of an internal clip (title / caption /
     *  description). Mirror of updateClipEditable: undefined keeps the stored
     *  value, a defined value replaces it, and ANY manual edit marks the row
     *  hand_reviewed (so UI can show "AI caption" vs "hand reviewed"). */
    updateInternalClipEditable(id: string, f: { title?: string | null; caption?: string | null; captionDesc?: string | null } = {}): Record<string, any> | null {
        if (!this.db) return null;
        const row = this.getInternalClip(id);
        if (!row) return null;
        this.db.prepare(`
            UPDATE internal_clips
            SET title = ?, caption = ?, caption_desc = ?, hand_reviewed = 1
            WHERE id = ?
        `).run(
            f.title !== undefined ? (String(f.title).trim() || null) : row.title,
            f.caption !== undefined ? (String(f.caption).trim() || null) : row.caption,
            f.captionDesc !== undefined ? (String(f.captionDesc).trim() || null) : row.caption_desc,
            String(id || ''),
        );
        return this.getInternalClip(id);
    }

    /** Set the hand-reviewed flag directly (0 after an AI re-caption so the
     *  pill honestly reads "AI generated" again; 1 after manual edits). */
    setInternalClipHandReviewed(id: string, value: 0 | 1): boolean {
        if (!this.db || !id) return false;
        const r = this.db.prepare('UPDATE internal_clips SET hand_reviewed = ? WHERE id = ?').run(Number(value) ? 1 : 0, String(id));
        return Number((r as any)?.changes) > 0;
    }

    /** Clips-side twin of setInternalClipHandReviewed: a fresh AI caption must
     *  flip the crawled clip's pill back to "AI generated" (manual edits set
     *  it via updateClipEditable). */
    setClipHandReviewed(clipId: string, value: 0 | 1): boolean {
        if (!this.db || !clipId) return false;
        const r = this.db.prepare('UPDATE clip_entries SET hand_reviewed = ? WHERE clip_id = ?').run(Number(value) ? 1 : 0, String(clipId));
        return Number((r as any)?.changes) > 0;
    }

    // ----- clip tags / visibility / manual edits --------------------------------

    /** Every distinct tag across all clips, A–Z (toolbar + tag filters).
     *  Merge-aware: same-key variants collapse to the registry's canonical
     *  spelling, so "reaction" and "reactions" list once. */
    distinctTags(): Array<string> {
        if (!this.db) return [];
        const rows = this.db.prepare("SELECT tags FROM clip_entries WHERE COALESCE(tags, '') != ''").all() as unknown as Array<{ tags: string }>;
        const reg = new Map<string, string>();
        for (const r of this.db.prepare('SELECT key, name FROM clip_tags').all() as unknown as Array<{ key: string, name: string }>) {
            if (r && r.key && r.name) reg.set(String(r.key), String(r.name));
        }
        const byKey = new Map<string, string>();
        for (const row of rows || []) {
            try {
                const arr = JSON.parse(String(row.tags || '[]'));
                if (!Array.isArray(arr)) continue;
                for (const t of arr) {
                    const name = String(t).trim().toLowerCase();
                    const key = clipTagKey(name);
                    if (!name || !key) continue;
                    byKey.set(key, reg.get(key) || name);
                }
            } catch { /* legacy malformed json — skip */ }
        }
        return [...byKey.values()].sort((a, b) => a.localeCompare(b));
    }

    /** Register one spelling under its merge key, keeping the nicest canonical
     *  name among every alias seen so far (stability: later writes merge into
     *  it instead of flip-flopping the display). */
    private upsertClipTag(name: string): void {
        if (!this.db) return;
        const key = clipTagKey(name);
        if (!key) return;
        const row = this.db.prepare('SELECT name, aliases FROM clip_tags WHERE key = ?').get(key) as { name: string, aliases: string } | undefined;
        const now = new Date().toISOString();
        if (!row) {
            this.db.prepare('INSERT INTO clip_tags (key, name, aliases, updated_at) VALUES (?, ?, ?, ?)')
                .run(key, name, JSON.stringify([name]), now);
            return;
        }
        const aliases: string[] = [];
        try {
            const parsed = JSON.parse(String(row.aliases || '[]'));
            if (Array.isArray(parsed)) aliases.push(...parsed.map((a: any) => String(a)));
        } catch { /* keep the seen-so-far list */ }
        if (!aliases.includes(name)) aliases.push(name);
        this.db.prepare('UPDATE clip_tags SET name = ?, aliases = ?, updated_at = ? WHERE key = ?')
            .run(bestTagDisplay(aliases), JSON.stringify(aliases), now, key);
    }

    /** Canonical spelling for one raw tag (unknown keys are registered). */
    private canonicalTag(raw: string): string {
        const name = clipTagDisplay(raw);
        const key = clipTagKey(name);
        if (!this.db || !name || !key) return '';
        const row = this.db.prepare('SELECT name FROM clip_tags WHERE key = ?').get(key) as { name: string } | undefined;
        if (row && String(row.name || '').trim()) return String(row.name);
        this.upsertClipTag(name);
        return name;
    }

    /** Merge a raw tag list: one canonical spelling per key, collapse
     *  same-key variants (plural / roman / case folding), cap at `cap`.
     *  Returns the stored JSON-array string, or null when nothing remains. */
    mergeClipTags(input: unknown, cap = 5): string | null {
        let raw: string[] = [];
        if (Array.isArray(input)) raw = input.map((t) => String(t));
        else if (typeof input === 'string') raw = String(input).split(',').map((t) => t.trim());
        const seen = new Set<string>();
        const out: string[] = [];
        const max = Math.max(1, Math.min(20, Number(cap) || 5));
        for (const r of raw) {
            const c = this.canonicalTag(r);
            const k = clipTagKey(c);
            if (c && k && !seen.has(k)) { seen.add(k); out.push(c); }
            if (out.length >= max) break;
        }
        return out.length ? JSON.stringify(out) : null;
    }

    /** Converge every stored tags column on the canonical spellings and keep
     *  the registry in sync. Idempotent — safe to run at every boot. */
    syncTagRegistry(): { scanned: number, updated: number } {
        if (!this.db) return { scanned: 0, updated: 0 };
        const rows = this.db.prepare("SELECT clip_id, tags FROM clip_entries WHERE COALESCE(tags, '') != ''").all() as unknown as Array<{ clip_id: string, tags: string }>;
        let updated = 0;
        for (const r of rows || []) {
            let arr: string[] = [];
            try { const p = JSON.parse(String(r.tags || '[]')); if (Array.isArray(p)) arr = p.map((t) => String(t)); } catch { continue; }
            if (!arr.length) continue;
            const merged = this.mergeClipTags(arr, arr.length);
            if (merged === null || merged === String(r.tags)) continue;
            this.db.prepare('UPDATE clip_entries SET tags = ? WHERE clip_id = ?').run(merged, String(r.clip_id || ''));
            updated += 1;
        }
        return { scanned: (rows || []).length, updated };
    }

    /** Show / hide a clip on the public library. False when the clip doesn't exist. */
    setClipPublicVisible(clipId: string, visible: boolean): boolean {
        if (!this.db) return false;
        const res = this.db.prepare('UPDATE clip_entries SET public_visible = ? WHERE clip_id = ?')
            .run(visible ? 1 : 0, String(clipId || ''));
        return Number((res as any).changes || 0) > 0;
    }

    /** Edit the crew-facing fields (title / caption / description / tags).
     *  Undefined keeps the stored value; a defined value replaces it (empty
     *  cleared to null). Returns the updated row, or null when not found. */
    updateClipEditable(clipId: string, f: { title?: string | null; caption?: string | null; description?: string | null; tags?: string[] | string | null } = {}): Record<string, any> | null {
        if (!this.db) return null;
        const row = this.getClip(clipId);
        if (!row) return null;
        this.db.prepare(`
            UPDATE clip_entries
            SET title = ?, caption = ?, description = ?, tags = ?, hand_reviewed = 1
            WHERE clip_id = ?
        `).run(
            f.title !== undefined ? (String(f.title).trim() || null) : row.title,
            f.caption !== undefined ? (String(f.caption).trim() || null) : row.caption,
            f.description !== undefined ? (String(f.description).trim() || null) : row.description,
            f.tags !== undefined ? this.mergeClipTags(f.tags) : row.tags,
            String(clipId || ''),
        );
        return this.getClip(clipId);
    }

    /** Snapshot one manual clip edit (action: 'edit' | 'revert') — the before
     *  values are what a one-click revert restores. */
    addClipEdit(e: { clipId: string; editor?: string | null; action?: 'edit' | 'revert'; before?: Record<string, any>; after?: Record<string, any> }): void {
        if (!this.db) return;
        const b = e.before || {};
        const a = e.after || {};
        this.db.prepare(`
            INSERT INTO clip_edits
                (clip_id, editor, action, title_before, caption_before, description_before, tags_before,
                 title_after, caption_after, description_after, tags_after, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            String(e.clipId || ''),
            String(e.editor || '').slice(0, 60) || null,
            e.action === 'revert' ? 'revert' : 'edit',
            b.title != null ? String(b.title).slice(0, 300) : null,
            b.caption != null ? String(b.caption).slice(0, 2000) : null,
            b.description != null ? String(b.description).slice(0, 2000) : null,
            b.tags != null ? String(b.tags).slice(0, 500) : null,
            a.title != null ? String(a.title).slice(0, 300) : null,
            a.caption != null ? String(a.caption).slice(0, 2000) : null,
            a.description != null ? String(a.description).slice(0, 2000) : null,
            a.tags != null ? String(a.tags).slice(0, 500) : null,
            new Date().toISOString(),
        );
    }

    /** Edit history for a clip, newest first. */
    listClipEdits(clipId: string, limit = 100): Array<Record<string, any>> {
        if (!this.db) return [];
        const n = Math.min(200, Math.max(1, Number(limit) || 100));
        return this.db.prepare('SELECT * FROM clip_edits WHERE clip_id = ? ORDER BY id DESC LIMIT ?')
            .all(String(clipId || ''), n) as unknown as Array<Record<string, any>>;
    }

    /** One edit-history row (for revert) or null. */
    getClipEdit(id: number): Record<string, any> | null {
        if (!this.db) return null;
        const row = this.db.prepare('SELECT * FROM clip_edits WHERE id = ?').get(Number(id) || 0) as Record<string, any> | undefined;
        return row || null;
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

    // ----- moment_comments (mirror of clip_comments) --------------------------

    listMomentComments(momentId: string, opts: { limit?: number, beforeId?: number | null } = {}): { items: Array<Record<string, any>>, nextBefore: number | null } {
        if (!this.db) return { items: [], nextBefore: null };
        const limit = Math.min(50, Math.max(1, Number(opts.limit) || 20));
        const beforeId = Number.isFinite(Number(opts.beforeId)) ? Number(opts.beforeId) : null;
        const sql = beforeId
            ? 'SELECT * FROM moment_comments WHERE moment_id = ? AND hidden = 0 AND id < ? ORDER BY id DESC LIMIT ?'
            : 'SELECT * FROM moment_comments WHERE moment_id = ? AND hidden = 0 ORDER BY id DESC LIMIT ?';
        const rows = (beforeId
            ? this.db.prepare(sql).all(String(momentId || ''), beforeId, limit + 1)
            : this.db.prepare(sql).all(String(momentId || ''), limit + 1)) as unknown as Array<Record<string, any>>;
        const hasMore = rows.length > limit;
        const items = rows.slice(0, limit).map((r) => ({
            id: Number(r.id), moment_id: String(r.moment_id), user_id: Number(r.user_id),
            body: String(r.body || ''), created_at: String(r.created_at || ''),
        }));
        const last = items[items.length - 1];
        return { items, nextBefore: hasMore && last ? Number(last.id) : null };
    }

    countMomentComments(momentId: string): number {
        if (!this.db) return 0;
        const row = this.db.prepare('SELECT COUNT(*) AS n FROM moment_comments WHERE moment_id = ? AND hidden = 0').get(String(momentId || '')) as { n: number } | undefined;
        return Number(row?.n) || 0;
    }

    addMomentComment(momentId: string, userId: number, body: string): Record<string, any> | null {
        if (!this.db) return null;
        const text = String(body || '').slice(0, 500).trim();
        if (!text) return null;
        const created = new Date().toISOString();
        const res = this.db.prepare(
            'INSERT INTO moment_comments (moment_id, user_id, body, created_at) VALUES (?, ?, ?, ?)'
        ).run(String(momentId || ''), Number(userId) || 0, text, created);
        return {
            id: Number(res.lastInsertRowid || 0),
            moment_id: String(momentId || ''), user_id: Number(userId) || 0,
            body: text, created_at: created,
        };
    }

    getMomentCommentById(id: number): Record<string, any> | undefined {
        if (!this.db) return undefined;
        const row = this.db.prepare('SELECT * FROM moment_comments WHERE id = ?').get(Number(id) || 0) as Record<string, any> | undefined;
        return row || undefined;
    }

    hideMomentComment(id: number): void {
        if (!this.db) return;
        this.db.prepare('UPDATE moment_comments SET hidden = 1 WHERE id = ?').run(Number(id) || 0);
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

    /** The channel's captured-chat coverage window (min/max tmi_sent_ts), so a
     *  zero count can honestly say "not captured yet" vs "captured but quiet". */
    chatCaptureSpan(channel: string): { fromMs: number; toMs: number } | null {
        if (!this.db) return null;
        const ch = String(channel || '').toLowerCase().replace(/^#/, '').trim();
        if (!ch) return null;
        try {
            const row = this.db.prepare(
                'SELECT MIN(tmi_sent_ts) AS a, MAX(tmi_sent_ts) AS b FROM chat_messages WHERE channel = ? AND tmi_sent_ts IS NOT NULL'
            ).get(ch) as { a?: number | string; b?: number | string } | undefined;
            const a = Number(row?.a);
            const b = Number(row?.b);
            return Number.isFinite(a) && Number.isFinite(b) ? { fromMs: a, toMs: b } : null;
        } catch {
            return null;
        }
    }

    /** Captured messages inside a window (newest-first), for clip chat context.
     *  `opts.excludeDeleted` drops messages a channel mod removed (`deleted_at`
     *  stamped — see chat-runner) so public panels only show what's still live. */
    listMessagesBetween(channel: string, fromIso: string, toIso: string, limit = 12, opts: { excludeDeleted?: boolean } = {}): Array<Record<string, any>> {
        if (!this.db) return [];
        const ch = String(channel || '').toLowerCase().replace(/^#/, '').trim();
        if (!ch) return [];
        const lim = Math.min(50, Math.max(1, Number(limit) || 12));
        const from = new Date(fromIso).getTime();
        const to = new Date(toIso).getTime();
        if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return [];
        try {
            const sql = opts.excludeDeleted
                ? 'SELECT * FROM chat_messages WHERE channel = ? AND tmi_sent_ts IS NOT NULL AND tmi_sent_ts BETWEEN ? AND ? AND deleted_at IS NULL ORDER BY tmi_sent_ts DESC LIMIT ?'
                : 'SELECT * FROM chat_messages WHERE channel = ? AND tmi_sent_ts IS NOT NULL AND tmi_sent_ts BETWEEN ? AND ? ORDER BY tmi_sent_ts DESC LIMIT ?';
            return this.db.prepare(sql).all(ch, from, to, lim) as unknown as Array<Record<string, any>>;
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
