import { MailSettingsRepository, MailSettingsRow } from '../repositories/mailSettingsRepository';

export const MAIL_DEFAULTS = {
    port: 587,
    dailyCap: 100,
    from: 'Washodo Friends <no-reply@washodo.tv>',
};

/**
 * Panel-managed SMTP configuration (DB row) with `.env` as legacy fallback.
 *
 * Split by design (same as Umami):
 *  - `SMTP_PASS` is a secret and stays in `.env`;
 *  - host/port/user/from/daily-cap are operator config managed on
 *    Warden → System in the `mail_settings` DB row.
 *
 * email.service builds its transporter lazily from the live config below, so
 * a panel save applies without a restart. Empty host = dev transport.
 */

// ----- live runtime config (ingested by MailSettingsService) -----------------

interface LiveMailConfig {
    host: string | null;
    port: number | null;
    user: string | null;
    from: string | null;
    dailyCap: number | null;
}

const live: LiveMailConfig = { host: null, port: null, user: null, from: null, dailyCap: null };

export function ingestMailConfig(cfg: LiveMailConfig): void {
    live.host = cfg.host || null;
    live.port = cfg.port || null;
    live.user = cfg.user || null;
    live.from = cfg.from || null;
    live.dailyCap = cfg.dailyCap || null;
}

// DB wins; env vars are the legacy bootstrap fallback.
export function getMailHost(): string {
    return (live.host || '').trim() || process.env.SMTP_HOST || '';
}
export function getMailPort(): number {
    return live.port || Number(process.env.SMTP_PORT) || MAIL_DEFAULTS.port;
}
export function getMailUser(): string {
    return (live.user || '') || process.env.SMTP_USER || '';
}
export function getMailFrom(): string {
    return (live.from || '') || process.env.EMAIL_FROM || MAIL_DEFAULTS.from;
}
export function getMailDailyCap(): number {
    const raw = live.dailyCap || Number(process.env.EMAIL_DAILY_CAP);
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : MAIL_DEFAULTS.dailyCap;
}
/** A host (DB or env) is set — anything non-empty switches out of dev transport. */
export function mailIsConfigured(): boolean {
    return Boolean(getMailHost());
}

/**
 * Cached wrapper over the DB row. Constructed once at boot and attached to the
 * main app (mainApp.mailSettingsService); every read is sync for the render
 * paths, and saves refresh the cache + live config immediately.
 */
export class MailSettingsService {
    private cfg: MailSettingsRow | null = null;

    constructor(private repo: MailSettingsRepository) {}

    load(): void {
        this.cfg = this.repo.getSettings();
        this.pushLive();
    }

    private pushLive(): void {
        ingestMailConfig({
            host: this.cfg?.smtpHost || null,
            port: this.cfg?.smtpPort != null ? this.cfg.smtpPort : null,
            user: this.cfg?.smtpUser || null,
            from: this.cfg?.emailFrom || null,
            dailyCap: this.cfg?.dailyCap != null ? this.cfg.dailyCap : null,
        });
    }

    isConfigured(): boolean {
        // The SENDER uses the effective host (DB wins, SMTP_HOST env is the
        // legacy fallback) — the panel indicator must agree with it, or the UI
        // lies ("NOT configured" while emails go out over .env SMTP).
        return Boolean(this.getHost());
    }

    getHost(): string {
        return (this.cfg?.smtpHost || '').trim() || process.env.SMTP_HOST || '';
    }
    getPort(): number {
        return this.cfg?.smtpPort || Number(process.env.SMTP_PORT) || MAIL_DEFAULTS.port;
    }
    getUser(): string {
        return (this.cfg?.smtpUser || '') || process.env.SMTP_USER || '';
    }
    getFrom(): string {
        return (this.cfg?.emailFrom || '') || process.env.EMAIL_FROM || MAIL_DEFAULTS.from;
    }
    getDailyCap(): number {
        return this.cfg?.dailyCap || getMailDailyCap();
    }

    save(input: { smtpHost: string; smtpPort: number; smtpUser: string; emailFrom: string; dailyCap: number }): MailSettingsRow {
        const row = this.repo.saveSettings(input);
        this.cfg = row;
        this.pushLive();
        return row;
    }

    /** Sanitised snapshot for the System page + API responses (no secrets). */
    toPageModel() {
        const dbHost = (this.cfg?.smtpHost || '').trim();
        const envHost = (process.env.SMTP_HOST || '').trim();
        return {
            smtpHost: dbHost || envHost,
            smtpPort: this.getPort(),
            smtpUser: this.getUser(),
            emailFrom: this.getFrom(),
            dailyCap: this.getDailyCap(),
            passwordConfigured: Boolean(process.env.SMTP_PASS),
            // Where the host actually comes from — so the panel can say
            // "host from .env (SMTP_HOST)" vs "host from panel (DB)".
            hostSource: dbHost ? 'panel' : (envHost ? 'env' : 'none'),
        };
    }
}
