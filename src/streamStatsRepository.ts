import { DatabaseSync } from 'node:sqlite';
import { Logger } from './services/logger.service';

/**
 * Local, self-tracked Twitch streaming analytics.
 *
 * The Helix API does not expose watch time or historical viewer stats, so we
 * accumulate them ourselves from the status-check poll: a session is opened
 * the first time a streamer is observed live (Twitch's own `started_at` is the
 * authoritative stream start), sampled on every poll cycle (peak + running sum
 * for the average), and closed with its duration when the stream ends. All
 * writes are local SQLite and cheap; failures must never affect the poll loop.
 */

export interface StreamSessionRow {
    id: number;
    username: string;
    started_at: string;
    ended_at: string | null;
    duration_seconds: number;
    is_live: number;
    peak_viewers: number;
    viewer_samples: number;
    viewer_sum: number;
}

export interface StreamerStreamStats {
    username: string;
    streams: number;
    totalSeconds: number;
    avgSeconds: number;
    avgPeakViewers: number;
    avgViewers: number;
}

export class StreamStatsRepository {
    private db: DatabaseSync | null = null;
    private dbPath = process.env.DATABASE_PATH || './data/streamers.db';

    async init() {
        this.db = new DatabaseSync(this.dbPath);
        // Same resilience pragmas as the other repositories (WAL best-effort +
        // busy timeout), so concurrent writes from the app never deadlock.
        try {
            this.db.exec('PRAGMA journal_mode = WAL');
            this.db.exec('PRAGMA synchronous = NORMAL');
        } catch (err) {
            Logger.warn('StreamStatsRepository', `WAL journal mode unavailable; using default journal mode. | Context: ${(err as Error)?.message}`);
        }
        this.db.exec('PRAGMA busy_timeout = 5000');

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS stream_sessions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL,
                started_at TEXT NOT NULL,
                ended_at TEXT,
                duration_seconds INTEGER NOT NULL DEFAULT 0,
                is_live INTEGER NOT NULL DEFAULT 0,
                peak_viewers INTEGER NOT NULL DEFAULT 0,
                viewer_samples INTEGER NOT NULL DEFAULT 0,
                viewer_sum INTEGER NOT NULL DEFAULT 0,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_stream_sessions_username ON stream_sessions (username, started_at)');
    }

    private requireDb(): DatabaseSync {
        if (!this.db) throw new Error('Database not initialized');
        return this.db;
    }

    /**
     * Open a streaming session. Idempotent: one open session per streamer, so
     * duplicates (a restart, or two poll cycles racing) are ignored.
     */
    async startSession(username: string, startedAt: string | null, viewerCount = 0): Promise<boolean> {
        const db = this.requireDb();
        const clean = String(username || '').trim().toLowerCase();
        if (!clean) return false;
        const existing = db.prepare('SELECT id FROM stream_sessions WHERE username = ? AND is_live = 1').get(clean) as { id: number } | undefined;
        if (existing) return false;
        const viewers = Math.max(0, Number(viewerCount) || 0);
        const result = db.prepare(
            'INSERT INTO stream_sessions (username, started_at, is_live, peak_viewers, viewer_samples, viewer_sum) VALUES (?, ?, 1, ?, 1, ?)'
        ).run(clean, startedAt || new Date().toISOString(), viewers, viewers);
        if (process.env.DEBUG === 'true') {
            Logger.debug('StreamStats', `Session opened for ${clean}.`);
        }
        return Number(result.changes) > 0;
    }

    /** Fold one poll observation into the open session (peak + running sum). */
    async sampleLive(username: string, viewerCount = 0): Promise<boolean> {
        const db = this.requireDb();
        const clean = String(username || '').trim().toLowerCase();
        if (!clean) return false;
        const viewers = Math.max(0, Number(viewerCount) || 0);
        const result = db.prepare(
            `UPDATE stream_sessions
             SET peak_viewers = MAX(peak_viewers, ?),
                 viewer_sum = viewer_sum + ?,
                 viewer_samples = viewer_samples + 1
             WHERE username = ? AND is_live = 1`
        ).run(viewers, viewers, clean);
        return Number(result.changes) > 0;
    }

    /** Close the open session for a streamer, finalizing its duration. */
    async endSession(username: string, endedAt: string | null): Promise<boolean> {
        const db = this.requireDb();
        const clean = String(username || '').trim().toLowerCase();
        if (!clean) return false;
        const session = db.prepare('SELECT * FROM stream_sessions WHERE username = ? AND is_live = 1').get(clean) as StreamSessionRow | undefined;
        if (!session) return false;
        const end = endedAt || new Date().toISOString();
        const startMs = new Date(session.started_at).getTime();
        const endMs = new Date(end).getTime();
        const duration = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
            ? Math.floor((endMs - startMs) / 1000)
            : 0;
        const result = db.prepare(
            'UPDATE stream_sessions SET ended_at = ?, duration_seconds = ?, is_live = 0 WHERE id = ?'
        ).run(end, duration, session.id);
        if (process.env.DEBUG === 'true') {
            Logger.debug('StreamStats', `Session closed for ${clean} (${duration}s).`);
        }
        return Number(result.changes) > 0;
    }

    /** The open session for a streamer (if any). */
    async getLiveSession(username: string): Promise<StreamSessionRow | null> {
        const db = this.requireDb();
        const clean = String(username || '').trim().toLowerCase();
        if (!clean) return null;
        const row = db.prepare('SELECT * FROM stream_sessions WHERE username = ? AND is_live = 1').get(clean) as StreamSessionRow | undefined;
        return row || null;
    }

    /** Currently open sessions, newest first (admin "live now" chips). */
    async getLiveSessions(): Promise<StreamSessionRow[]> {
        const db = this.requireDb();
        return db.prepare('SELECT * FROM stream_sessions WHERE is_live = 1 ORDER BY started_at DESC').all() as unknown as StreamSessionRow[];
    }

    /**
     * Per-streamer aggregates over CLOSED sessions. `windowDays` 0 (default)
     * means full history; otherwise only sessions that started within the
     * window are included. Ordered by total stream time (most active first).
     */
    async getStats(windowDays = 0): Promise<StreamerStreamStats[]> {
        const db = this.requireDb();
        const where = Number(windowDays) > 0
            ? `WHERE is_live = 0 AND started_at >= datetime('now', '-${Math.floor(windowDays)} days')`
            : 'WHERE is_live = 0';
        const rows = db.prepare(
            `SELECT username,
                    COUNT(*) AS streams,
                    SUM(duration_seconds) AS total_seconds,
                    AVG(duration_seconds) AS avg_seconds,
                    AVG(peak_viewers) AS avg_peak,
                    CASE WHEN SUM(viewer_samples) > 0 THEN 1.0 * SUM(viewer_sum) / SUM(viewer_samples) ELSE 0 END AS avg_viewers
             FROM stream_sessions
             ${where}
             GROUP BY username
             ORDER BY total_seconds DESC`
        ).all() as any[];
        return (rows || []).map((r: any) => ({
            username: String(r.username),
            streams: Number(r.streams) || 0,
            totalSeconds: Number(r.total_seconds) || 0,
            avgSeconds: Math.round(Number(r.avg_seconds) || 0),
            avgPeakViewers: Math.round(Number(r.avg_peak) || 0),
            avgViewers: Math.round(Number(r.avg_viewers) || 0),
        }));
    }
}
