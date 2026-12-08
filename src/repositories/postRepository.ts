import { DatabaseSync } from 'node:sqlite';
import { Logger } from '../services/logger.service';

export interface TierRow {
    slug: string;
    name: string;
    price_cents: number;
    daily_post_limit: number;
    digest_enabled: number;
    pin_eligible: number;
    sort_order: number;
}

/** Posts are held in their own table; `live` ones also emit a feed event. */
export interface PostRow {
    id: number;
    user_id: number;
    body: string;
    url: string | null;
    /** live = visible on the feed now; digest = queued for the next digest. */
    status: 'live' | 'digest';
    digest_date: string | null;
    hidden: number;
    created_at: string;
}

export type PostStatus = PostRow['status'];

export interface PostInput {
    body: string;
    url?: string | null;
    status: PostStatus;
    digestDate?: string | null;
}

const TIER_SEEDS: Array<Omit<TierRow, 'name' | 'price_cents'> & { name: string; price_cents: number }> = [
    { slug: 'free', name: 'Free', price_cents: 0, daily_post_limit: 0, digest_enabled: 0, pin_eligible: 0, sort_order: 0 },
    { slug: 'supporter', name: 'Supporter', price_cents: 500, daily_post_limit: 1, digest_enabled: 1, pin_eligible: 0, sort_order: 1 },
    { slug: 'vip', name: 'VIP', price_cents: 1000, daily_post_limit: 5, digest_enabled: 1, pin_eligible: 1, sort_order: 2 },
];

/** UTC calendar day for a date ("YYYY-MM-DD"). */
export function utcDay(date: Date | string | number = new Date()): string {
    return new Date(date).toISOString().slice(0, 10);
}

/** The UTC day after `date` ("YYYY-MM-DD"). */
export function nextUtcDay(date: Date | string | number = new Date()): string {
    const t = new Date(date).getTime();
    return new Date(t + 24 * 3600 * 1000).toISOString().slice(0, 10);
}

export class PostRepository {
    private db: DatabaseSync | null = null;
    private dbPath = process.env.DATABASE_PATH || './data/streamers.db';

    async init(): Promise<void> {
        this.db = new DatabaseSync(this.dbPath);
        try {
            this.db.exec('PRAGMA journal_mode = WAL');
            this.db.exec('PRAGMA synchronous = NORMAL');
        } catch (err) {
            Logger.warn('PostRepository', `WAL journal mode unavailable; using default. | Context: ${(err as Error)?.message}`);
        }
        this.db.exec('PRAGMA busy_timeout = 5000');

        // Tiers are DB-driven so the per-day limits can change without a deploy.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS tiers (
                slug TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                price_cents INTEGER NOT NULL DEFAULT 0,
                daily_post_limit INTEGER NOT NULL DEFAULT 0,
                digest_enabled INTEGER NOT NULL DEFAULT 0,
                pin_eligible INTEGER NOT NULL DEFAULT 0,
                sort_order INTEGER NOT NULL DEFAULT 0
            )
        `);

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS posts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                body TEXT NOT NULL,
                url TEXT,
                status TEXT NOT NULL DEFAULT 'live',
                digest_date TEXT,
                hidden INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_posts_live ON posts (status, created_at DESC)');
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_posts_digest ON posts (digest_date)');
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_posts_user ON posts (user_id, created_at DESC)');

        // Member digest (community posts beyond the daily limit): singleton
        // settings row + an append-only run log, mirroring the YouTube digest.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS member_digest_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                cron_schedule TEXT NOT NULL DEFAULT '0 5 * * *',
                is_enabled INTEGER NOT NULL DEFAULT 0,
                last_run_at TEXT
            )
        `);
        this.db.prepare('INSERT OR IGNORE INTO member_digest_settings (id, cron_schedule, is_enabled) VALUES (1, ?, 0)').run('0 5 * * *');
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS member_digest_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                run_at TEXT NOT NULL,
                digest_date TEXT NOT NULL,
                posts_count INTEGER NOT NULL DEFAULT 0,
                recipients INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            )
        `);

        const stmt = this.db.prepare(`
            INSERT OR IGNORE INTO tiers (slug, name, price_cents, daily_post_limit, digest_enabled, pin_eligible, sort_order)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `);
        for (const t of TIER_SEEDS) stmt.run(t.slug, t.name, t.price_cents, t.daily_post_limit, t.digest_enabled, t.pin_eligible, t.sort_order);
    }

    private requireDb(): DatabaseSync {
        if (!this.db) throw new Error('PostRepository not initialized');
        return this.db;
    }

    // ----- tiers --------------------------------------------------------------

    getTier(slug: string): TierRow | undefined {
        const row = this.requireDb().prepare('SELECT * FROM tiers WHERE slug = ?').get(String(slug || '')) as TierRow | undefined;
        return row;
    }

    getTiers(): TierRow[] {
        const rows = this.requireDb().prepare('SELECT * FROM tiers ORDER BY sort_order, slug').all() as any[];
        return (rows || []).map((r) => ({
            slug: String(r.slug),
            name: String(r.name),
            price_cents: Number(r.price_cents) || 0,
            daily_post_limit: Number(r.daily_post_limit) || 0,
            digest_enabled: Number(r.digest_enabled) || 0,
            pin_eligible: Number(r.pin_eligible) || 0,
            sort_order: Number(r.sort_order) || 0,
        }));
    }

    // ----- posts --------------------------------------------------------------

    /** How many `live` posts the user has today (the daily-limit counter). */
    countLivePostsOnDay(userId: number, day: string): number {
        const row = this.requireDb().prepare(`
            SELECT COUNT(*) AS c FROM posts
            WHERE user_id = ? AND status = 'live' AND hidden = 0 AND substr(created_at, 1, 10) = ?
        `).get(userId, day) as { c: number };
        return Number(row?.c || 0);
    }

    addPost(userId: number, input: PostInput): PostRow {
        const db = this.requireDb();
        const now = new Date().toISOString();
        const res = db.prepare(`
            INSERT INTO posts (user_id, body, url, status, digest_date, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
        `).run(
            userId,
            input.body,
            input.url || null,
            input.status,
            input.digestDate || null,
            now,
        );
        const row = db.prepare('SELECT * FROM posts WHERE id = ?').get(Number(res.lastInsertRowid)) as PostRow | undefined;
        if (!row) throw new Error('Failed to load created post');
        return row;
    }

    getPostsForUser(userId: number, limit = 20): PostRow[] {
        const rows = this.requireDb().prepare(`
            SELECT * FROM posts WHERE user_id = ? ORDER BY id DESC LIMIT ?
        `).all(userId, Math.min(50, Math.max(1, limit))) as any[];
        return (rows || []).map((r) => this.row(r));
    }

    getPost(postId: number): PostRow | undefined {
        const row = this.requireDb().prepare('SELECT * FROM posts WHERE id = ?').get(postId) as any;
        return row ? this.row(row) : undefined;
    }

    getRecentPosts(limit = 100): PostRow[] {
        const rows = this.requireDb().prepare(`
            SELECT * FROM posts WHERE hidden = 0 ORDER BY id DESC LIMIT ?
        `).all(Math.min(500, Math.max(1, limit))) as any[];
        return (rows || []).map((r) => this.row(r));
    }

    /** Posts queued for a specific digest day (status=digest), for the roll-up. */
    getPostsForDigestDate(digestDate: string): PostRow[] {
        const rows = this.requireDb().prepare(`
            SELECT * FROM posts WHERE status = 'digest' AND digest_date = ? AND hidden = 0 ORDER BY id ASC
        `).all(digestDate) as any[];
        return (rows || []).map((r) => this.row(r));
    }

    private row(r: any): PostRow {
        return {
            id: Number(r.id),
            user_id: Number(r.user_id),
            body: String(r.body || ''),
            url: r.url ? String(r.url) : null,
            status: r.status === 'digest' ? 'digest' : 'live',
            digest_date: r.digest_date ? String(r.digest_date) : null,
            hidden: Number(r.hidden) || 0,
            created_at: String(r.created_at),
        };
    }

    // ----- member digest -------------------------------------------------------

    getMemberDigestSettings(): { cron_schedule: string; is_enabled: boolean; last_run_at: string | null } {
        const row = this.requireDb().prepare('SELECT cron_schedule, is_enabled, last_run_at FROM member_digest_settings WHERE id = 1').get() as any;
        return {
            cron_schedule: String(row?.cron_schedule || '0 5 * * *'),
            is_enabled: Number(row?.is_enabled) === 1,
            last_run_at: row?.last_run_at ? String(row.last_run_at) : null,
        };
    }

    setMemberDigestSettings(input: { cronSchedule?: string; enabled?: boolean }): boolean {
        const sets: string[] = [];
        const params: Array<string | number> = [];
        if (input.cronSchedule !== undefined) { sets.push('cron_schedule = ?'); params.push(input.cronSchedule); }
        if (input.enabled !== undefined) { sets.push('is_enabled = ?'); params.push(input.enabled ? 1 : 0); }
        if (!sets.length) return false;
        sets.push('id = 1');
        params.push(1);
        const res = this.requireDb().prepare(`UPDATE member_digest_settings SET ${sets.join(', ')} WHERE id = ?`).run(...params);
        return Number(res.changes) > 0;
    }

    setMemberDigestLastRun(at?: Date): void {
        this.requireDb().prepare('UPDATE member_digest_settings SET last_run_at = ? WHERE id = 1')
            .run((at || new Date()).toISOString());
    }

    recordMemberDigestRun(input: { digestDate: string; postsCount: number; recipients: number }): void {
        this.requireDb().prepare(`
            INSERT INTO member_digest_log (run_at, digest_date, posts_count, recipients, created_at)
            VALUES (?, ?, ?, ?, ?)
        `).run(new Date().toISOString(), input.digestDate, input.postsCount, input.recipients, new Date().toISOString());
    }

    getMemberDigestRuns(limit = 14): Array<{ run_at: string; digest_date: string; posts_count: number; recipients: number }> {
        const rows = this.requireDb().prepare(`
            SELECT run_at, digest_date, posts_count, recipients FROM member_digest_log ORDER BY id DESC LIMIT ?
        `).all(Math.min(60, Math.max(1, limit))) as any[];
        return (rows || []).map((r) => ({
            run_at: String(r.run_at),
            digest_date: String(r.digest_date),
            posts_count: Number(r.posts_count),
            recipients: Number(r.recipients),
        }));
    }

    /** Digest-published posts for a date, with the author's display name joined in. */
    getDigestPostsForDate(digestDate: string): Array<{ id: number; author: string; body: string; url: string; created_at: string }> {
        try {
            const rows = this.requireDb().prepare(`
                SELECT p.id, p.body, p.url, p.created_at, COALESCE(u.display_name, 'Community member') AS author
                FROM posts p
                LEFT JOIN users u ON u.id = p.user_id
                WHERE p.status = 'digest' AND p.digest_date = ? AND p.hidden = 0
                ORDER BY p.id ASC
            `).all(digestDate) as any[];
            return (rows || []).map((r) => ({
                id: Number(r.id),
                author: String(r.author || 'Community member'),
                body: String(r.body || ''),
                url: r.url ? String(r.url) : '',
                created_at: String(r.created_at),
            }));
        } catch (err: any) {
            // The join touches the users table (owned by another repo). If that
            // schema isn't available yet, degrade to "Community member" authors.
            try {
                return this.getPostsForDigestDate(digestDate).map((p) => ({
                    id: p.id,
                    author: 'Community member',
                    body: p.body,
                    url: p.url || '',
                    created_at: p.created_at,
                }));
            } catch {
                Logger.warn('PostRepository', `Digest posts lookup failed | Context: ${err?.message}`);
                return [];
            }
        }
    }

    // ----- moderator -----------------------------------------------------------------

    /** Posts waiting in the digest queue (count + digest-date buckets). */
    countQueuedDigestPosts(): { queued: number; forToday: number } {
        try {
            const queuedRow = this.requireDb().prepare("SELECT COUNT(*) AS c FROM posts WHERE status = 'digest' AND hidden = 0").get() as { c: number };
            const forTodayRow = this.requireDb().prepare('SELECT COUNT(*) AS c FROM posts WHERE status = ? AND digest_date = ? AND hidden = 0')
                .get('digest', utcDay()) as { c: number };
            return { queued: Number(queuedRow?.c || 0), forToday: Number(forTodayRow?.c || 0) };
        } catch {
            return { queued: 0, forToday: 0 };
        }
    }

    setPostHidden(postId: number, hidden: boolean): boolean {
        const res = this.requireDb().prepare('UPDATE posts SET hidden = ? WHERE id = ?').run(hidden ? 1 : 0, postId);
        return Number(res.changes) > 0;
    }
}
