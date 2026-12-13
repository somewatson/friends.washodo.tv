/**
 * OAuth callback URLs — single source of truth.
 *
 * Every provider-consent redirect URI is defined here: the canonical paths plus
 * builders that resolve them against BASE_URL. Services, the Warden
 * "OAuth Callbacks" page, and docs/oauth-callbacks.md all reference these, so
 * the list you register in a provider console can never drift from the code.
 *
 * Register the RESOLVED URI (base + path) in each provider's developer console:
 *   Twitch:  dev.twitch.tv/console/apps → your app → OAuth → Redirect URLs
 *   Discord: discord.com/developers/applications → your app → OAuth2 → Redirects
 *   Google:  console.cloud.google.com/apis/credentials → OAuth client → Authorized redirect URIs
 *
 * The registered value must match BASE_URL exactly (scheme, host, path —
 * case-sensitive). BASE_URL itself must be the instance's public https:// URL.
 */

const DEFAULT_BASE_URL = 'http://localhost:3000';

/** Resolve the public base URL (BASE_URL env, else the localhost dev default). */
export function oauthBaseUrl(): string {
    return process.env.BASE_URL || DEFAULT_BASE_URL;
}

/** Canonical redirect paths — never hand-write these into a URI again. */
export const callbackPath = {
    /** Twitch chatbot connect (Warden → Bot). Scopes: chat:read chat:edit user:read:moderated_channels. */
    twitchChatbot: '/api/twitch/callback',
    /** Twitch clip-download account (Warden → Clips). Scope: clips:edit. */
    twitchClips: '/api/twitch/clips-callback',
    /** Discord guild-setup OAuth (Warden → Discord / /discord-setup). */
    discordSetup: '/api/discord/callback',
} as const;

/** Account sign-in / account-linking callback for OAuthService providers. */
export const oauthSignInPath = (provider: string): string => `/api/auth/oauth/${provider}/callback`;

/** Full redirect URIs — use these when building authorize / token calls. */
export const twitchChatbotRedirectUri = (): string => `${oauthBaseUrl()}${callbackPath.twitchChatbot}`;
export const twitchClipsRedirectUri = (): string => `${oauthBaseUrl()}${callbackPath.twitchClips}`;
export const discordSetupRedirectUri = (): string => `${oauthBaseUrl()}${callbackPath.discordSetup}`;
export const oauthSignInRedirectUri = (provider: string): string => `${oauthBaseUrl()}${oauthSignInPath(provider)}`;

/** One row for the Warden "OAuth Callbacks" page + the docs mirror. */
export interface OAuthCallbackEntry {
    /** Stable id (also the per-card anchor). */
    id: string;
    provider: 'twitch' | 'discord' | 'google';
    /** Short human name of the flow. */
    label: string;
    /** Where the flow is started in the UI. */
    flow: string;
    /** Where to paste the URI in the provider console. */
    console: string;
    /** Scopes the consent asks for (informational). */
    scopes: string;
    /** Env keys that back this flow. */
    envKeys: string;
    /** Build the resolved URI from the current base URL. */
    uri: () => string;
}

/**
 * The full callback catalog. Twitch-first right now; Discord/Google entries
 * slot in here (same shape) when they're wired up.
 */
export const OAUTH_CALLBACKS: OAuthCallbackEntry[] = [
    {
        id: 'twitch-chatbot',
        provider: 'twitch',
        label: 'Twitch chatbot',
        flow: 'Connect the community chat bot — Warden → Bot.',
        console: 'Twitch Developer Console → your app → OAuth → Redirect URLs',
        scopes: 'chat:read · chat:edit · user:read:moderated_channels',
        envKeys: 'TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET',
        uri: twitchChatbotRedirectUri,
    },
    {
        id: 'twitch-clips',
        provider: 'twitch',
        label: 'Twitch clip downloads',
        flow: 'Connect the clip-download account — Warden → Clips → “connect one now”.',
        console: 'Twitch Developer Console → your app → OAuth → Redirect URLs',
        scopes: 'clips:edit',
        envKeys: 'TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET',
        uri: twitchClipsRedirectUri,
    },
    {
        id: 'twitch-signin',
        provider: 'twitch',
        label: 'Twitch sign-in (member accounts)',
        flow: 'Members sign in or link their account with Twitch — Login / Account pages.',
        console: 'Twitch Developer Console → your app → OAuth → Redirect URLs',
        scopes: 'openid · user:read:email',
        envKeys: 'TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET',
        uri: () => oauthSignInRedirectUri('twitch'),
    },
];
