import { DatabaseSync } from 'node:sqlite';
import { Logger } from '../services/logger.service';

export type EmailSendStatus = 'sent' | 'failed' | 'dev';

export interface EmailSendLogRow {
    id: number;
    utc_day: string;
    kind: string;
    recipient: string;
    status: EmailSendStatus;
    sent_at: string;
}

export const utcDayLabel = (d: Date = new Date()): string => d.toISOString().slice(0, 10);

/**
 * Per-send log for outbound email — the data behind the Warden "Email budget"
 * card (Resend free-tier monitoring). Every sendEmail() call writes a row; the
 * card shows today's sent/failed/dev counts vs. the daily cap plus a per-kind
 * breakdown. Writes are best-effort and must never affect delivery.
 */
export class EmailLogRepository {
    private db: DatabaseSync | null = null;
    private dbPath = process.env.DATABASE_PATH || './data/streamers.db';

    async init(): Promise<void> {
        this.db = new DatabaseSync(this.dbPath);
        try {
            this.db.exec('PRAGMA journal_mode = WAL');
            this.db.exec('PRAGMA synchronous = NORMAL');
        } catch (err) {
            Logger.warn('EmailLogRepository', `WAL journal mode unavailable; using default. | Context: ${(err as Error)?.message}`);
        }
        this.db.exec('PRAGMA busy_timeout = 5000');

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS email_send_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                utc_day TEXT NOT NULL,
                kind TEXT NOT NULL DEFAULT 'other',
                recipient TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL,
                sent_at TEXT NOT NULL
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_email_send_log_day ON email_send_log (utc_day, status)');
    }

    private requireDb(): DatabaseSync {
        if (!this.db) throw new Error('EmailLogRepository not initialized');
        return this.db;
    }

    private now(): string {
        return new Date().toISOString();
    }

    logSend(input: { utcDay: string; kind: string; recipient: string; status: EmailSendStatus }): void {
        this.requireDb().prepare(`
            INSERT INTO email_send_log (utc_day, kind, recipient, status, sent_at)
            VALUES (?, ?, ?, ?, ?)
        `).run(
            String(input.utcDay),
            String(input.kind || 'other').slice(0, 40),
            String(input.recipient || '').slice(0, 200),
            input.status,
            this.now(),
        );
    }

    /** Totals for one UTC day, by status. */
    summaryForDay(utcDay: string): { sent: number; failed: number; dev: number } {
        const rows = this.requireDb().prepare(`
            SELECT status, COUNT(*) AS n FROM email_send_log WHERE utc_day = ? GROUP BY status
        `).all(utcDay) as any[];
        const out = { sent: 0, failed: 0, dev: 0 };
        for (const r of rows || []) {
            const s = String(r.status);
            if (s === 'failed') out.failed = Number(r.n) || 0;
            else if (s === 'dev') out.dev = Number(r.n) || 0;
            else out.sent = Number(r.n) || 0;
        }
        return out;
    }

    /** Per-kind totals for one UTC day { kind, sent, failed } (dev excluded). */
    byKindForDay(utcDay: string): Array<{ kind: string; sent: number; failed: number }> {
        const rows = this.requireDb().prepare(`
            SELECT kind, status, COUNT(*) AS n FROM email_send_log
            WHERE utc_day = ? AND status IN ('sent', 'failed')
            GROUP BY kind, status
        `).all(utcDay) as any[];
        const map = new Map<string, { kind: string; sent: number; failed: number }>();
        for (const r of rows || []) {
            const kind = String(r.kind || 'other');
            const entry = map.get(kind) || { kind, sent: 0, failed: 0 };
            if (String(r.status) === 'failed') entry.failed = Number(r.n) || 0;
            else entry.sent = Number(r.n) || 0;
            map.set(kind, entry);
        }
        return [...map.values()].sort((a, b) => String(a.kind).localeCompare(String(b.kind)));
    }

    /** Newest sends first (feed for the Warden card / debugging). */
    recentSends(limit = 8): EmailSendLogRow[] {
        const rows = this.requireDb().prepare('SELECT * FROM email_send_log ORDER BY id DESC LIMIT ?')
            .all(Math.min(50, Math.max(1, limit))) as any[];
        return (rows || []).map((r) => ({
            id: Number(r.id),
            utc_day: String(r.utc_day),
            kind: String(r.kind),
            recipient: String(r.recipient),
            status: String(r.status) as EmailSendStatus,
            sent_at: String(r.sent_at),
        }));
    }
}
