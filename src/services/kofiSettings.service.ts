import { KoFiSettingsRepository, KoFiSettingsRow } from '../repositories/kofiSettingsRepository';

/**
 * Panel-managed "how do I link my Ko-fi payment?" contact info (DB row).
 *
 * Unlike mail settings there is no `.env` side: the support email + Discord
 * invite are pure operator config managed on Warden → System → Payments
 * (Ko-fi) and shown to users on the signup / account / pricing pages. The
 * module getters below let any render path read the live values without
 * wiring the service everywhere.
 */

// ----- live runtime config (ingested by KoFiSettingsService) -----------------

interface LiveKoFiSettings {
    supportEmail: string | null;
    supportDiscordUrl: string | null;
}

const live: LiveKoFiSettings = { supportEmail: null, supportDiscordUrl: null };

export function ingestKoFiSettings(cfg: { supportEmail?: string | null; supportDiscordUrl?: string | null }): void {
    live.supportEmail = cfg.supportEmail || null;
    live.supportDiscordUrl = cfg.supportDiscordUrl || null;
}

export function getSupportEmail(): string {
    return (live.supportEmail || '').trim();
}

export function getSupportDiscordUrl(): string {
    return (live.supportDiscordUrl || '').trim();
}

/** True when at least one contact channel is set (only then is the box shown). */
export function koFiSupportConfigured(): boolean {
    return Boolean(getSupportEmail() || getSupportDiscordUrl());
}

/**
 * Cached wrapper over the DB row. Constructed once at boot and attached to the
 * main app (mainApp.kofiSettingsService); saves refresh the cache + live
 * config immediately (a panel save shows up on the public pages without a
 * restart).
 */
export class KoFiSettingsService {
    private cfg: KoFiSettingsRow | null = null;

    constructor(private repo: KoFiSettingsRepository) {}

    load(): void {
        this.cfg = this.repo.getSettings();
        this.pushLive();
    }

    private pushLive(): void {
        ingestKoFiSettings({
            supportEmail: this.cfg?.supportEmail || null,
            supportDiscordUrl: this.cfg?.supportDiscordUrl || null,
        });
    }

    isConfigured(): boolean {
        return Boolean((this.cfg?.supportEmail || '').trim() || (this.cfg?.supportDiscordUrl || '').trim());
    }

    supportEmail(): string {
        return (this.cfg?.supportEmail || '').trim();
    }

    supportDiscordUrl(): string {
        return (this.cfg?.supportDiscordUrl || '').trim();
    }

    save(input: { supportEmail: string; supportDiscordUrl: string }): KoFiSettingsRow {
        const row = this.repo.saveSettings(input);
        this.cfg = row;
        this.pushLive();
        return row;
    }

    /** Sanitised snapshot for the System page + API responses. */
    toPageModel() {
        return {
            supportEmail: this.supportEmail(),
            supportDiscordUrl: this.supportDiscordUrl(),
        };
    }
}
