import { DatabaseSync } from 'node:sqlite';
import { Logger } from './services/logger.service';

export interface YouTubeChannel {
    id: number;
    streamer_id: string;
    channel_id: string;
    channel_name: string;
    url: string;
    order_index: number;
    is_visible: boolean;
    notifications_enabled: boolean;
    notification_type: 'live' | 'all';
    last_notified_video_id: string | null;
}

export interface StreamerLink {
    id: number;
    streamer_id: string;
    label: string;
    url: string;
    order_index: number;
    title?: string;
    description?: string;
    icon_url?: string;
    image_url?: string;
    fetched_at?: string;
}

/** A non-live upload (video or short) queued for the per-streamer daily digest. */
export interface PendingVideoItem {
    id: number;
    streamer_id: string;
    channel_id: string;
    channel_name: string | null;
    video_id: string;
    title: string | null;
    url: string | null;
    thumbnail: string | null;
    published_at: string | null;
    detected_at: string;
}

export interface DigestSettingsRow {
    id: number;
    cron_schedule: string;
    is_enabled: number;
    last_run_at: string | null;
}

// Normalize a boolean/numeric flag field for storage in SQLite (no native booleans).
// undefined/null defaults to `def`; true/1 -> 1; false/0 -> 0.
function normalizeFlag(value: unknown, def: number): number {
    if (value === undefined || value === null) return def;
    return value ? 1 : 0;
}

export class YouTubeStateRepository {
    private db: DatabaseSync | null = null;
    private dbPath = process.env.DATABASE_PATH || './data/streamers.db';

    async init() {
        this.db = new DatabaseSync(this.dbPath);
        // Same resilience pragmas as StreamerStateRepository (WAL best-effort + busy timeout).
        try {
            this.db.exec('PRAGMA journal_mode = WAL');
            this.db.exec('PRAGMA synchronous = NORMAL');
        } catch (err) {
            Logger.warn('YouTubeStateRepository', `WAL journal mode unavailable; using default journal mode. | Context: ${(err as Error)?.message}`);
        }
        this.db.exec('PRAGMA busy_timeout = 5000');

        // Daily digest queue: ONE row per channel, holding the current "newest
        // upload we have NOT yet shown in a digest" candidate. The scan upsets
        // it whenever a channel gets a newer upload; the digest consumes it and
        // remembers the shown video via youtube_channels.last_digest_video_id.
        // UNIQUE(channel_id, video_id) is a leftover from the old multi-row
        // model; the upsert keeps exactly one row per channel, so it never
        // trips. Migrate any legacy multi-row backlog down to the newest row
        // per channel so the first post-rework digest is one-video-per-channel.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS youtube_pending (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                streamer_id TEXT,
                channel_id TEXT,
                channel_name TEXT,
                video_id TEXT,
                title TEXT,
                url TEXT,
                thumbnail TEXT,
                published_at TEXT,
                detected_at TEXT,
                UNIQUE(channel_id, video_id)
            )
        `);
        this.db.exec(`
            DELETE FROM youtube_pending
            WHERE id NOT IN (
                SELECT MAX(id) FROM youtube_pending GROUP BY channel_id
            )
        `);

        // Single-row settings for the daily digest. Cron is stored/executed in
        // UTC; the admin UI translates to/from the user's local time.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS youtube_digest_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                cron_schedule TEXT DEFAULT '0 21 * * *',
                is_enabled INTEGER DEFAULT 0,
                last_run_at TEXT
            )
        `);
        this.db.prepare('INSERT OR IGNORE INTO youtube_digest_settings (id, cron_schedule, is_enabled) VALUES (1, \'0 21 * * *\', 0)').run();

        // Digest history: ONE row per SENT digest (only non-empty runs are
        // logged), so chat (`!digest`) and admin can replay the most recent
        // digest exactly as it was delivered. The items JSON mirrors the
        // payload that buildDigestPayload() produced at send time.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS youtube_digest_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                sent_at TEXT,
                total_items INTEGER,
                items_json TEXT
            )
        `);
    }

    async getChannelsByStreamer(username: string) {
        if (!this.db) throw new Error('Database not initialized');
        return this.db.prepare('SELECT * FROM youtube_channels WHERE streamer_id = ? ORDER BY order_index ASC').all(username.toLowerCase()) as unknown as YouTubeChannel[];
    }

    async getEnabledChannels() {
        if (!this.db) throw new Error('Database not initialized');
        return this.db.prepare('SELECT * FROM youtube_channels WHERE notifications_enabled = 1').all() as unknown as YouTubeChannel[];
    }

    async getAllChannels() {
        if (!this.db) throw new Error('Database not initialized');
        return this.db.prepare('SELECT * FROM youtube_channels ORDER BY streamer_id, order_index ASC').all() as unknown as YouTubeChannel[];
    }

    async updateChannelNotificationType(id: number, type: 'live' | 'all') {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE youtube_channels SET notification_type = ? WHERE id = ?').run(type, id);
    }

    /** Correct a channel's identity (channel_id/name/url) without touching any toggles. */
    async updateChannelIdentity(id: number, identity: { channel_id: string, channel_name?: string | null, url?: string | null }) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE youtube_channels SET channel_id = ?, channel_name = ?, url = ? WHERE id = ?')
            .run(identity.channel_id, identity.channel_name ?? null, identity.url ?? null, id);
    }

    // ----- daily digest: one candidate per channel, newest-unseen only --------

    /**
     * Replace this channel's digest candidate with the newest upload (at most
     * one row per channel). Called on every scan; DELETE+INSERT keeps it exact.
     */
    async upsertPendingVideo(item: { streamer_id: string, channel_id: string, channel_name?: string | null, video_id: string, title?: string | null, url?: string | null, thumbnail?: string | null, published_at?: string | null }) {
        if (!this.db) throw new Error('Database not initialized');
        const channelId = item.channel_id ?? '';
        this.db.prepare('DELETE FROM youtube_pending WHERE channel_id = ?').run(channelId);
        this.db.prepare(`
            INSERT INTO youtube_pending (streamer_id, channel_id, channel_name, video_id, title, url, thumbnail, published_at, detected_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            item.streamer_id?.toLowerCase() ?? '',
            channelId,
            item.channel_name ?? null,
            item.video_id ?? '',
            item.title ?? null,
            item.url ?? null,
            item.thumbnail ?? null,
            item.published_at ?? null,
            new Date().toISOString()
        );
    }

    async getPendingItems() {
        if (!this.db) throw new Error('Database not initialized');
        return this.db.prepare('SELECT * FROM youtube_pending ORDER BY detected_at ASC').all() as unknown as PendingVideoItem[];
    }

    async getPendingCountsByStreamer(): Promise<Record<string, number>> {
        if (!this.db) throw new Error('Database not initialized');
        const rows = this.db.prepare('SELECT streamer_id, COUNT(*) as c FROM youtube_pending GROUP BY streamer_id').all() as { streamer_id: string, c: number }[];
        const out: Record<string, number> = {};
        for (const r of rows) out[String(r.streamer_id)] = Number(r.c) || 0;
        return out;
    }

    /** Remove a channel's candidate (used when its upload becomes the shown one). */
    async clearPendingForChannel(channelId: string) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('DELETE FROM youtube_pending WHERE channel_id = ?').run(channelId);
    }

    /** Mark a video as shown in a digest so the scan stops re-offering it. */
    async updateChannelLastDigestVideoByChannelId(channelId: string, videoId: string) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE youtube_channels SET last_digest_video_id = ? WHERE channel_id = ?').run(videoId, channelId);
    }

    async getDigestSettings(): Promise<DigestSettingsRow | null> {
        if (!this.db) throw new Error('Database not initialized');
        return (this.db.prepare('SELECT * FROM youtube_digest_settings WHERE id = 1').get() as unknown as DigestSettingsRow) || null;
    }

    async saveDigestSettings(settings: { cron_schedule: string, is_enabled: boolean }) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE youtube_digest_settings SET cron_schedule = ?, is_enabled = ? WHERE id = 1')
            .run(settings.cron_schedule, settings.is_enabled ? 1 : 0);
    }

    async setDigestLastRun(at = new Date().toISOString()) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE youtube_digest_settings SET last_run_at = ? WHERE id = 1').run(at);
    }

    /** Store a sent digest (the items it included) so "the most recent digest" can be replayed. */
    async recordDigest(items: any[]) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('INSERT INTO youtube_digest_log (sent_at, total_items, items_json) VALUES (?, ?, ?)')
            .run(new Date().toISOString(), (items || []).length, JSON.stringify(items || []));
    }

    /** Rewrite a stored digest's items (e.g. after a one-off stats backfill). */
    async updateDigestItems(id: number, items: any[]) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE youtube_digest_log SET items_json = ?, total_items = ? WHERE id = ?')
            .run(JSON.stringify(items || []), (items || []).length, id);
    }

    /** The most recent non-empty digest that was sent, or null if none has been recorded yet. */
    async getLastDigest(): Promise<{ id: number, sent_at: string, total_items: number, items: any[] } | null> {
        if (!this.db) throw new Error('Database not initialized');
        const row = this.db.prepare('SELECT * FROM youtube_digest_log ORDER BY id DESC LIMIT 1').get() as
            { id: number, sent_at: string, total_items: number, items_json: string } | undefined;
        if (!row) return null;
        let items: any[];
        try {
            items = JSON.parse(row.items_json || '[]');
        } catch {
            items = [];
        }
        return { id: row.id, sent_at: row.sent_at, total_items: row.total_items, items };
    }

    /** The most recent `limit` sent digests, newest first, with `beforeId` paging. */
    async getDigests(opts: { limit?: number, beforeId?: number | null } = {}): Promise<Array<{ id: number, sent_at: string, total_items: number, items: any[] }>> {
        if (!this.db) return [];
        const limit = Math.min(Math.max(1, Number(opts.limit) || 20), 100);
        let sql = 'SELECT * FROM youtube_digest_log';
        const params: any[] = [];
        if (opts.beforeId) { sql += ' WHERE id < ?'; params.push(Number(opts.beforeId)); }
        sql += ' ORDER BY id DESC LIMIT ?';
        params.push(limit);
        const rows = this.db.prepare(sql).all(...params) as unknown as Array<{ id: number, sent_at: string, total_items: number, items_json: string }>;
        return (rows || []).map((row) => {
            let items: any[];
            try { items = JSON.parse(row.items_json || '[]'); } catch { items = []; }
            return { id: row.id, sent_at: row.sent_at, total_items: Number(row.total_items) || 0, items };
        });
    }

    async saveChannel(channel: Partial<YouTubeChannel>) {
        if (!this.db) throw new Error('Database not initialized');
        
        if (channel.id) {
            this.db.prepare(`
                UPDATE youtube_channels 
                SET channel_id = ?, channel_name = ?, url = ?, order_index = ?, is_visible = ?, notifications_enabled = ?, notification_type = ?, last_notified_video_id = ?
                WHERE id = ?
            `).run(
                channel.channel_id ?? null, 
                channel.channel_name ?? null, 
                channel.url ?? null, 
                channel.order_index ?? 0, 
                channel.is_visible ? 1 : 0, 
                channel.notifications_enabled ? 1 : 0, 
                channel.notification_type ?? 'live',
                channel.last_notified_video_id ?? null, 
                channel.id
            );
        } else {
            const maxOrder = this.db.prepare('SELECT MAX(order_index) as max FROM youtube_channels WHERE streamer_id = ?').get(channel.streamer_id ?? '') as { max: number } | undefined;
            const nextOrder = (maxOrder?.max || 0) + 1;
            
            this.db.prepare(`
                INSERT INTO youtube_channels (streamer_id, channel_id, channel_name, url, order_index, is_visible, notifications_enabled, notification_type)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                channel.streamer_id?.toLowerCase() ?? '',
                channel.channel_id ?? '',
                channel.channel_name ?? '',
                channel.url ?? '',
                nextOrder,
                // Normalize flag fields (accept boolean or numeric 0/1; undefined defaults to enabled).
                normalizeFlag(channel.is_visible, 1),
                normalizeFlag(channel.notifications_enabled, 1),
                channel.notification_type ?? 'live'
            );
        }
    }

    async removeChannel(id: number) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('DELETE FROM youtube_channels WHERE id = ?').run(id);
    }

    async updateChannelVideoId(channelId: number, videoId: string) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE youtube_channels SET last_notified_video_id = ? WHERE id = ?').run(videoId, channelId);
    }

    async setChannelVisibility(id: number, visible: boolean) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE youtube_channels SET is_visible = ? WHERE id = ?').run(visible ? 1 : 0, id);
    }

    async setChannelNotificationEnabled(id: number, enabled: boolean) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE youtube_channels SET notifications_enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
    }

    async updateChannelOrder(id: number, orderIndex: number) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE youtube_channels SET order_index = ? WHERE id = ?').run(orderIndex, id);
    }

    async updateLinkOrder(id: number, orderIndex: number) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE streamer_links SET order_index = ? WHERE id = ?').run(orderIndex, id);
    }

    async getLinksByStreamer(username: string) {
        if (!this.db) throw new Error('Database not initialized');
        return this.db.prepare('SELECT * FROM streamer_links WHERE streamer_id = ? ORDER BY order_index ASC').all(username.toLowerCase()) as unknown as StreamerLink[];
    }

    async saveLink(link: Partial<StreamerLink>) {
        if (!this.db) throw new Error('Database not initialized');
        
        if (link.id) {
            this.db.prepare(`
                UPDATE streamer_links 
                SET label = ?, url = ?, order_index = ?
                WHERE id = ?
            `).run(link.label ?? '', link.url ?? '', link.order_index ?? 0, link.id);
        } else {
            const maxOrder = this.db.prepare('SELECT MAX(order_index) as max FROM streamer_links WHERE streamer_id = ?').get(link.streamer_id ?? '') as { max: number } | undefined;
            const nextOrder = (maxOrder?.max || 0) + 1;
            
            this.db.prepare(`
                INSERT INTO streamer_links (streamer_id, label, url, order_index)
                VALUES (?, ?, ?, ?)
            `).run(link.streamer_id?.toLowerCase() ?? '', link.label ?? '', link.url ?? '', nextOrder);
        }
    }

    async updateLinkMetadata(id: number, meta: { title: string | null, description: string | null, icon_url: string | null, image_url: string | null }) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE streamer_links SET title = ?, description = ?, icon_url = ?, image_url = ?, fetched_at = ? WHERE id = ?')
            .run(meta.title, meta.description, meta.icon_url, meta.image_url, new Date().toISOString(), id);
    }

    async removeLink(id: number) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('DELETE FROM streamer_links WHERE id = ?').run(id);
    }
}
