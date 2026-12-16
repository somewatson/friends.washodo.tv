import axios from 'axios';
import { Logger } from './logger.service';
import {
    EmailPixelKind,
    UmamiPixelRef,
    UmamiSettingsRepository,
    UmamiSettingsRow,
} from '../repositories/umamiSettingsRepository';

/**
 * Umami analytics configuration + server-side event tracking.
 *
 * Configuration split (see Warden → Umami):
 *  - the API key is a secret and lives in `.env` (`UMAMI_API_KEY`);
 *  - everything else (base URL, website id, enabled, per-kind email pixels)
 *    lives in the `umami_settings` DB row, managed from the panel.
 *
 * The three exported consts below are LEGACY bootstrap fallbacks — they keep a
 * deployment that has never configured the DB row working exactly as before.
 * Once a row exists, the runtime config wins.
 */
export const UMAMI_WEBSITE_ID =
    process.env.UMAMI_WEBSITE_ID || 'cf5643bb-9645-4789-b5fd-a03e9944cf75';

export const UMAMI_ENDPOINT =
    process.env.UMAMI_ENDPOINT || 'https://beancounter.somewatson.com/api/send';

export const UMAMI_SCRIPT_URL =
    process.env.UMAMI_SCRIPT_URL || 'https://beancounter.somewatson.com/script.js';

/** Secret: management credential for the Umami admin API (pixels/websites). */
export const UMAMI_API_KEY = process.env.UMAMI_API_KEY || '';

export interface UmamiEventOptions {
    /** Page path the event is attributed to in the dashboard. */
    url?: string;
    /** Page title the event is attributed to in the dashboard. */
    title?: string;
}

// ----- runtime (DB-backed) config, ingested by UmamiSettingsService ----------

interface LiveUmamiConfig {
    baseUrl: string | null;
    websiteId: string | null;
    enabled: boolean;
    emailPixels: Partial<Record<EmailPixelKind, UmamiPixelRef>>;
}

/** The live runtime config. Falls back to env-derived values via getters. */
const live: LiveUmamiConfig = { baseUrl: null, websiteId: null, enabled: false, emailPixels: {} };

/** Called by UmamiSettingsService whenever the DB row loads/changes. */
export function ingestUmamiConfig(cfg: LiveUmamiConfig): void {
    live.baseUrl = cfg.baseUrl || null;
    live.websiteId = cfg.websiteId || null;
    live.enabled = Boolean(cfg.enabled);
    live.emailPixels = cfg.emailPixels || {};
}

/**
 * The 1×1 tracking-pixel tag to append to an email of the given kind.
 * Empty string when analytics is disabled, the kind has no pixel mapped, or no
 * base URL is configured — the email is sent exactly as-is in those cases
 * (an unloadable <img> must never degrade delivery).
 */
export function emailPixelHtmlFor(kind: EmailPixelKind | null | undefined): string {
    if (!kind) return '';
    if (!live.enabled || !live.baseUrl) return '';
    const pixel = live.emailPixels[kind];
    if (!pixel?.slug) return '';
    const src = `${String(live.baseUrl).replace(/\/+$/, '')}/pixels/${encodeURIComponent(pixel.slug)}`;
    return `<img src="${src}" width="1" height="1" alt="" style="display:block; border:0;" />`;
}

/**
 * DB-backed, panel-managed Umami configuration. Constructed once at boot and
 * attached to the main app (mainApp.umamiSettingsService). Every read goes
 * through a cached copy refreshed on load/save, so the synchronous render
 * paths in server.ts/warden never have to await the DB.
 */
export class UmamiSettingsService {
    private cfg: UmamiSettingsRow | null = null;

    constructor(private repo: UmamiSettingsRepository) {}

    /** Load the row + push it onto the runtime config (used at boot and after saves). */
    load(): void {
        this.cfg = this.repo.getSettings();
        this.pushLive();
    }

    private pushLive(): void {
        ingestUmamiConfig({
            baseUrl: this.cfg?.baseUrl || null,
            websiteId: this.cfg?.websiteId || null,
            enabled: this.cfg ? this.cfg.enabled : false,
            emailPixels: this.cfg?.emailPixels || {},
        });
    }

    /** Whether a DB row exists with a base URL (the panel's "configured" state). */
    isConfigured(): boolean {
        return Boolean(this.cfg && this.cfg.baseUrl.trim());
    }

    getBaseUrl(): string {
        return (this.cfg?.baseUrl || '').replace(/\/+$/, '');
    }

    /** DB website id, else the legacy env fallback. */
    getWebsiteId(): string {
        return (this.cfg?.websiteId || '').trim() || UMAMI_WEBSITE_ID;
    }

    getScriptUrl(): string {
        const base = this.getBaseUrl();
        return base ? `${base}/script.js` : UMAMI_SCRIPT_URL;
    }

    getEndpoint(): string {
        const base = this.getBaseUrl();
        return base ? `${base}/api/send` : UMAMI_ENDPOINT;
    }

    isEnabled(): boolean {
        return this.cfg ? this.cfg.enabled : false;
    }

    getEmailPixel(kind: EmailPixelKind): UmamiPixelRef | null {
        return this.cfg?.emailPixels?.[kind] || null;
    }

    getEmailPixels(): Partial<Record<EmailPixelKind, UmamiPixelRef>> {
        return { ...(this.cfg?.emailPixels || {}) };
    }

    /** Locals for every view that renders the browser tracker (umamiLocals). */
    toLocals(): { umamiWebsiteId: string; umamiScriptUrl: string } {
        return { umamiWebsiteId: this.getWebsiteId(), umamiScriptUrl: this.getScriptUrl() };
    }

    /** Sanitised snapshot for the /warden/umami page + API responses. */
    toPageModel() {
        return {
            baseUrl: this.getBaseUrl(),
            websiteId: this.getWebsiteId(),
            enabled: this.isEnabled(),
            apiKeyConfigured: Boolean(process.env.UMAMI_API_KEY),
            emailPixels: this.getEmailPixels(),
        };
    }

    save(input: { baseUrl: string; websiteId: string; enabled: boolean }): UmamiSettingsRow {
        const row = this.repo.saveSettings(input);
        this.cfg = row;
        this.pushLive();
        return row;
    }

    setEmailPixel(kind: EmailPixelKind, pixel: UmamiPixelRef | null): UmamiSettingsRow {
        const row = this.repo.setEmailPixel(kind, pixel);
        this.cfg = row;
        this.pushLive();
        return row;
    }

    clearPixelByUmamiId(pixelId: string): UmamiSettingsRow {
        const row = this.repo.clearPixelByUmamiId(pixelId);
        this.cfg = row;
        this.pushLive();
        return row;
    }
}

// ----- Umami admin API client (programmatic pixels/websites management) -------

export class UmamiApiError extends Error {}

export interface UmamiPixel {
    id: string;
    name: string;
    slug: string;
    teamId?: string | null;
    createdAt?: string;
}

export interface UmamiWebsite {
    id: string;
    name: string;
    domain?: string;
    shareId?: string;
    createdAt?: string;
}

/** List responses may be a bare array (v2) or { data, count, page, pageSize } (v3). */
function unwrapList(raw: any): any[] {
    if (Array.isArray(raw)) return raw;
    if (raw && Array.isArray(raw.data)) return raw.data;
    return [];
}

/**
 * Thin client over the self-hosted Umami REST API — authenticated with a
 * long-lived API key (`UMAMI_API_KEY`). Never used in critical paths: admin
 * panel calls surface its errors, and it is never awaited by the email path.
 */
export class UmamiAdminClient {
    /** @param resolveBaseUrl returns the configured instance base URL (may change). */
    constructor(private resolveBaseUrl: () => string) {}

    private base(): string {
        const base = this.resolveBaseUrl().replace(/\/+$/, '');
        if (!base) throw new UmamiApiError('Umami base URL is not configured — set it in Warden → Umami.');
        return base;
    }

    private headers(): Record<string, string> {
        const apiKey = process.env.UMAMI_API_KEY || '';
        if (!apiKey) {
            throw new UmamiApiError('UMAMI_API_KEY is not set — add it to .env (secret) and restart.');
        }
        return {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `Bearer ${apiKey}`,
        };
    }

    private async request<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> {
        // Config errors (missing base URL / API key) throw *before* any network
        // call and propagate as-is so callers can distinguish them.
        const url = this.base() + path;
        const headers = this.headers();
        let res;
        try {
            res = await axios({
                method,
                url,
                headers,
                data: body !== undefined ? JSON.stringify(body) : undefined,
                timeout: 10000,
            });
        } catch (err: any) {
            // Umami error bodies can be { error: { code, message, status } } —
            // stringify objects so we never log "[object Object]".
            const raw = err?.response?.data;
            const errField = raw?.error;
            const detail = (errField && typeof errField === 'object')
                ? (String((errField as any).message || '') || JSON.stringify(errField))
                : (typeof errField === 'string' && errField)
                    ? errField
                    : (typeof raw?.message === 'string' && raw.message)
                        ? raw.message
                        : err?.response?.statusText || err?.message || 'Umami request failed';
            throw new UmamiApiError(`Umami ${method} ${path} failed | Context: ${detail}`);
        }
        return res.data as T;
    }

    /** Connectivity probe: lists websites. Throws UmamiApiError on failure. */
    async testConnection(): Promise<{ ok: true; websites: UmamiWebsite[]; count: number }> {
        const websites = await this.listWebsites();
        return { ok: true, websites, count: websites.length };
    }

    async listWebsites(): Promise<UmamiWebsite[]> {
        const raw = await this.request<any>('GET', '/api/websites');
        return unwrapList(raw) as UmamiWebsite[];
    }

    async listPixels(): Promise<UmamiPixel[]> {
        const raw = await this.request<any>('GET', '/api/pixels');
        return unwrapList(raw) as UmamiPixel[];
    }

    /** Slug-safe: lowercase alnum + dashes, trimmed, capped. */
    private static slugify(value: string): string {
        return String(value || '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 60);
    }

    async createPixel(input: { name: string; slug?: string }): Promise<UmamiPixel> {
        const name = String(input.name || '').trim();
        if (!name) throw new UmamiApiError('Pixel name is required.');

        // Umami requires a unique, >= 8 char slug. Auto-generate one from the
        // name when the operator left it blank ("wf-verification" style).
        let slug = UmamiAdminClient.slugify(input.slug || '');
        if (!slug) {
            slug = UmamiAdminClient.slugify(`wf-${name}`);
        }
        if (!slug) {
            throw new UmamiApiError('Could not derive a slug from that name — type one manually.');
        }
        if (slug.length < 8) {
            if (String(input.slug || '').trim()) {
                throw new UmamiApiError('Slug must be at least 8 characters (after removing special characters).');
            }
            slug = slug.padEnd(8, 'x');
        }

        const body: Record<string, string> = { name, slug };
        return this.request<UmamiPixel>('POST', '/api/pixels', body);
    }

    async updatePixel(id: string, input: { name?: string; slug?: string }): Promise<UmamiPixel> {
        return this.request<UmamiPixel>('POST', `/api/pixels/${encodeURIComponent(id)}`, input);
    }

    async deletePixel(id: string): Promise<{ ok: boolean }> {
        return this.request<{ ok: boolean }>('DELETE', `/api/pixels/${encodeURIComponent(id)}`);
    }

    /** Visitor/open charts for a pixel over a period (defaults to the last 30 days). */
    async getPixelStats(id: string, period = '30d'): Promise<any> {
        return this.request<any>('GET', `/api/pixels/${encodeURIComponent(id)}/stats?period=${encodeURIComponent(period)}`);
    }

    /** Top page URLs by pageviews for a website (metrics endpoint). One call
     *  returns the site's whole ranking; the caller filters to the paths it
     *  cares about (e.g. `/moment/<id>`). The wide startDate just needs to
     *  cover Umami's own retention — that is the real bound on the numbers. */
    async getTopPageviewUrls(websiteId: string, limit = 200): Promise<Array<{ url: string; pageviews: number }>> {
        const end = new Date().toISOString().slice(0, 10);
        const start = '2020-01-01';
        const raw = await this.request<any>(
            'GET',
            `/api/websites/${encodeURIComponent(websiteId)}/metrics?type=url&startDate=${start}&endDate=${end}&limit=${Math.max(1, Math.min(500, Number(limit) || 200))}`,
        );
        const rows = Array.isArray(raw) ? raw : Array.isArray((raw as any)?.data) ? (raw as any).data : [];
        return rows
            .filter((r: any) => r && typeof r.x === 'string' && Number.isFinite(Number(r.y)))
            .map((r: any) => ({ url: String(r.x).slice(0, 500), pageviews: Math.max(0, Number(r.y)) }));
    }
}

// ----- shared, cached read of public moment pageviews -------------------------------

let momentPageviewsCache: { at: number; map: Map<string, number> | null } = { at: 0, map: null };
const MOMENT_VIEWS_CACHE_TTL = 5 * 60 * 1000;

/** Cached /moment/<id> → pageviews map, shared by the warden + public sides so
 *  one Umami call feeds both. Returns null when unconfigured (no API key or
 *  website) or unreachable — callers treat that as "no view data", never an
 *  error, and never block on it. */
export async function getMomentPageviews(client: UmamiAdminClient | null | undefined, websiteId: string | null | undefined): Promise<Map<string, number> | null> {
    const now = Date.now();
    if (momentPageviewsCache.map && now - momentPageviewsCache.at < MOMENT_VIEWS_CACHE_TTL) return momentPageviewsCache.map;
    if (!client?.getTopPageviewUrls || !websiteId) return null;
    try {
        const rows = await client.getTopPageviewUrls(String(websiteId));
        const map = new Map<string, number>();
        for (const r of rows || []) {
            const url = String(r?.url || '');
            if (!url.startsWith('/moment/')) continue;
            const id = url.slice('/moment/'.length).split(/[?#]/)[0];
            if (id) map.set(id, Number(r?.pageviews) || 0);
        }
        momentPageviewsCache.at = now;
        momentPageviewsCache.map = map;
        return map;
    } catch {
        momentPageviewsCache.at = now;
        momentPageviewsCache.map = null;
        return null;
    }
}

// ----- server-side event tracking (unchanged call sites) ----------------------

export class UmamiAnalytics {
    /**
     * Fire-and-forget server-side event tracking. Never awaited by callers;
     * failures are swallowed here so a slow/unreachable Umami host can never
     * affect the request path. Uses the DB-configured endpoint when set,
     * otherwise the legacy env fallback.
     */
    static async trackEvent(eventName: string, eventData: Record<string, any> = {}, opts: UmamiEventOptions = {}) {
        const endpoint = live.baseUrl ? `${live.baseUrl.replace(/\/+$/, '')}/api/send` : UMAMI_ENDPOINT;
        const website = (live.websiteId || '').trim() || UMAMI_WEBSITE_ID;
        try {
            await axios.post(endpoint, {
                payload: {
                    hostname: 'friends.washodo.tv',
                    language: 'en-US',
                    referrer: '',
                    screen: '1920x1080',
                    title: opts.title ?? 'Washodo Ward',
                    url: opts.url ?? '/bot-activity',
                    website,
                    name: eventName,
                    data: eventData,
                },
                type: 'event',
            }, {
                // Bounded lifetime so tracking can never hang the caller.
                timeout: 10000,
                headers: {
                    'User-Agent': 'WashodoWard-Backend/1.0',
                },
            });
        } catch (error) {
            Logger.error('Umami', `Failed to track event "${eventName}":`, error);
        }
    }
}

export type { EmailPixelKind } from '../repositories/umamiSettingsRepository';
