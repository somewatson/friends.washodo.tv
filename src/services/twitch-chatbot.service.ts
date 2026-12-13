import axios from 'axios';
import { Logger } from './logger.service';
import { twitchChatbotRedirectUri } from '../config/oauth-callbacks';

/**
 * Twitch Chatbot OAuth — connect a dedicated Twitch account as the community's
 * chat bot. Authorization-code flow with scope `chat:read chat:edit`; tokens
 * are stored in the DB (twitch_chatbot row) and never exposed to the UI/logs.
 *
 * Used by:
 *  - /api/twitch/callback (server) to exchange an OAuth code and store tokens;
 *  - the chat-runner process to fetch a fresh access token for tmi.js.
 */

const TWITCH_AUTH = 'https://id.twitch.tv/oauth2';
const TWITCH_API = 'https://api.twitch.tv/helix';

export class TwitchChatbotService {
    constructor(private stateRepo: any) {}
    /** Consecutive invalid-token (400) refresh rejections — drives the auto-clear. */
    private consecutiveRefreshFailures = 0;

    get clientId(): string { return process.env.TWITCH_CLIENT_ID || ''; }
    get clientSecret(): string { return process.env.TWITCH_CLIENT_SECRET || ''; }
    get redirectUri(): string { return twitchChatbotRedirectUri(); }

    /** Twitch consent URL; the operator signs in as the dedicated chatbot account. */
    authorizeUrl(state?: string): string {
        const params = new URLSearchParams({
            client_id: this.clientId,
            redirect_uri: this.redirectUri,
            response_type: 'code',
            // user:read:moderated_channels lets /mod-check ask the Helix API
            // which channels the bot moderates (authoritative; no /mods/IRC).
            scope: 'chat:read chat:edit user:read:moderated_channels',
            force_verify: 'true',
        });
        if (state) params.set('state', state);
        return `${TWITCH_AUTH}/authorize?${params.toString()}`;
    }

    /** Exchange an authorization code for tokens, store them, return the account profile. */
    async exchangeCode(code: string): Promise<any> {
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
        if (!profile) throw new Error('Could not fetch the chatbot account profile');
        await this.stateRepo.saveChatbot({
            user_id: String(profile.id),
            login: String(profile.login),
            display_name: String(profile.display_name || profile.login),
            profile_image_url: profile.profile_image_url || null,
            access_token: String(t.access_token),
            refresh_token: String(t.refresh_token || ''),
            scopes: String(t.scope || ''),
            expires_at: Date.now() + (Number(t.expires_in) || 3600) * 1000 - 60000,
        });
        return profile;
    }

    /** Fetch the authenticated user's profile (needs a valid user access token). */
    async fetchProfile(accessToken: string): Promise<any> {
        const res = await axios.get(`${TWITCH_API}/users`, {
            headers: { 'Authorization': `Bearer ${accessToken}`, 'Client-Id': this.clientId },
            timeout: 10000,
        });
        return res.data?.data?.[0] || null;
    }

    /**
     * A usable access token for the stored chatbot (login + token), refreshing
     * via refresh-token flow when expired/rotated. Returns null when there is
     * no stored chatbot or refresh fails (needs re-auth).
     */
    async getValidAccessToken(): Promise<{ login: string, userId: string | null, accessToken: string } | null> {
        const bot = await this.stateRepo.getChatbot();
        if (!bot || !bot.login || !bot.access_token || !bot.refresh_token) return null;
        if (bot.expires_at && Date.now() < Number(bot.expires_at)) {
            return { login: String(bot.login), userId: bot.user_id ? String(bot.user_id) : null, accessToken: String(bot.access_token) };
        }
        try {
            const res = await axios.post(`${TWITCH_AUTH}/token`, new URLSearchParams({
                client_id: this.clientId,
                client_secret: this.clientSecret,
                grant_type: 'refresh_token',
                refresh_token: String(bot.refresh_token),
            } as any), {
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                timeout: 10000,
            });
            const t = res.data;
            this.consecutiveRefreshFailures = 0; // the token is alive again
            await this.stateRepo.saveChatbot({
                user_id: String(bot.user_id || ''),
                login: String(bot.login),
                display_name: String(bot.display_name || bot.login),
                profile_image_url: bot.profile_image_url || null,
                access_token: String(t.access_token),
                refresh_token: String(t.refresh_token || bot.refresh_token || ''),
                scopes: String(t.scope || bot.scopes || ''),
                expires_at: Date.now() + (Number(t.expires_in) || 3600) * 1000 - 60000,
            });
            return { login: String(bot.login), userId: bot.user_id ? String(bot.user_id) : null, accessToken: String(t.access_token) };
        } catch (error: any) {
            Logger.error('TwitchChatbot', `Token refresh failed | Context: ${error?.message}`);
            // A 400 from Twitch means the refresh/access token was rejected
            // outright (invalid_grant). Don't keep hammering a dead token:
            // after a few rejections, forget the stored bot so the runner drops
            // to clean anonymous read-only and stops retrying. Network blips
            // (5xx/timeouts — non-400) never count towards the clear.
            if (Number(error?.response?.status) === 400) {
                this.consecutiveRefreshFailures += 1;
                if (this.consecutiveRefreshFailures >= 3) {
                    this.consecutiveRefreshFailures = 0;
                    Logger.warn('TwitchChatbot', 'Stored chatbot token rejected 3× in a row — clearing it. Reconnect on /warden/bot to chat again.');
                    await this.stateRepo.clearChatbot().catch(() => { /* best-effort */ });
                }
            }
            return null;
        }
    }

    /** Public-facing connection status (never includes the secret tokens). */
    async status(): Promise<any> {
        const bot = await this.stateRepo.getChatbot();
        if (!bot || !bot.login) return { connected: false, reason: 'No chatbot connected' };
        const fresh = await this.getValidAccessToken();
        return {
            connected: Boolean(fresh),
            user_id: bot.user_id || null,
            login: bot.login,
            display_name: bot.display_name || bot.login,
            profile_image_url: bot.profile_image_url || null,
            scopes: bot.scopes || '',
            updated_at: bot.updated_at,
        };
    }

    async disconnect(): Promise<void> {
        await this.stateRepo.clearChatbot();
    }
}
