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
    }

    async getChannelsByStreamer(username: string) {
        if (!this.db) throw new Error('Database not initialized');
        return this.db.prepare('SELECT * FROM youtube_channels WHERE streamer_id = ? ORDER BY order_index ASC').all(username.toLowerCase()) as unknown as YouTubeChannel[];
    }

    async getEnabledChannels() {
        if (!this.db) throw new Error('Database not initialized');
        return this.db.prepare('SELECT * FROM youtube_channels WHERE notifications_enabled = 1').all() as unknown as YouTubeChannel[];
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
