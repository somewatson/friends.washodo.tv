import axios from 'axios';
import { Logger } from './logger.service';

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
        return `${this.baseUrl}/api/auth/oauth/${provider}/callback`;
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
