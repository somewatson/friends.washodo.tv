import axios from 'axios';
import { Logger } from './logger.service';
import { twitchClipsRedirectUri } from '../config/oauth-callbacks';

/**
 * Twitch Clip-Downloads OAuth — authorize a Twitch account with the `clips:edit`
 * scope so the app can request OFFICIAL download URLs (GET /helix/clips/download)
 * for channels where that account is an editor. Twitch has no "list the channels
 * I edit" endpoint, so the warden UI probes per channel with this token.
 *
 * The token is stored as a bot_settings JSON blob (`twitch_clips_token`) and is
 * never exposed to the UI or logs. Same authorization-code pattern as the chat
 * bot, but a separate consent (different redirect URI) so the two accounts can
 * differ (e.g. the owner's account vs the chat bot's).
 */

const TWITCH_AUTH = 'https://id.twitch.tv/oauth2';
const TWITCH_API = 'https://api.twitch.tv/helix';

export class TwitchClipsService {
    constructor(private stateRepo: any) {}

    get clientId(): string { return process.env.TWITCH_CLIENT_ID || ''; }
    get clientSecret(): string { return process.env.TWITCH_CLIENT_SECRET || ''; }
    get redirectUri(): string { return twitchClipsRedirectUri(); }

    /** Twitch consent URL; the operator signs in as the account that holds
     *  editor rights on the channels whose clips we download. */
    authorizeUrl(state?: string): string {
        const params = new URLSearchParams({
            client_id: this.clientId,
            redirect_uri: this.redirectUri,
            response_type: 'code',
            // clips:edit is the scope the official clip-download endpoint needs.
            scope: 'clips:edit',
            force_verify: 'true',
        });
        if (state) params.set('state', state);
        return `${TWITCH_AUTH}/authorize?${params.toString()}`;
    }

    /** Exchange an authorization code for tokens and store them in bot_settings. */
    async exchangeCode(code: string): Promise<{ login: string, display_name: string }> {
        const tokenRes = await axios.post(`${TWITCH_AUTH}/token`, new URLSearchParams({
            client_id: this.clientId,
            client_secret: this.clientSecret,
            grant_type: 'authorization_code',
            code: String(code),
            redirect_uri: this.redirectUri,
        } as any), {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            timeout: 10000,
        });
        const t = tokenRes.data;
        const profile = await this.fetchProfile(t.access_token);
        if (!profile) throw new Error('Could not fetch the clip-download account profile');

        const scopes = Array.isArray(t.scope)
            ? t.scope.map(String)
            : String(t.scope || '').split(' ').filter(Boolean);

        await this.stateRepo?.setBotSetting?.('twitch_clips_token', JSON.stringify({
            access_token: String(t.access_token),
            refresh_token: String(t.refresh_token || ''),
            expires_at: Date.now() + (Number(t.expires_in) || 3600) * 1000 - 60000,
            scopes,
            user_id: String(profile.id || ''),
            login: String(profile.login || ''),
            display_name: String(profile.display_name || profile.login || ''),
            profile_image_url: profile.profile_image_url || null,
        })).catch((err: any) => {
            Logger.warn('TwitchClipsService', `Failed to store clips token | Context: ${err?.message || err}`);
        });

        return {
            login: String(profile.login || ''),
            display_name: String(profile.display_name || profile.login || ''),
        };
    }

    /** Fetch the authenticated user's profile (needs a valid user access token). */
    async fetchProfile(accessToken: string): Promise<any> {
        const res = await axios.get(`${TWITCH_API}/users`, {
            headers: { Authorization: `Bearer ${accessToken}`, 'Client-Id': this.clientId },
            timeout: 10000,
        });
        return res.data?.data?.[0] || null;
    }

    /** Clear the stored clip-download account. */
    async disconnect(): Promise<void> {
        await this.stateRepo?.setBotSetting?.('twitch_clips_token', '').catch(() => null);
    }
}
