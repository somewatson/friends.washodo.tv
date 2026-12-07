import { DatabaseSync } from 'node:sqlite';
import { Logger } from './services/logger.service';

export type FeedEventType =
    | 'twitch_live'
    | 'twitch_offline'
    | 'youtube_live'
    | 'youtube_upload'
    | 'milestone'
    | 'admin_post'
    | 'member_post';

export type MilestoneSource = 'twitch' | 'youtube';

/** A raw row from the feed_events table (payload still JSON-encoded). */
export interface FeedEventRow {
    id: number;
    type: FeedEventType;
    actor: string;
    payload: string;
    occurred_at: string;
    dedup_key: string;
    hidden: number;
    pinned: number;
}

/** A feed event with its payload parsed into an object. */
export interface FeedEvent {
    id: number;
    type: FeedEventType;
    actor: string;
    payload: Record<string, unknown>;
    occurredAt: string;
    dedupKey: string;
    /** 1 = hidden from the public feed by an admin. */
    hidden: number;
    /** 1 = admin post pinned to the top of the public feed. */
    pinned: number;
}

export interface RecordFeedEventInput {
    type: FeedEventType;
    actor: string;
    payload?: Record<string, unknown>;
    /** Event time in ISO 8601; defaults to now. */
    occurredAt?: string;
    /** Natural dedup key (Twitch stream id, YouTube video id, live_since, ...). */
    dedupKey: string;
}

export interface FeedQuery {
    types?: FeedEventType[];
    actors?: string[];
    limit?: number;
    /** Cursor pagination: return only events with id < beforeId (older). */
    beforeId?: number;
    /** Include admin-hidden events (admin views). Defaults to false. */
    includeHidden?: boolean;
    /** Return only pinned events (admin posts pinned to the top). */
    pinnedOnly?: boolean;
}

/** Round-number follower/subscriber milestone ladder (per platform: Twitch followers / YouTube subs). */
export const MILESTONE_LADDER = [100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000];

/** Highest ladder rung <= value, or null when below the first rung. */
export function highestMilestone(value: number): number | null {
    let rung: number | null = null;
    for (const candidate of MILESTONE_LADDER) {
        if (value >= candidate) rung = candidate;
        else break;
    }
    return rung;
}

/** Retention cap: the feed keeps only the newest rows, like the log tables. */
const MAX_FEED_EVENTS = 2000;

export class FeedRepository {
    private db: DatabaseSync | null = null;
    private dbPath = process.env.DATABASE_PATH || './data/streamers.db';

    async init() {
        this.db = new DatabaseSync(this.dbPath);
        // Same resilience pragmas as the other repositories (WAL best-effort + busy timeout).
        try {
            this.db.exec('PRAGMA journal_mode = WAL');
            this.db.exec('PRAGMA synchronous = NORMAL');
        } catch (err) {
            Logger.warn('FeedRepository', `WAL journal mode unavailable; using default journal mode. | Context: ${(err as Error)?.message}`);
        }
        this.db.exec('PRAGMA busy_timeout = 5000');

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS feed_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                type TEXT NOT NULL,
                actor TEXT NOT NULL,
                payload TEXT NOT NULL,
                occurred_at TEXT NOT NULL,
                dedup_key TEXT NOT NULL,
                hidden INTEGER DEFAULT 0,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                UNIQUE (type, actor, dedup_key)
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_feed_events_time ON feed_events (occurred_at DESC, id DESC)');
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_feed_events_actor ON feed_events (actor)');

        // Migration for databases created before the moderation column existed.
        try { this.db.exec('ALTER TABLE feed_events ADD COLUMN hidden INTEGER DEFAULT 0'); } catch { /* column already exists */ }
        // Migration for the admin-post "pin to top" flag.
        try { this.db.exec('ALTER TABLE feed_events ADD COLUMN pinned INTEGER DEFAULT 0'); } catch { /* column already exists */ }

        // Per-(actor, source) milestone baselines. The first observation only
        // records where a streamer currently is; milestones are emitted only
        // when the count later CROSSES a higher rung (see recordMilestone).
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS feed_milestone_state (
                actor TEXT NOT NULL,
                source TEXT NOT NULL,
                last_rung INTEGER NOT NULL DEFAULT 0,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT,
                PRIMARY KEY (actor, source)
            )
        `);
    }

    private requireDb(): DatabaseSync {
        if (!this.db) throw new Error('Database not initialized');
        return this.db;
    }

    /**
     * Record a single activity event. Idempotent: the (type, actor, dedup_key)
     * unique constraint means the same natural event (a Twitch stream id, a
     * YouTube video id, a live_since timestamp, a milestone rung) can never be
     * recorded twice, no matter how often the polls run. Old events beyond the
     * retention cap are pruned after the insert.
     */
    async recordEvent(input: RecordFeedEventInput): Promise<boolean> {
        const db = this.requireDb();
        const actor = String(input.actor || '').trim().toLowerCase();
        if (!actor) {
            Logger.warn('FeedRepository', 'Skipping feed event with an empty actor.');
            return false;
        }
        if (!input.dedupKey) {
            Logger.warn('FeedRepository', `Skipping feed event with an empty dedup key. | Context: ${input.type}`);
            return false;
        }

        const occurredAt = input.occurredAt || new Date().toISOString();
        const result = db.prepare(
            'INSERT OR IGNORE INTO feed_events (type, actor, payload, occurred_at, dedup_key) VALUES (?, ?, ?, ?, ?)'
        ).run(input.type, actor, JSON.stringify(input.payload || {}), occurredAt, input.dedupKey);

        const inserted = Number(result.changes) > 0;
        if (inserted) {
            this.prune();
            if (process.env.DEBUG === 'true') {
                Logger.debug('FeedRepository', `Recorded ${input.type} for ${actor}. | Context: ${input.dedupKey}`);
            }
        }
        return inserted;
    }

    /**
     * Record a milestone ("crossed 1,000 Twitch followers") ONLY when the count
     * has grown past a round-number rung since the last time we observed this
     * (actor, source). The FIRST observation never emits — it just establishes a
     * baseline — so switching the feed on for the first time (or adding a new
     * streamer) does not fabricate milestones for historic follower counts.
     * Baselines are stored in feed_milestone_state; the event itself is deduped
     * by source:rung like every other feed event.
     */
    async recordMilestone(actor: string, source: MilestoneSource, currentCount: number): Promise<boolean> {
        const db = this.requireDb();
        const cleanActor = String(actor || '').trim().toLowerCase();
        if (!cleanActor) return false;

        const rung = highestMilestone(Number(currentCount) || 0);
        const baselineRow = db.prepare(
            'SELECT last_rung FROM feed_milestone_state WHERE actor = ? AND source = ?'
        ).get(cleanActor, source) as { last_rung: number } | undefined;

        // First observation: silently record where we are (0 if below the first
        // rung) and never emit, so historic counts don't flood the feed.
        if (!baselineRow) {
            db.prepare(
                'INSERT INTO feed_milestone_state (actor, source, last_rung, updated_at) VALUES (?, ?, ?, ?)'
            ).run(cleanActor, source, rung ?? 0, new Date().toISOString());
            return false;
        }

        const baseline = Number(baselineRow.last_rung) || 0;
        // No rung crossed since baseline (also covers follower-count dips).
        if (rung === null || rung <= baseline) return false;

        const recorded = await this.recordEvent({
            type: 'milestone',
            actor: cleanActor,
            payload: { source, value: rung },
            dedupKey: `${source}:${rung}`,
        });
        // Advance the baseline regardless of dedup (a re-cross after an admin
        // deletion must not re-trigger; only genuinely NEW growth should).
        db.prepare('UPDATE feed_milestone_state SET last_rung = ?, updated_at = ? WHERE actor = ? AND source = ?')
            .run(rung, new Date().toISOString(), cleanActor, source);
        if (recorded) {
            const label = source === 'twitch' ? 'Twitch followers' : 'YouTube subscribers';
            Logger.info('FeedRepository', `Milestone reached: ${cleanActor} crossed ${rung.toLocaleString()} ${label}.`);
        }
        return recorded;
    }

    /** Fetch a page of events, newest first, with cursor pagination. */
    async getFeed(query: FeedQuery = {}): Promise<{ items: FeedEvent[], nextBefore: number | null }> {
        const db = this.requireDb();
        const limit = Math.min(Math.max(1, Number(query.limit) || 50), 200);

        const conditions: string[] = [];
        const params: any[] = [];
        // Admin-hidden events never reach the public feed by default.
        if (!query.includeHidden) {
            conditions.push('hidden = 0');
        }
        if (query.pinnedOnly) {
            conditions.push('pinned = 1');
        }
        if (query.types && query.types.length) {
            conditions.push(`type IN (${query.types.map(() => '?').join(', ')})`);
            params.push(...query.types);
        }
        if (query.actors && query.actors.length) {
            conditions.push(`actor IN (${query.actors.map(() => '?').join(', ')})`);
            params.push(...query.actors.map((a) => String(a).trim().toLowerCase()));
        }
        if (query.beforeId) {
            conditions.push('id < ?');
            params.push(Number(query.beforeId));
        }
        const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

        // Fetch limit+1 so we can tell whether another page exists.
        const rows = db.prepare(
            `SELECT * FROM feed_events ${where} ORDER BY occurred_at DESC, id DESC LIMIT ?`
        ).all(...params, limit + 1) as unknown as FeedEventRow[];

        const page = rows.slice(0, limit);
        const items: FeedEvent[] = page.map((row) => {
            let payload: Record<string, unknown> = {};
            try { payload = JSON.parse(row.payload || '{}'); } catch { /* keep {} on corrupt payload */ }
            return {
                id: Number(row.id),
                type: row.type,
                actor: row.actor,
                payload,
                occurredAt: row.occurred_at,
                dedupKey: row.dedup_key,
                hidden: Number(row.hidden) || 0,
                pinned: Number(row.pinned) || 0,
            };
        });
        const nextBefore = rows.length > limit ? page[page.length - 1]?.id ?? null : null;
        return { items, nextBefore };
    }

    /**
     * The most recent event of a given type for an actor (e.g. the last
     * `twitch_live` for a streamer). Used by the offline transition to compute
     * stream duration from the recorded go-live time.
     */
    async getLatestEvent(actor: string, type: FeedEventType): Promise<FeedEvent | null> {
        const db = this.requireDb();
        const row = db.prepare(
            'SELECT * FROM feed_events WHERE actor = ? AND type = ? ORDER BY occurred_at DESC, id DESC LIMIT 1'
        ).get(String(actor || '').trim().toLowerCase(), type) as unknown as FeedEventRow | undefined;
        if (!row) return null;
        let payload: Record<string, unknown> = {};
        try { payload = JSON.parse(row.payload || '{}'); } catch { /* keep {} */ }
        return {
            id: Number(row.id),
            type: row.type,
            actor: row.actor,
            payload,
            occurredAt: row.occurred_at,
            dedupKey: row.dedup_key,
            hidden: Number(row.hidden) || 0,
            pinned: Number(row.pinned) || 0,
        };
    }

    /** Look up a single event by id, regardless of hidden state (admin use). */
    async getEventById(id: number): Promise<FeedEvent | null> {
        const db = this.requireDb();
        const row = db.prepare('SELECT * FROM feed_events WHERE id = ?').get(Number(id)) as unknown as FeedEventRow | undefined;
        if (!row) return null;
        let payload: Record<string, unknown> = {};
        try { payload = JSON.parse(row.payload || '{}'); } catch { /* keep {} */ }
        return {
            id: Number(row.id),
            type: row.type,
            actor: row.actor,
            payload,
            occurredAt: row.occurred_at,
            dedupKey: row.dedup_key,
            hidden: Number(row.hidden) || 0,
            pinned: Number(row.pinned) || 0,
        };
    }

    /** Merge a patch into an event's JSON payload (e.g. backfilled link metadata). */
    async updateEventPayload(id: number, patch: Record<string, unknown>): Promise<boolean> {
        const db = this.requireDb();
        const event = await this.getEventById(id);
        if (!event) return false;
        const merged = { ...event.payload, ...(patch || {}) };
        const result = db.prepare('UPDATE feed_events SET payload = ? WHERE id = ?')
            .run(JSON.stringify(merged), Number(id));
        return Number(result.changes) > 0;
    }

    /** Number of stored events (diagnostics/tests). */
    async count(): Promise<number> {
        const db = this.requireDb();
        const row = db.prepare('SELECT COUNT(*) AS c FROM feed_events').get() as { c: number };
        return Number(row?.c) || 0;
    }

    /** Show or hide an event from the public feed. Returns false when the id doesn't exist. */
    async setHidden(id: number, hidden: boolean): Promise<boolean> {
        const db = this.requireDb();
        const result = db.prepare('UPDATE feed_events SET hidden = ? WHERE id = ?').run(hidden ? 1 : 0, Number(id));
        return Number(result.changes) > 0;
    }

    /** Pin or unpin an event (pinned admin posts stick to the top of the public feed). */
    async setPinned(id: number, pinned: boolean): Promise<boolean> {
        const db = this.requireDb();
        const result = db.prepare('UPDATE feed_events SET pinned = ? WHERE id = ?').run(pinned ? 1 : 0, Number(id));
        return Number(result.changes) > 0;
    }

    /** Permanently delete a single event. Returns false when the id doesn't exist. */
    async deleteEvent(id: number): Promise<boolean> {
        const db = this.requireDb();
        const result = db.prepare('DELETE FROM feed_events WHERE id = ?').run(Number(id));
        return Number(result.changes) > 0;
    }

    /** Permanently delete every stored event (moderation "clear feed"). Returns the number removed. */
    async clearAll(): Promise<number> {
        const db = this.requireDb();
        const result = db.prepare('DELETE FROM feed_events').run();
        return Number(result.changes) || 0;
    }

    /** Counts for the admin moderation page: total, hidden, and breakdown by type. */
    async getStats(): Promise<{ total: number, hidden: number, byType: Record<string, number> }> {
        const db = this.requireDb();
        const total = Number((db.prepare('SELECT COUNT(*) AS c FROM feed_events').get() as { c: number })?.c) || 0;
        const hidden = Number((db.prepare('SELECT COUNT(*) AS c FROM feed_events WHERE hidden = 1').get() as { c: number })?.c) || 0;
        const byType: Record<string, number> = {
            twitch_live: 0, twitch_offline: 0, youtube_live: 0, youtube_upload: 0, milestone: 0,
        };
        const rows = db.prepare('SELECT type, COUNT(*) AS c FROM feed_events GROUP BY type').all() as { type: string, c: number }[];
        for (const row of rows) {
            if (row.type in byType) byType[row.type] = Number(row.c) || 0;
        }
        return { total, hidden, byType };
    }

    /** Keep only the newest rows (mirrors the log-table retention pattern). */
    private prune() {
        if (!this.db) return;
        this.db.prepare(
            `DELETE FROM feed_events
             WHERE id NOT IN (SELECT id FROM feed_events ORDER BY occurred_at DESC, id DESC LIMIT ?)`
        ).run(MAX_FEED_EVENTS);
    }
}
