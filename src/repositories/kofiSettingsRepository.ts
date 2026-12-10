import { DatabaseSync } from 'node:sqlite';
import { Logger } from '../services/logger.service';

export interface KoFiSettingsRow {
    id: number;
    /** Public inbox users are told to email (e.g. support@washodo.tv). */
    supportEmail: string;
    /** Public Discord invite users are told to ping (e.g. https://discord.gg/…). */
    supportDiscordUrl: string;
    updatedAt: string;
}

/**
 * Panel-managed Ko-fi support contact (single row, id = 1), editable from
 * Warden → System → Payments (Ko-fi). Shown to users on the signup, account
 * and pricing pages as the "payment made with a different email?" help box.
 *
 * Unlike mail settings there are no secrets here — an empty support email /
 * Discord URL simply hides that contact channel.
 */
export class KoFiSettingsRepository {
    private db: DatabaseSync | null = null;
    private dbPath = process.env.DATABASE_PATH || './data/streamers.db';

    async init(): Promise<void> {
        this.db = new DatabaseSync(this.dbPath);
        try {
            this.db.exec('PRAGMA journal_mode = WAL');
            this.db.exec('PRAGMA synchronous = NORMAL');
        } catch (err) {
            Logger.warn('KoFiSettingsRepository', `WAL journal mode unavailable; using default. | Context: ${(err as Error)?.message}`);
        }
        this.db.exec('PRAGMA busy_timeout = 5000');

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS ko_fi_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                support_email TEXT NOT NULL DEFAULT '',
                support_discord_url TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL
            )
        `);
    }

    private requireDb(): DatabaseSync {
        if (!this.db) throw new Error('KoFiSettingsRepository not initialized');
        return this.db;
    }

    private now(): string {
        return new Date().toISOString();
    }

    private row(r: any): KoFiSettingsRow {
        return {
            id: Number(r.id),
            supportEmail: String(r.support_email || ''),
            supportDiscordUrl: String(r.support_discord_url || ''),
            updatedAt: String(r.updated_at || ''),
        };
    }

    /** The current row, or null when the operator has not configured it yet. */
    getSettings(): KoFiSettingsRow | null {
        const r = this.requireDb().prepare('SELECT * FROM ko_fi_settings WHERE id = 1').get() as any;
        return r ? this.row(r) : null;
    }

    /** Insert (or replace) the single settings row. */
    saveSettings(input: { supportEmail: string; supportDiscordUrl: string }): KoFiSettingsRow {
        this.requireDb().prepare(`
            INSERT INTO ko_fi_settings (id, support_email, support_discord_url, updated_at)
            VALUES (1, ?, ?, ?)
            ON CONFLICT (id) DO UPDATE SET
                support_email = excluded.support_email,
                support_discord_url = excluded.support_discord_url,
                updated_at = excluded.updated_at
        `).run(
            String(input.supportEmail || '').trim(),
            String(input.supportDiscordUrl || '').trim(),
            this.now(),
        );
        const row = this.getSettings();
        if (!row) throw new Error('Failed to persist Ko-fi settings');
        return row;
    }
}
