import { DatabaseSync } from 'node:sqlite';
import { Logger } from '../services/logger.service';

/**
 * The email kinds that can each carry their own Umami tracking pixel.
 * `rollup` and `youtube_upload` are reserved for the batching/gate work that
 * follows — having the map keys present now means the panel UI is already
 * complete when those emails land.
 */
export const EMAIL_PIXEL_KINDS = [
    'verification',
    'password_reset',
    'invite',
    'live_alert',
    'youtube_upload',
    'digest',
    'rollup',
] as const;

export type EmailPixelKind = (typeof EMAIL_PIXEL_KINDS)[number];

/** The minimal Umami pixel metadata we persist per email kind. */
export interface UmamiPixelRef {
    /** Umami pixel id (stats + admin API). */
    id: string;
    /** Umami pixel slug — builds the embed URL: {baseUrl}/pixels/{slug}. */
    slug: string;
    /** Display name shown in the panel. */
    name: string;
}

export interface UmamiSettingsRow {
    id: number;
    baseUrl: string;
    websiteId: string;
    enabled: boolean;
    emailPixels: Partial<Record<EmailPixelKind, UmamiPixelRef>>;
    updatedAt: string;
}

function parsePixels(raw: string | null | undefined): Partial<Record<EmailPixelKind, UmamiPixelRef>> {
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed as Partial<Record<EmailPixelKind, UmamiPixelRef>>;
    } catch { /* corrupt JSON → empty map */ }
    return {};
}

/**
 * Umami configuration persisted in SQLite (single row, id = 1).
 *
 * Split with `.env` by design:
 *  - the API key is a secret and stays in `.env` (`UMAMI_API_KEY`);
 *  - everything else (base URL, website id, enabled, per-kind pixels) is
 *    dynamic operator config and lives here, managed from Warden → Umami.
 */
export class UmamiSettingsRepository {
    private db: DatabaseSync | null = null;
    private dbPath = process.env.DATABASE_PATH || './data/streamers.db';

    async init(): Promise<void> {
        this.db = new DatabaseSync(this.dbPath);
        try {
            this.db.exec('PRAGMA journal_mode = WAL');
            this.db.exec('PRAGMA synchronous = NORMAL');
        } catch (err) {
            Logger.warn('UmamiSettingsRepository', `WAL journal mode unavailable; using default. | Context: ${(err as Error)?.message}`);
        }
        this.db.exec('PRAGMA busy_timeout = 5000');

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS umami_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                base_url TEXT NOT NULL DEFAULT '',
                website_id TEXT NOT NULL DEFAULT '',
                enabled INTEGER NOT NULL DEFAULT 0,
                email_pixels_json TEXT NOT NULL DEFAULT '{}',
                updated_at TEXT NOT NULL
            )
        `);
    }

    private requireDb(): DatabaseSync {
        if (!this.db) throw new Error('UmamiSettingsRepository not initialized');
        return this.db;
    }

    private now(): string {
        return new Date().toISOString();
    }

    private row(r: any): UmamiSettingsRow {
        return {
            id: Number(r.id),
            baseUrl: String(r.base_url || ''),
            websiteId: String(r.website_id || ''),
            enabled: Number(r.enabled) === 1,
            emailPixels: parsePixels(r.email_pixels_json),
            updatedAt: String(r.updated_at || ''),
        };
    }

    /** The current row, or null when the operator has not configured Umami yet. */
    getSettings(): UmamiSettingsRow | null {
        const r = this.requireDb().prepare('SELECT * FROM umami_settings WHERE id = 1').get() as any;
        return r ? this.row(r) : null;
    }

    /** Insert (or replace) the single settings row, preserving the pixel map. */
    saveSettings(input: { baseUrl: string; websiteId: string; enabled: boolean }): UmamiSettingsRow {
        const current = this.getSettings();
        const pixels = current?.emailPixels || {};
        this.requireDb().prepare(`
            INSERT INTO umami_settings (id, base_url, website_id, enabled, email_pixels_json, updated_at)
            VALUES (1, ?, ?, ?, ?, ?)
            ON CONFLICT (id) DO UPDATE SET
                base_url = excluded.base_url,
                website_id = excluded.website_id,
                enabled = excluded.enabled,
                updated_at = excluded.updated_at
        `).run(
            String(input.baseUrl || '').trim(),
            String(input.websiteId || '').trim(),
            input.enabled ? 1 : 0,
            JSON.stringify(pixels),
            this.now(),
        );
        const row = this.getSettings();
        if (!row) throw new Error('Failed to persist Umami settings');
        return row;
    }

    /** Assign (or clear, with null) the pixel used by one email kind. */
    setEmailPixel(kind: EmailPixelKind, pixel: UmamiPixelRef | null): UmamiSettingsRow {
        const current = this.getSettings();
        const pixels: Partial<Record<EmailPixelKind, UmamiPixelRef>> = { ...(current?.emailPixels || {}) };
        if (pixel) {
            pixels[kind] = { id: pixel.id, slug: String(pixel.slug || ''), name: String(pixel.name || pixel.slug || 'pixel') };
        } else {
            delete pixels[kind];
        }
        this.requireDb().prepare('UPDATE umami_settings SET email_pixels_json = ?, updated_at = ? WHERE id = 1')
            .run(JSON.stringify(pixels), this.now());
        const row = this.getSettings();
        if (!row) throw new Error('Failed to persist Umami settings');
        return row;
    }

    /** Remove every kind mapping that points at a deleted Umami pixel. */
    clearPixelByUmamiId(pixelId: string): UmamiSettingsRow {
        const current = this.getSettings();
        const pixels: Partial<Record<EmailPixelKind, UmamiPixelRef>> = { ...(current?.emailPixels || {}) };
        for (const kind of Object.keys(pixels) as EmailPixelKind[]) {
            if (pixels[kind]?.id === pixelId) delete pixels[kind];
        }
        this.requireDb().prepare('UPDATE umami_settings SET email_pixels_json = ?, updated_at = ? WHERE id = 1')
            .run(JSON.stringify(pixels), this.now());
        const row = this.getSettings();
        if (!row) throw new Error('Failed to persist Umami settings');
        return row;
    }
}
