import axios from 'axios';
import fs from 'fs';
import { Logger } from './logger.service';

/**
 * Copyparty client — the team's file server (https://copypasta.puddotv.com) is the
 * durable home for saved clip MP4s so the app's local disk stays a small working dir.
 *
 * Layout: the share is the per-environment container, and the clip library lives in
 * a hard-coded `Clips` leaf under it —
 *   <serverUrl>/Washodobot/Dev/Clips/<clipId>.mp4         (development)
 *   <serverUrl>/Washodobot/Staging/Clips/<clipId>.mp4
 *   <serverUrl>/Washodobot/Production/Clips/<clipId>.mp4
 * with per-environment Copyparty accounts confined to those folders. Copyparty's
 * default auth is PASSWORD-ONLY (no `--usernames`): each account's password logs you
 * in as that account, so the app sends a bare `PW: <password>` and is still scoped to
 * the right env folder. `COPYPARTY_USERNAME` is the opt-in only for `--usernames`
 * instances (auth then becomes `PW: <user>:<password>`).
 *
 * Config split (repo convention): non-secret values (server URL, share base path,
 * public base, verified state) live in the DB (`bot_settings.copyparty_config`, JSON
 * blob); the PASSWORD lives in `.env` (`COPYPARTY_PASSWORD`). Nobody types a username
 * into the admin UI.
 */

export type EnvFolder = 'Dev' | 'Staging' | 'Production';

/** Hard-coded final folder for the clip library, nested under /<share>/<Env>/. */
export const CLIPS_FOLDER = 'Clips';

export interface CopypartyConfig {
    serverUrl: string;
    /** Share base as configured, e.g. "Washodobot/Clips" (multi-segment OK). */
    share: string;
    publicBase: string;
    /** Auth mode toggle: 'password' (bare PW, the default/forced) vs 'username'. */
    authMode: CopypartyAuthMode;
    verifiedAt: string | null;
    // Derived at load time (never persisted):
    /** Bot identity: empty = password-only auth (`PW: <password>`); set (via
     *  `COPYPARTY_USERNAME`) only for `--usernames` instances → `PW: user:pass`. */
    user: string;
    userSource: 'env' | 'password-only';
    envFolder: EnvFolder;
    /** Combined display/share path, e.g. "Washodobot/Clips/Dev". */
    effectiveShare: string;
}

/** Stable per-environment identifiers shared by the env folder + bot username. */
export function envSlug(): 'dev' | 'staging' | 'prod' {
    const raw = String(process.env.APP_ENV || process.env.NODE_ENV || 'development').toLowerCase();
    if (raw.startsWith('prod')) return 'prod';
    if (raw.startsWith('stag')) return 'staging';
    return 'dev';
}

function envFolderFor(slug: 'dev' | 'staging' | 'prod'): EnvFolder {
    return slug === 'prod' ? 'Production' : slug === 'staging' ? 'Staging' : 'Dev';
}

function clean(url: string): string {
    return String(url || '').trim().replace(/\/+$/, '');
}

/** Copyparty auth mode — 'password' = bare `PW: <password>` (the default and what
 *  the toggle guarantees); 'username' = `PW: <user>:<password>` for `--usernames`
 *  instances. */
export type CopypartyAuthMode = 'password' | 'username';

/** The DB-stored (non-secret, non-derived) half of the config. */
type StoredConfig = { serverUrl: string, share: string, publicBase: string, authMode: CopypartyAuthMode, verifiedAt: string | null };

/** Stable, typed default for the auth toggle. */
const AUTH_MODES: CopypartyAuthMode[] = ['password', 'username'];

/** Best-effort snippet of Copyparty's error body (so 4xx responses say why). */
function bodySnippet(err: any, max = 140): string {
    let data = err?.response?.data;
    if (data == null) return '';
    let txt = typeof data === 'string' ? data : String(data.content || data.message || data.error || '');
    if (/<[a-z]/i.test(txt)) txt = txt.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    txt = String(txt).trim();
    return txt ? txt.slice(0, max) : '';
}

/** Human message for an upload/verify failure that separates "the server is
 *  down / unreachable" from "the server answered with an HTTP status", so the
 *  Warden UX says what's actually wrong (a bare 502 or ECONNREFUSED doesn't).
 *  Exported for tests. */
export function describeHttpError(err: any, serverUrl = ''): string {
    const status = err?.response?.status;
    if (Number.isFinite(Number(status))) {
        return `server answered HTTP ${status}`;
    }
    const at = serverUrl ? ` at ${String(serverUrl).replace(/\/+$/, '')}` : '';
    const code = String(err?.code || '');
    if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || code === 'ECONNABORTED') {
        return `server is down or not responding (timed out)${at} — is Copyparty running?`;
    }
    if (['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'EAI_AGAIN'].includes(code)) {
        return `server is unreachable (${code})${at} — is Copyparty running and reachable from this app?`;
    }
    const msg = String(err?.message || err || '');
    if (/timeout/i.test(msg)) return `server is down or not responding (timed out)${at} — is Copyparty running?`;
    return msg.slice(0, 160);
}

export class CopypartyClient {
    constructor(private stateRepo: any) {}

    private async loadStored(): Promise<{ ok: boolean, stored?: StoredConfig, error?: string }> {
        const raw = String((await this.stateRepo?.getBotSetting?.('copyparty_config').catch(() => null))?.value || '').trim();
        let data: Record<string, unknown> = {};
        if (raw) {
            try { data = JSON.parse(raw) || {}; } catch {
                return { ok: false, error: 'stored copyparty_config is corrupt — re-save it' };
            }
        }
        const serverUrl = clean(String(data.serverUrl || ''));
        const share = clean(String(data.share || '')).replace(/^\/+/, '');
        const password = String(process.env.COPYPARTY_PASSWORD || '').trim();
        if (!serverUrl || !share || !password) {
            return { ok: false, error: 'not configured (server URL + share + COPYPARTY_PASSWORD required)' };
        }
        const authMode: CopypartyAuthMode = AUTH_MODES.includes(String(data.authMode || '') as CopypartyAuthMode) ? String(data.authMode) as CopypartyAuthMode : 'password';
        return {
            ok: true,
            stored: {
                serverUrl,
                share,
                publicBase: clean(String(data.publicBase || '') || serverUrl),
                authMode,
                verifiedAt: data.verifiedAt ? String(data.verifiedAt) : null,
            },
        };
    }

    /** Resolve + validate the stored config + `.env` secret into a usable shape. */
    async loadConfig(): Promise<{ ok: boolean, cfg?: CopypartyConfig, error?: string }> {
        const { ok, stored, error } = await this.loadStored();
        if (!ok || !stored) return { ok: false, error: error || 'not configured' };
        const slug = envSlug();
        const envOverride = String(process.env.COPYPARTY_USERNAME || '').trim();
        const cfg: CopypartyConfig = {
            serverUrl: stored.serverUrl,
            share: stored.share,
            publicBase: stored.publicBase,
            authMode: stored.authMode,
            verifiedAt: stored.verifiedAt,
            user: envOverride,
            userSource: envOverride ? 'env' : 'password-only',
            envFolder: envFolderFor(slug),
            effectiveShare: [stored.share, envFolderFor(slug), CLIPS_FOLDER].filter(Boolean).join('/'),
        };
        return { ok: true, cfg };
    }

    /** Public status for the clips page + gates (never includes the password). */
    async status(): Promise<Record<string, unknown>> {
        const [cfgResult, lastTest] = await Promise.all([Promise.resolve(this.loadConfig()), this.loadLastTest()]);
        const { ok, cfg, error } = cfgResult;
        if (!ok || !cfg) {
            const base: Record<string, unknown> = { configured: false, verified: false, verifiedAt: null, serverUrl: '', publicBase: '', share: '', shareBase: '', user: '', userSource: '', authMode: '', envFolder: '', lastTest };
            return error ? { ...base, error } : base;
        }
        return {
            configured: true,
            verified: !!cfg.verifiedAt,
            verifiedAt: cfg.verifiedAt,
            serverUrl: cfg.serverUrl,
            publicBase: cfg.publicBase,
            share: cfg.effectiveShare,
            shareBase: cfg.share,
            user: cfg.user,
            userSource: cfg.userSource,
            authMode: cfg.authMode,
            envFolder: cfg.envFolder,
            lastTest,
        };
    }

    /** Gate used by the download + save paths: configured AND verified. */
    async gate(): Promise<{ allowed: boolean, reason: string }> {
        const { ok, cfg, error } = await this.loadConfig();
        if (!ok || !cfg) return { allowed: false, reason: error ? `Copyparty: ${error}` : 'Copyparty is not configured' };
        if (!cfg.verifiedAt) return { allowed: false, reason: 'Copyparty is configured but not verified — run "Test connection" first' };
        return { allowed: true, reason: '' };
    }

    /** Store validated config. Verification is kept only when the target (server
     *  URL + share) AND the auth mode are unchanged — otherwise it's reset and the
     *  caller is told (`reverify`) so the UI can prompt to re-run Test connection. */
    async saveConfig(input: { serverUrl?: string, share?: string, publicBase?: string, authMode?: CopypartyAuthMode }): Promise<{ ok: boolean, error?: string, reverify?: boolean }> {
        const serverUrl = clean(String(input?.serverUrl || ''));
        const share = clean(String(input?.share || '')).replace(/^\/+/, '');
        if (!/^https?:\/\//i.test(serverUrl)) return { ok: false, error: 'Server URL must start with http(s)://' };
        if (!share) return { ok: false, error: 'Share path is required' };
        const authMode: CopypartyAuthMode = AUTH_MODES.includes(input?.authMode as CopypartyAuthMode) ? input?.authMode as CopypartyAuthMode : 'password';
        const existing = await this.loadStored();
        const sameTarget = Boolean(existing.ok && existing.stored && existing.stored.serverUrl === serverUrl && existing.stored.share === share && existing.stored.authMode === authMode);
        const hadVerification = Boolean(existing.ok && existing.stored && existing.stored.verifiedAt);
        const merged: StoredConfig = {
            serverUrl,
            share,
            publicBase: clean(String(input?.publicBase || '') || serverUrl),
            authMode,
            // A config change (target / auth mode) invalidates the previous verification.
            verifiedAt: sameTarget ? existing.stored?.verifiedAt ?? null : null,
        };
        try {
            await this.stateRepo?.setBotSetting?.('copyparty_config', JSON.stringify(merged));
            // A changed target invalidates the previous test result too.
            if (!sameTarget) await this.stateRepo?.setBotSetting?.('copyparty_last_test', '').catch(() => null);
        } catch (err: any) {
            Logger.warn('Copyparty', `saveConfig could not persist | Context: ${err?.message || err}`);
            return { ok: false, error: 'could not save the config' };
        }
        Logger.info('Copyparty', `Saved config (${serverUrl}/${share}/${authMode}) | Context: { verifiedAt: ${merged.verifiedAt || 'none'} }`);
        return { ok: true, ...((!sameTarget && hadVerification) ? { reverify: true } : {}) };
    }

    private async setVerifiedAt(iso: string): Promise<boolean> {
        const { stored } = await this.loadStored();
        if (!stored) return false;
        const update: StoredConfig = { ...stored, verifiedAt: iso };
        try {
            await this.stateRepo?.setBotSetting?.('copyparty_config', JSON.stringify(update));
            return true;
        } catch (err: any) {
            Logger.warn('Copyparty', `setVerifiedAt could not persist | Context: ${err?.message || err}`);
            return false;
        }
    }

    /** Persist the last Test-connection outcome so the Warden card can keep
     *  telling the user the server is down even after the toast disappears. */
    private async rememberLastTest(rec: { ok: boolean, detail: string, at: string }): Promise<void> {
        try {
            await this.stateRepo?.setBotSetting?.('copyparty_last_test', JSON.stringify(rec));
        } catch { /* non-critical */ }
    }

    private async loadLastTest(): Promise<{ ok: boolean, detail: string, at: string } | null> {
        try {
            const raw = String((await this.stateRepo?.getBotSetting?.('copyparty_last_test').catch(() => null))?.value || '').trim();
            if (!raw) return null;
            const p = JSON.parse(raw);
            if (!p || typeof p !== 'object') return null;
            return { ok: Boolean(p.ok), detail: String(p.detail || ''), at: String(p.at || '') };
        } catch { return null; }
    }

    private authHeaders(cfg: CopypartyConfig): Record<string, string> {
        const password = String(process.env.COPYPARTY_PASSWORD || '').trim();
        if (!password) return {};
        // The toggle guarantees password-only by default: bare PW even if
        // COPYPARTY_USERNAME is set. Only when authMode = 'username' (the warden
        // toggle is on + COPYPARTY_USERNAME is present) do we send user:pass.
        if (cfg.authMode === 'username') {
            const user = String(process.env.COPYPARTY_USERNAME || '').trim();
            if (user) return { PW: `${user}:${password}` };
            Logger.warn('Copyparty', 'authMode=username but COPYPARTY_USERNAME is unset — falling back to a bare password');
        }
        return { PW: password };
    }

    /** URL-path segments: share segments → env folder → the hard-coded Clips leaf,
     *  individually encoded. */
    private pathSegments(cfg: CopypartyConfig): string[] {
        const parts = [...String(cfg.share).split('/').map((s) => s.trim()).filter(Boolean)];
        return [...parts.map((s) => encodeURIComponent(s)), encodeURIComponent(cfg.envFolder), encodeURIComponent(CLIPS_FOLDER)];
    }

    /** Server-side base for upload/verify/pull. */
    private serverBase(cfg: CopypartyConfig): string {
        return `${cfg.serverUrl}/${this.pathSegments(cfg).join('/')}/`;
    }

    /** Public hotlink base (browser-visible). */
    private hotlinkBase(cfg: CopypartyConfig): string {
        return `${cfg.publicBase}/${this.pathSegments(cfg).join('/')}/`;
    }

    /** The two URL prefixes the app writes to / serves from (for the public-page
     *  allowlist — keeps it in lockstep with exactly what the uploader builds). */
    async bases(): Promise<{ serverPrefix: string, publicPrefix: string } | null> {
        const { ok, cfg } = await this.loadConfig();
        if (!ok || !cfg) return null;
        return { serverPrefix: this.serverBase(cfg), publicPrefix: this.hotlinkBase(cfg) };
    }

    remoteName(clipId: string): string {
        const id = String(clipId || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'unknown';
        return `${id}.mp4`;
    }

    /** Public hotlink for a clip (resolves the config to pick public vs server base). */
    async hotlink(clipId: string): Promise<string | null> {
        const { ok, cfg } = await this.loadConfig();
        if (!ok || !cfg) return null;
        return `${this.hotlinkBase(cfg)}${this.remoteName(clipId)}`;
    }

    /**
     * Upload a local MP4 to Copyparty, then verify the remote length matches the
     * local file. The PUT always carries `Replace: 1` (Copyparty only honours the
     * `replace` url-param for multipart; the header is what makes a raw PUT
     * overwrite in place), so re-fetching a clip never creates a second copy.
     * Returns the canonical remote + hotlink URLs on success.
     */
    async uploadClipFile(localPath: string, clipId: string): Promise<{ ok: boolean, url?: string, remoteName?: string, bytes?: number, note?: string }> {
        const { ok, cfg, error } = await this.loadConfig();
        if (!ok || !cfg) return { ok: false, note: error || 'Copyparty is not configured' };
        const name = this.remoteName(clipId);
        const uploadUrl = `${this.serverBase(cfg)}${name}?want=url`;
        try {
            const st = fs.statSync(localPath);
            if (!st.isFile() || st.size <= 0) return { ok: false, note: 'local file is missing or empty' };
            const res = await axios.put(uploadUrl, fs.createReadStream(localPath), {
                headers: { ...this.authHeaders(cfg), 'Content-Length': String(st.size), Replace: '1' },
                timeout: 180000,
                maxBodyLength: 1024 * 1024 * 1024,
            });
            if (!(res.status >= 200 && res.status < 300)) {
                return { ok: false, note: `upload HTTP ${res.status}` };
            }
            // Verify: the remote must now answer HEAD with the exact byte count.
            const verified = await this.verifyRemote(cfg, name, st.size);
            if (!verified.ok) return { ok: false, bytes: st.size, note: verified.note || 'verify failed after upload' };
            // Re-fetch cleanup: sweep out any lookalike copies the old (un-replaced)
            // uploads left behind (e.g. `name-<ts>-<rand>.mp4`).
            await this.cleanupDuplicates(cfg, name);
            return {
                ok: true,
                url: `${this.hotlinkBase(cfg)}${name}`,
                remoteName: name,
                bytes: st.size,
            };
        } catch (err: any) {
            const description = describeHttpError(err, cfg.serverUrl);
            const snippet = bodySnippet(err);
            return { ok: false, note: snippet ? `${description} — ${snippet}` : description };
        }
    }

    /** Best-effort: list the clips folder (?ls JSON) and delete any file that starts
     *  with the canonical name + '-' (Copyparty's auto-rename artifacts) while keeping
     *  the canonical itself. Nothing to do when the folder lists a single file; skipped
     *  (logged) when the upload account lacks the `r` (list) permission on the volume. */
    private async cleanupDuplicates(cfg: CopypartyConfig, canonical: string): Promise<void> {
        const prefix = `${canonical}-`;
        try {
            const res = await axios.get(`${this.serverBase(cfg)}?ls`, {
                headers: { ...this.authHeaders(cfg), Accept: 'application/json' },
                timeout: 20000,
                validateStatus: () => true,
            });
            if (!(res.status >= 200 && res.status < 300)) {
                Logger.debug('Copyparty', `cleanup: folder listing was HTTP ${res.status} — gives the bot 'r' on the volume to enable duplicate sweeps`);
                return;
            }
            const ls = res.data;
            const files: Array<{ name?: string }> = Array.isArray(ls?.files) ? ls.files : [];
            for (const f of files) {
                const n = String(f?.name || '');
                if (n === canonical || !n.startsWith(prefix)) continue;
                if (await this.deleteRemoteName(cfg, n)) {
                    Logger.info('Copyparty', `cleanup removed duplicate ${n}`);
                } else {
                    Logger.warn('Copyparty', `cleanup could not delete duplicate ${n}`);
                }
            }
        } catch (err: any) {
            Logger.debug('Copyparty', `cleanup sweep failed | Context: ${err?.message || err}`);
        }
    }

    private async deleteRemoteName(cfg: CopypartyConfig, remoteName: string): Promise<boolean> {
        try {
            const res = await axios.post(`${this.serverBase(cfg)}${remoteName}?delete`, null, {
                headers: this.authHeaders(cfg),
                timeout: 15000,
                validateStatus: () => true,
            });
            return res.status >= 200 && res.status < 300;
        } catch { return false; }
    }

    private async verifyRemote(cfg: CopypartyConfig, name: string, expectedBytes: number): Promise<{ ok: boolean, note?: string }> {
        try {
            const res = await axios.head(`${this.serverBase(cfg)}${name}`, {
                headers: { ...this.authHeaders(cfg), 'Accept-Encoding': 'identity' },
                timeout: 20000,
                validateStatus: () => true, // we inspect the status ourselves
            });
            if (!(res.status >= 200 && res.status < 300)) return { ok: false, note: `verify HTTP ${res.status}` };
            const remote = res.headers?.['content-length'];
            const remoteBytes = remote !== undefined ? Number(remote) : null;
            if (Number.isFinite(remoteBytes) && remoteBytes !== expectedBytes) {
                return { ok: false, note: `remote size mismatch (${remoteBytes} vs ${expectedBytes} bytes)` };
            }
            return { ok: true };
        } catch (err: any) {
            return { ok: false, note: 'verify failed' };
        }
    }

    /** Delete a remote file by its exact name (Test button cleanup). */
    async deleteRemote(remoteName: string): Promise<boolean> {
        const { ok, cfg } = await this.loadConfig();
        if (!ok || !cfg) return false;
        return this.deleteRemoteName(cfg, remoteName);
    }

    /** Test connection: PUT a tiny probe file, verify it, then delete it. Stamps verifiedAt on success. */
    async testConnection(): Promise<{ ok: boolean, detail: string }> {
        const { ok, cfg, error } = await this.loadConfig();
        if (!ok || !cfg) return { ok: false, detail: error || 'not configured' };
        const name = `wf-probe-${Date.now().toString(36)}.txt`;
        const now = () => new Date().toISOString();
        try {
            const res = await axios.put(`${this.serverBase(cfg)}${name}?want=url`, 'copyparty ok', {
                headers: { ...this.authHeaders(cfg), 'Content-Type': 'text/plain' },
                timeout: 15000,
            });
            if (!(res.status >= 200 && res.status < 300)) {
                const detail = `upload HTTP ${res.status}`;
                await this.rememberLastTest({ ok: false, detail, at: now() });
                return { ok: false, detail };
            }
            await this.deleteRemote(name).catch(() => null);
            const saved = await this.setVerifiedAt(now());
            if (!saved) {
                const detail = 'upload worked, but the verification state could not be saved — check the server log';
                await this.rememberLastTest({ ok: false, detail, at: now() });
                return { ok: false, detail };
            }
            const detail = `verified — PUT to ${cfg.serverUrl}/${cfg.effectiveShare}/ ${cfg.user ? `as ${cfg.user}` : '(password-only)'} works`;
            await this.rememberLastTest({ ok: true, detail, at: now() });
            return { ok: true, detail };
        } catch (err: any) {
            const detail = describeHttpError(err, cfg.serverUrl);
            const snippet = bodySnippet(err);
            const finalDetail = snippet ? `${detail} — ${snippet}` : detail;
            await this.rememberLastTest({ ok: false, detail: finalDetail, at: now() });
            return { ok: false, detail: finalDetail };
        }
    }

    /** Stream a saved remote file (for the downstream transcription step). */
    async streamRemote(clipId: string): Promise<{ stream?: any, bytes?: number, note?: string }> {
        const { ok, cfg, error } = await this.loadConfig();
        if (!ok || !cfg) return { note: error || 'not configured' };
        const name = this.remoteName(clipId);
        try {
            const res = await axios.get(`${this.serverBase(cfg)}${name}`, {
                headers: this.authHeaders(cfg),
                responseType: 'stream',
                timeout: 30000,
                validateStatus: () => true,
            });
            if (!(res.status >= 200 && res.status < 300)) return { note: `GET HTTP ${res.status}` };
            const bytes = Number(res.headers?.['content-length']);
            const out: { stream?: any, bytes?: number, note?: string } = { stream: res.data };
            if (Number.isFinite(bytes) && bytes > 0) out.bytes = bytes;
            return out;
        } catch (err: any) {
            return { note: `GET failed: ${String(err?.message || err).slice(0, 120)}` };
        }
    }
}
