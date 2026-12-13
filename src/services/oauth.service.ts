import axios from 'axios';
import { Logger } from './logger.service';
import { oauthSignInPath } from '../config/oauth-callbacks';

export type OAuthProvider = 'twitch' | 'discord' | 'google';

export const OAUTH_PROVIDERS: ReadonlyArray<OAuthProvider> = ['twitch', 'discord', 'google'];

export interface OAuthProfile {
    provider: OAuthProvider;
    providerUserId: string;
    displayName: string;
    email: string | null;
    /** The provider asserts this address is verified (Google/Discord/Twitch). */
    emailVerified: boolean;
    avatarUrl: string | null;
}

/** Thin seam so tests can stub the provider traffic without mock HTTP. */
export interface OAuthGateway {
    isConfigured(provider: OAuthProvider): boolean;
    configuredProviders(): OAuthProvider[];
    authorizeUrl(provider: OAuthProvider, state: string): string | null;
    exchange(provider: OAuthProvider, code: string): Promise<OAuthProfile>;
    providerLabel(provider: OAuthProvider): string;
}

export const OAUTH_PROVIDER_LABELS: Record<OAuthProvider, string> = {
    twitch: 'Twitch',
    discord: 'Discord',
    google: 'Google',
};

export interface OAuthSelfTestCheck {
    name: string;
    ok: boolean;
    detail?: string;
}

export interface OAuthSelfTestResult {
    provider: OAuthProvider;
    ok: boolean;
    checks: OAuthSelfTestCheck[];
    /** The exact callback URI that must be registered in the provider console. */
    redirectUri: string;
    hint?: string;
}

/** Which Discord application backs the sign-in flow (for the Warden System card). */
export interface DiscordAppInfo {
    /**
     * 'login'  = the dedicated login app (DISCORD_LOGIN_CLIENT_ID/SECRET),
     * 'main'   = the main bot app is being reused (DISCORD_CLIENT_ID/SECRET),
     * 'none'   = no Discord app configured (sign-in button is hidden).
     */
    kind: 'login' | 'main' | 'none';
    /** Short human description of the app actually used. */
    label: string;
    /** The env keys that drive this app. */
    keys: string;
    /** True when the main bot app doubles as the login app (fallback). */
    fallback: boolean;
    /** Public client (application) id — safe to display. */
    clientId: string;
}

/** Decode a JWT payload (base64url middle segment) — used for Twitch id_token claims. */
function decodeJwtPayload(token: string): Record<string, unknown> | null {
    try {
        const part = String(token || '').split('.')[1] || '';
        const padded = part.padEnd(part.length + ((4 - (part.length % 4)) % 4), '=');
        const json = Buffer.from(padded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
        return JSON.parse(json) as Record<string, unknown>;
    } catch {
        return null;
    }
}

function discordAvatarUrl(user: { id?: string; avatar?: string }): string | null {
    if (!user?.id || !user?.avatar) return null;
    const ext = String(user.avatar).startsWith('a_') ? 'gif' : 'png';
    return `https://cdn.discordapp.com/avatars/${String(user.id)}/${String(user.avatar)}.${ext}?size=128`;
}

function cleanDisplayName(value: unknown, fallback: string): string {
    const text = String(value || '').trim().slice(0, 60);
    return text || fallback;
}

/** Token endpoints used by the admin self-test (the authorize URL lives above). */
const OAUTH_TOKEN_ENDPOINTS: Record<OAuthProvider, string> = {
    twitch: 'https://id.twitch.tv/oauth2/token',
    discord: 'https://discord.com/api/oauth2/token',
    google: 'https://oauth2.googleapis.com/token',
};

/** Where to find the keys — shown when the Warden tester finds a provider unconfigured. */
function oauthSetupHint(provider: OAuthProvider): string {
    switch (provider) {
        case 'twitch':
            return 'Add TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET (dev.twitch.tv/console/apps → your app) to .env, then restart.';
        case 'discord':
            return 'Add DISCORD_LOGIN_CLIENT_ID and DISCORD_LOGIN_CLIENT_SECRET (or reuse DISCORD_CLIENT_ID/SECRET — discord.com/developers/applications → OAuth2) to .env, then restart.';
        case 'google':
            return 'Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (console.cloud.google.com/apis/credentials → OAuth 2.0 Client IDs) to .env, then restart.';
    }
}

/**
 * Authorization-code OAuth for user sign-in (Twitch / Discord / Google).
 *
 * Config comes from env; a provider is only offered when its client id+secret
 * are set. Only identity fields (never the access/refresh tokens) are kept —
 * when per-user provider calls are needed later, tokens get an encrypt-at-rest
 * treatment before they're stored.
 */
export class OAuthService implements OAuthGateway {
    constructor(private baseUrl: string = process.env.BASE_URL || 'http://localhost:3000') {}

    redirectUri(provider: OAuthProvider): string {
        // Path is owned by src/config/oauth-callbacks.ts; the base stays
        // instance-configurable for tests.
        return `${this.baseUrl}${oauthSignInPath(provider)}`;
    }

    providerLabel(provider: OAuthProvider): string {
        return OAUTH_PROVIDER_LABELS[provider] || provider;
    }

    private clientId(provider: OAuthProvider): string {
        switch (provider) {
            case 'twitch': return process.env.TWITCH_CLIENT_ID || '';
            // The existing Discord app (bot installs) doubles as a login app
            // unless a dedicated login app is configured.
            case 'discord': return process.env.DISCORD_LOGIN_CLIENT_ID || process.env.DISCORD_CLIENT_ID || '';
            case 'google': return process.env.GOOGLE_CLIENT_ID || '';
        }
    }

    private clientSecret(provider: OAuthProvider): string {
        switch (provider) {
            case 'twitch': return process.env.TWITCH_CLIENT_SECRET || '';
            case 'discord': return process.env.DISCORD_LOGIN_CLIENT_SECRET || process.env.DISCORD_CLIENT_SECRET || '';
            case 'google': return process.env.GOOGLE_CLIENT_SECRET || '';
        }
    }

    /**
     * Which Discord application backs sign-in. A dedicated *login* app
     * (DISCORD_LOGIN_CLIENT_ID/SECRET) is preferred; without it the flow falls
     * back to the main bot app (DISCORD_CLIENT_ID/SECRET) that /warden/discord
     * uses for guild installs. Mirrors the per-field fallback in
     * clientId()/clientSecret() so this always matches what the exchange uses.
     */
    discordAppInfo(): DiscordAppInfo {
        const loginId = process.env.DISCORD_LOGIN_CLIENT_ID || '';
        const loginSecret = process.env.DISCORD_LOGIN_CLIENT_SECRET || '';
        const mainId = process.env.DISCORD_CLIENT_ID || '';
        const mainSecret = process.env.DISCORD_CLIENT_SECRET || '';
        if (loginId && loginSecret) {
            return {
                kind: 'login',
                label: 'dedicated Discord login app',
                keys: 'DISCORD_LOGIN_CLIENT_ID / DISCORD_LOGIN_CLIENT_SECRET',
                fallback: false,
                clientId: loginId,
            };
        }
        if (mainId && mainSecret) {
            return {
                kind: 'main',
                label: 'main Discord bot app (the same app used for /warden/discord guild installs)',
                keys: 'DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET',
                fallback: true,
                clientId: mainId,
            };
        }
        return {
            kind: 'none',
            label: 'no Discord app configured — the sign-in button is hidden',
            keys: 'DISCORD_LOGIN_CLIENT_ID / DISCORD_LOGIN_CLIENT_SECRET (or DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET)',
            fallback: false,
            clientId: '',
        };
    }

    isConfigured(provider: OAuthProvider): boolean {
        return Boolean(this.clientId(provider) && this.clientSecret(provider));
    }

    configuredProviders(): OAuthProvider[] {
        return OAUTH_PROVIDERS.filter((p) => this.isConfigured(p));
    }

    authorizeUrl(provider: OAuthProvider, state: string): string | null {
        if (!this.isConfigured(provider)) return null;
        switch (provider) {
            case 'twitch': {
                // OIDC with user:read:email — email/preferred_username/picture
                // come back inside the id_token, no extra Helix round-trip.
                const params = new URLSearchParams({
                    client_id: this.clientId('twitch'),
                    redirect_uri: this.redirectUri('twitch'),
                    response_type: 'code',
                    scope: 'openid user:read:email',
                    force_verify: 'true',
                    claims: JSON.stringify({ id_token: { email: null, preferred_username: null, picture: null } }),
                    state,
                });
                return `https://id.twitch.tv/oauth2/authorize?${params.toString()}`;
            }
            case 'discord': {
                const params = new URLSearchParams({
                    client_id: this.clientId('discord'),
                    redirect_uri: this.redirectUri('discord'),
                    response_type: 'code',
                    scope: 'identify email',
                    prompt: 'consent',
                    state,
                });
                return `https://discord.com/oauth2/authorize?${params.toString()}`;
            }
            case 'google': {
                const params = new URLSearchParams({
                    client_id: this.clientId('google'),
                    redirect_uri: this.redirectUri('google'),
                    response_type: 'code',
                    scope: 'openid email profile',
                    access_type: 'online',
                    state,
                });
                return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
            }
        }
    }

    async exchange(provider: OAuthProvider, code: string): Promise<OAuthProfile> {
        switch (provider) {
            case 'twitch': return this.exchangeTwitch(code);
            case 'discord': return this.exchangeDiscord(code);
            case 'google': return this.exchangeGoogle(code);
        }
        throw new Error(`Unknown OAuth provider: ${provider}`);
    }

    private async tokenPost(url: string, body: Record<string, string>, clientId: string, clientSecret: string, code: string, redirectUri: string) {
        const res = await axios.post(url, new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            grant_type: 'authorization_code',
            code,
            redirect_uri: redirectUri,
        } as any), {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            timeout: 10000,
        });
        return res.data as Record<string, any>;
    }

    private async apiGet(url: string, accessToken: string) {
        const res = await axios.get(url, {
            headers: { Authorization: `Bearer ${accessToken}` },
            timeout: 10000,
        });
        return res.data as Record<string, any>;
    }

    private async exchangeTwitch(code: string): Promise<OAuthProfile> {
        const tokens = await this.tokenPost(
            'https://id.twitch.tv/oauth2/token',
            {},
            this.clientId('twitch'),
            this.clientSecret('twitch'),
            code,
            this.redirectUri('twitch'),
        );
        const claims = decodeJwtPayload(String(tokens.id_token || ''));
        const userId = String(claims?.sub || '');
        if (!userId) throw new Error('Twitch sign-in: no user id in the returned token.');
        const email = typeof claims?.email === 'string' && claims.email ? String(claims.email).toLowerCase() : null;
        return {
            provider: 'twitch',
            providerUserId: userId,
            displayName: cleanDisplayName(claims?.preferred_username, 'twitch-user'),
            email,
            emailVerified: Boolean(email),
            avatarUrl: typeof claims?.picture === 'string' && claims.picture ? String(claims.picture) : null,
        };
    }

    private async exchangeDiscord(code: string): Promise<OAuthProfile> {
        const tokens = await this.tokenPost(
            'https://discord.com/api/oauth2/token',
            {},
            this.clientId('discord'),
            this.clientSecret('discord'),
            code,
            this.redirectUri('discord'),
        );
        const user = await this.apiGet('https://discord.com/api/users/@me', String(tokens.access_token || ''));
        const email = typeof user?.email === 'string' && user.email ? String(user.email).toLowerCase() : null;
        return {
            provider: 'discord',
            providerUserId: String(user.id || ''),
            displayName: cleanDisplayName(user?.global_name ?? user?.username, 'discord-user'),
            email,
            emailVerified: Boolean(email && user?.verified),
            avatarUrl: discordAvatarUrl(user),
        };
    }

    private async exchangeGoogle(code: string): Promise<OAuthProfile> {
        const tokens = await this.tokenPost(
            'https://oauth2.googleapis.com/token',
            {},
            this.clientId('google'),
            this.clientSecret('google'),
            code,
            this.redirectUri('google'),
        );
        const user = await this.apiGet('https://openidconnect.googleapis.com/v1/userinfo', String(tokens.access_token || ''));
        const email = typeof user?.email === 'string' && user.email ? String(user.email).toLowerCase() : null;
        return {
            provider: 'google',
            providerUserId: String(user.sub || ''),
            displayName: cleanDisplayName(user?.name, 'google-user'),
            email,
            emailVerified: Boolean(email && user?.email_verified),
            avatarUrl: typeof user?.picture === 'string' && user.picture ? String(user.picture) : null,
        };
    }

    /**
     * Admin self-test (Warden → System → Account sign-in). Two layers:
     * (1) presence — client id + secret are set; (2) a live probe — POST a
     * deliberately-invalid code to the provider's token endpoint and classify
     * the response:
     *   - invalid_client / HTTP 401  → credentials rejected (wrong keys, or
     *                                  the app doesn't exist)
     *   - invalid_grant / invalid code → PASS — the provider recognised the
     *                                  client and only refused the fake code
     *   - redirect_uri_mismatch       → credentials OK, but the callback URI
     *                                  isn't registered in the provider console
     */
    async selfTest(provider: OAuthProvider): Promise<OAuthSelfTestResult> {
        const redirectUri = this.redirectUri(provider);
        if (!this.isConfigured(provider)) {
            return {
                provider,
                ok: false,
                redirectUri,
                checks: [
                    { name: 'Client credentials (.env)', ok: false, detail: 'client id and/or client secret are missing — this provider\'s sign-in button is hidden' },
                ],
                hint: oauthSetupHint(provider),
            };
        }
        const checks: OAuthSelfTestCheck[] = [
            { name: 'Client credentials (.env)', ok: true, detail: 'client id + client secret are set' },
        ];
        let ok = true;
        try {
            const { status, data } = await this.probeTokenEndpoint(provider);
            const error = String(data?.error || data?.message || '').toLowerCase();
            if (status === 401 || error.includes('invalid_client') || error.includes('invalid client secret') || error.includes('invalid client id')) {
                checks.push({ name: 'Provider accepts credentials', ok: false, detail: 'the provider rejected the client id/secret (invalid_client)' });
                ok = false;
            } else if (error.includes('redirect_uri_mismatch')) {
                checks.push({ name: 'Provider accepts credentials', ok: false, detail: `credentials OK, but the callback isn't registered in the provider console: ${redirectUri}` });
                ok = false;
            } else if (error.includes('invalid_grant') || error.includes('invalid code') || error.includes('invalid authorization')) {
                checks.push({ name: 'Provider accepts credentials', ok: true, detail: 'provider accepted the client — the deliberately-invalid test code was refused (invalid_grant), as expected' });
            } else {
                checks.push({ name: 'Provider accepts credentials', ok: false, detail: `unexpected response: HTTP ${status} ${JSON.stringify(data || {}).slice(0, 160)}` });
                ok = false;
            }
        } catch (err: any) {
            checks.push({ name: 'Provider reachable', ok: false, detail: `${err?.message || err}` });
            ok = false;
        }
        return {
            provider,
            ok,
            redirectUri,
            checks,
            ...(ok ? {} : { hint: 'Fix the failed check above, then restart the app and run this test again.' }),
        };
    }

    /** Token-endpoint probe that treats 4xx bodies as data (not thrown errors). */
    private async probeTokenEndpoint(provider: OAuthProvider): Promise<{ status: number; data: any }> {
        const res = await axios.post(OAUTH_TOKEN_ENDPOINTS[provider], new URLSearchParams({
            client_id: this.clientId(provider),
            client_secret: this.clientSecret(provider),
            grant_type: 'authorization_code',
            code: 'warden-self-test-invalid-code',
            redirect_uri: this.redirectUri(provider),
        } as any), {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            timeout: 10000,
            validateStatus: () => true,
        });
        return { status: res.status, data: res.data };
    }

    /** Squash unhandled axios errors into the log so the callback can redirect. */
    async exchangeSafe(provider: OAuthProvider, code: string): Promise<OAuthProfile> {
        try {
            return await this.exchange(provider, code);
        } catch (err: any) {
            Logger.warn('OAuth', `Exchange failed for ${provider} | Context: ${err?.message || err}`);
            throw err;
        }
    }
}
