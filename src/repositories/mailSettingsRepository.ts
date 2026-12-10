import { DatabaseSync } from 'node:sqlite';
import { Logger } from '../services/logger.service';

export interface MailSettingsRow {
    id: number;
    smtpHost: string;
    smtpPort: number;
    smtpUser: string;
    emailFrom: string;
    dailyCap: number;
    updatedAt: string;
}

/**
 * Panel-managed SMTP settings (single row, id = 1), mirroring the Umami split:
 *  - the password is a SECRET and stays in `.env` (`SMTP_PASS`);
 *  - everything else (host, port, user, from, daily cap) is dynamic operator
 *    config and lives here, editable from Warden → System without a restart.
 *
 * Empty smtp_host means "dev transport" (emails logged, never sent).
 */
export class MailSettingsRepository {
    private db: DatabaseSync | null = null;
    private dbPath = process.env.DATABASE_PATH || './data/streamers.db';

    async init(): Promise<void> {
        this.db = new DatabaseSync(this.dbPath);
        try {
            this.db.exec('PRAGMA journal_mode = WAL');
            this.db.exec('PRAGMA synchronous = NORMAL');
        } catch (err) {
            Logger.warn('MailSettingsRepository', `WAL journal mode unavailable; using default. | Context: ${(err as Error)?.message}`);
        }
        this.db.exec('PRAGMA busy_timeout = 5000');

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS mail_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                smtp_host TEXT NOT NULL DEFAULT '',
                smtp_port INTEGER NOT NULL DEFAULT 587,
                smtp_user TEXT NOT NULL DEFAULT '',
                email_from TEXT NOT NULL DEFAULT '',
                daily_cap INTEGER NOT NULL DEFAULT 100,
                updated_at TEXT NOT NULL
            )
        `);
    }

    private requireDb(): DatabaseSync {
        if (!this.db) throw new Error('MailSettingsRepository not initialized');
        return this.db;
    }

    private now(): string {
        return new Date().toISOString();
    }

    private row(r: any): MailSettingsRow {
        return {
            id: Number(r.id),
            smtpHost: String(r.smtp_host || ''),
            smtpPort: Number(r.smtp_port) || 587,
            smtpUser: String(r.smtp_user || ''),
            emailFrom: String(r.email_from || ''),
            dailyCap: Math.max(1, Number(r.daily_cap) || 100),
            updatedAt: String(r.updated_at || ''),
        };
    }

    /** The current row, or null when the operator has not configured mail yet. */
    getSettings(): MailSettingsRow | null {
        const r = this.requireDb().prepare('SELECT * FROM mail_settings WHERE id = 1').get() as any;
        return r ? this.row(r) : null;
    }

    /** Insert (or replace) the single settings row. */
    saveSettings(input: { smtpHost: string; smtpPort: number; smtpUser: string; emailFrom: string; dailyCap: number }): MailSettingsRow {
        this.requireDb().prepare(`
            INSERT INTO mail_settings (id, smtp_host, smtp_port, smtp_user, email_from, daily_cap, updated_at)
            VALUES (1, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (id) DO UPDATE SET
                smtp_host = excluded.smtp_host,
                smtp_port = excluded.smtp_port,
                smtp_user = excluded.smtp_user,
                email_from = excluded.email_from,
                daily_cap = excluded.daily_cap,
                updated_at = excluded.updated_at
        `).run(
            String(input.smtpHost || '').trim(),
            Number(input.smtpPort) || 587,
            String(input.smtpUser || '').trim(),
            String(input.emailFrom || '').trim(),
            Math.max(1, Math.floor(Number(input.dailyCap) || 100)),
            this.now(),
        );
        const row = this.getSettings();
        if (!row) throw new Error('Failed to persist mail settings');
        return row;
    }
}
