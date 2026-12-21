import axios from 'axios';
import dotenv from 'dotenv';
import { Logger } from '../services/logger.service';

dotenv.config();

export interface TwitchConfig {
  clientId: string;
  clientSecret: string;
}

/** User OAuth credential for official clip downloads (scope clips:edit). */
export interface ClipsCredential {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopes: string[];
  login: string;
}

export class TwitchClient {
  private accessToken: string | null = null;
  private tokenExpiry: number = 0;
  /** Optional user-access-token (clips:edit) for official clip downloads. */
  private clips: ClipsCredential | null = null;

  constructor(private config: TwitchConfig) {}

  async getAccessToken(): Promise<string> {
    return this.fetchAccessToken();
  }

  private async fetchAccessToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.tokenExpiry) {
      return this.accessToken;
    }

    try {
      const response = await axios.post('https://id.twitch.tv/oauth2/token', null, {
        params: {
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret,
          grant_type: 'client_credentials',
        },
      });

      this.accessToken = response.data.access_token;
      this.tokenExpiry = Date.now() + response.data.expires_in * 1000 - 60000; // Buffer of 1 minute
      return this.accessToken as string;
    } catch (error: any) {
      Logger.error('TwitchClient', 'Error fetching Twitch access token:', error.response?.data || error.message);
      throw new Error('Failed to authenticate with Twitch');
    }
  }

  private async request(url: string, config: axios.AxiosRequestConfig, retry = true): Promise<any> {
    const token = await this.fetchAccessToken();
    try {
      const response = await axios({
        url,
        ...config,
        headers: {
          ...config.headers,
          'Client-ID': this.config.clientId,
          'Authorization': `Bearer ${token}`,
        },
      });
      return response.data;
    } catch (error: any) {
      if (retry && error.response?.status === 401) {
        Logger.info('TwitchClient', 'Twitch token expired unexpectedly, refreshing...');
        this.accessToken = null; // Force refresh
        this.tokenExpiry = 0;
        return this.request(url, config, false);
      }
      throw error;
    }
  }

  // --- Official clip-download credential (user token with clips:edit) --------

  setClipsCredential(c: ClipsCredential | null): void {
    this.clips = c;
  }

  getClipsCredential(): ClipsCredential | null {
    return this.clips;
  }

  /** A usable clips access token, refreshing via the refresh-token flow when
   *  expired. Returns null when no credential is set or refresh fails. */
  private async clipsAccessToken(): Promise<string | null> {
    if (!this.clips) return null;
    if (Date.now() < this.clips.expiresAt) return this.clips.accessToken;
    try {
      const r = await axios.post('https://id.twitch.tv/oauth2/token', null, {
        params: {
          grant_type: 'refresh_token',
          refresh_token: this.clips.refreshToken,
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret,
        },
        timeout: 10000,
      });
      this.clips.accessToken = String(r.data.access_token);
      this.clips.expiresAt = Date.now() + (Number(r.data.expires_in) || 3600) * 1000 - 60000;
      if (r.data.refresh_token) this.clips.refreshToken = String(r.data.refresh_token);
      if (Array.isArray(r.data.scope)) this.clips.scopes = r.data.scope.map(String);
      return this.clips.accessToken;
    } catch (error: any) {
      Logger.debug('TwitchClient', `Clips token refresh failed | Context: ${error?.response?.status || error?.message}`);
      return null;
    }
  }

  /** Validate the clips token against id.twitch.tv/oauth2/validate — reports
   *  the token's owner (login) and scopes so the UI can distinguish "token
   *  missing clips:edit scope" from "not an editor on this channel". */
  async validateClipsToken(): Promise<{ ok: boolean, login?: string, userId?: string, scopes?: string[], error?: string }> {
    const token = await this.clipsAccessToken();
    if (!token) return { ok: false, error: 'no clips:edit token stored' };
    try {
      const r = await axios.get('https://id.twitch.tv/oauth2/validate', {
        headers: { Authorization: `OAuth ${token}` },
        timeout: 8000,
      });
      return {
        ok: true,
        ...(r.data.login ? { login: String(r.data.login) } : {}),
        ...(r.data.user_id ? { userId: String(r.data.user_id) } : {}),
        scopes: Array.isArray(r.data.scopes) ? r.data.scopes.map(String) : [],
      };
    } catch (error: any) {
      return {
        ok: false,
        error: `${error?.response?.status || 'err'}: ${((error?.response?.data as any)?.message) || error?.message || 'invalid'}`.slice(0, 120),
      };
    }
  }

  async getUsers(usernames: string[]): Promise<any[]> {
    const filteredUsernames = (usernames || []).filter(u => u && typeof u === 'string' && u.trim() !== '');
    if (filteredUsernames.length === 0) {
      if (process.env.DEBUG === 'true') {
        Logger.debug('TwitchClient', 'No usernames provided for request; returning empty result.');
      }
      return [];
    }
    try {
      const data = await this.request('https://api.twitch.tv/helix/users', {
        params: {
          login: filteredUsernames,
        },
      });
      return data.data;
    } catch (error: any) {
      Logger.error('TwitchClient', 'Error fetching Twitch users:', error.response?.data || error.message);
      return [];
    }
  }

  /**
   * All global Twitch emotes (GET /helix/chat/emotes/global) — the chat-runner
   * caches these so the feed can render LUL/Kappa/etc. Normalized to
   * `{ id, name, set_id, image_url }` (2x image preferred). Bounded + cursored.
   */
  async getGlobalEmotes(): Promise<Array<{ id: string, name: string, set_id: string, image_url: string }>> {
    return this.fetchEmotePages('https://api.twitch.tv/helix/chat/emotes/global');
  }

  /**
   * A channel's emotes (GET /helix/chat/emotes?broadcaster_id=) — sub/channel
   * emotes use per-set CDN URLs the runner needs cached. Normalized like
   * getGlobalEmotes. Bounded + cursored.
   */
  async getChannelEmotes(broadcasterId: string): Promise<Array<{ id: string, name: string, set_id: string, image_url: string }>> {
    const id = String(broadcasterId || '').trim();
    if (!id) return [];
    return this.fetchEmotePages('https://api.twitch.tv/helix/chat/emotes', { broadcaster_id: id, first: 100 });
  }

  /** Shared GET /helix/chat/emotes paginator → normalized emote entries. */
  private async fetchEmotePages(url: string, baseParams: Record<string, any> = {}): Promise<Array<{ id: string, name: string, set_id: string, image_url: string }>> {
    const out: Array<{ id: string, name: string, set_id: string, image_url: string }> = [];
    try {
      let cursor: string | null = null;
      for (let page = 0; page < 20; page++) {
        const params: Record<string, any> = { first: 100, ...baseParams };
        if (cursor) params.after = cursor;
        const result = await this.request(url, { params });
        const data = Array.isArray(result?.data) ? result.data : [];
        for (const e of data) {
          const images = e?.images || {};
          const imageUrl = String(images.url_2x || images.url_3x || images.url_1x || '').trim();
          if (!e?.id || !imageUrl) continue;
          out.push({
            id: String(e.id),
            name: String(e.name || ''),
            set_id: String(e.set_id || 'default'),
            image_url: imageUrl,
          });
        }
        cursor = result?.pagination?.cursor || null;
        if (!cursor) break;
      }
    } catch (error: any) {
      Logger.warn('TwitchClient', `Emote fetch failed (${url}) | Context: ${error?.response?.status || error?.message}`);
      return [];
    }
    return out;
  }

  async getLiveStreamers(usernames: string[]): Promise<any[]> {
    const filteredUsernames = (usernames || []).filter(u => u && typeof u === 'string' && u.trim() !== '');
    if (filteredUsernames.length === 0) {
      if (process.env.DEBUG === 'true') {
        Logger.debug('TwitchClient', 'No usernames provided for request; returning empty result.');
      }
      return [];
    }
    try {
      const streamData = await this.request('https://api.twitch.tv/helix/streams', {
        params: {
          user_login: filteredUsernames,
        },
      });
      
      const streams = streamData.data;
      if (!streams || streams.length === 0) {
        if (process.env.DEBUG === 'true') {
          Logger.debug('TwitchClient', 'No live streams found for the requested users.');
        }
        return [];
      }

      const userIds = streams.map((s: any) => s.user_id).filter((id: any) => id && typeof id === 'string' && id.trim() !== '');
      if (userIds.length === 0) {
        Logger.warn('TwitchClient', 'Streams found but no valid user IDs could be extracted.');
        return [];
      }

      const userData = await this.request('https://api.twitch.tv/helix/users', {
        params: {
          id: userIds,
        },
      });
      
      const users = userData.data;
      const userMap: Record<string, any> = {};
      users.forEach((u: any) => {
        userMap[u.id] = u;
      });
      
      return streams.map((s: any) => ({
        ...s,
        profile_image_url: userMap[s.user_id]?.profile_image_url || '',
        displayName: userMap[s.user_id]?.display_name || s.user_login
      }));
    } catch (error: any) {
      Logger.error('TwitchClient', 'Error fetching live streams:', error.response?.data || error.message);
      return [];
    }
  }

  async getStreamStatus(usernames: string[]): Promise<any[]> {
    return this.getLiveStreamers(usernames);
  }

  /**
   * Active shared-chat sessions for the given broadcaster IDs (GET /helix/shared_chat/session
   * per id, queried sequentially and deduped by session_id). Returns [] on any API failure
   * (e.g. the endpoint rejecting an app token) so the chat page degrades to manual selection.
   */
  async getSharedChatSessions(broadcasterIds: string[]): Promise<any[]> {
    const ids = [...new Set((broadcasterIds || []).map((id: any) => String(id || '').trim()).filter(Boolean))];
    if (ids.length === 0) {
      return [];
    }
    const sessions = new Map<string, any>();
    for (const id of ids) {
      try {
        const data = await this.request('https://api.twitch.tv/helix/shared_chat/session', {
          params: { broadcaster_id: id },
          timeout: 10000,
        });
        const s = data?.data?.[0];
        if (s?.session_id && !sessions.has(s.session_id)) {
          sessions.set(s.session_id, s);
        }
      } catch (error: any) {
        Logger.debug('TwitchClient', `getSharedChatSessions(${id}) skipped | Context: ${error?.response?.status} ${error?.response?.data?.message || error?.message}`);
      }
    }
    return Array.from(sessions.values());
  }

  /**
   * Recent clips for a broadcaster (GET /helix/clips with the app access token).
   * The endpoint orders clips by VIEW COUNT — it is never guaranteed
   * chronological — so callers that need newest-first must constrain the call
   * with `startedAt` and sort the returned set themselves. Callers MUST also
   * pass `endedAt` (usually "now"): without it Twitch's implicit window is
   * [started_at, started_at + 1 week], so "last 30 days" would silently fetch
   * clips from 3–4 weeks ago (see Get Clips reference, ended_at). `maxTotal`
   * enables cursor pagination when one page's worth may not cover the requested
   * window (Helix caps `first` at 100; there is no server-side date sort).
   * The returned set is filtered to the requested window so cursor pages that
   * leak outside it can't inflate lists/counts. Returns [] on API failure so
   * the crawl degrades silently.
   */
  async getClips(broadcasterId: string, opts: { first?: number, startedAt?: string, endedAt?: string, maxTotal?: number } = {}): Promise<any[]> {
    if (!broadcasterId) return [];
    const startMs = opts.startedAt ? new Date(opts.startedAt).getTime() : null;
    const endMs = opts.endedAt ? new Date(opts.endedAt).getTime()
      : (startMs != null ? Date.now() : null);
    const pageSize = Math.min(100, Math.max(1, Math.floor(Number(opts.first) || 100)));
    const maxTotal = Math.min(10000, Math.max(pageSize, Math.floor(Number(opts.maxTotal) || 0) || pageSize));
    const maxPages = Math.max(1, Math.ceil(maxTotal / pageSize));
    const out: any[] = [];
    try {
      let cursor = '';
      for (let page = 0; page < maxPages; page += 1) {
        const data = await this.request('https://api.twitch.tv/helix/clips', {
          params: {
            broadcaster_id: String(broadcasterId),
            first: pageSize,
            ...(opts.startedAt ? { started_at: String(opts.startedAt) } : {}),
            ...(opts.endedAt ? { ended_at: String(opts.endedAt) } : {}),
            ...(cursor ? { after: cursor } : {}),
          },
          timeout: 10000,
        });
        const batch = data?.data || [];
        out.push(...batch);
        if (!batch.length || out.length >= maxTotal) break;
        cursor = String(data?.pagination?.cursor || '');
        if (!cursor) break;
      }
      // Belt-and-braces window filter: Twitch's cursor pages can leak clips
      // outside the requested date window (which is what made "last 30 days"
      // report MORE results than "last 90 days"). Drop anything outside the
      // window so lists + totals always reflect the caller's window.
      let result: any[] = out;
      if (startMs != null || endMs != null) {
        result = out.filter((c: any) => {
          const t = new Date(String(c?.created_at || '')).getTime();
          if (!Number.isFinite(t)) return true; // undateable → keep
          if (startMs != null && t < startMs) return false;
          if (endMs != null && t > endMs) return false;
          return true;
        });
      }
      return result.slice(0, maxTotal);
    } catch (error: any) {
      Logger.debug('TwitchClient', `getClips(${broadcasterId}) failed | Context: ${error?.response?.status} ${error?.response?.data?.message || error?.message}`);
      return [];
    }
  }

  /**
   * Clip metadata for specific clip ids (GET /helix/clips?id=…). Used to heal
   * clip rows that lost their title/thumbnail/etc. Returns [] on API failure.
   */
  async getClipsById(ids: string[]): Promise<any[]> {
    const filtered = [...new Set((ids || []).map((id: any) => String(id || '').trim()).filter(Boolean))];
    if (!filtered.length) return [];
    try {
      const data = await this.request('https://api.twitch.tv/helix/clips', {
        params: { id: filtered.slice(0, 100) },
        timeout: 10000,
      });
      return data?.data || [];
    } catch (error: any) {
      Logger.debug('TwitchClient', `getClipsById failed | Context: ${error?.response?.status} ${error?.response?.data?.message || error?.message}`);
      return [];
    }
  }

  /**
   * Archived VODs for a broadcaster (GET /helix/videos) with cursor pagination.
   * Returns { videos, cursor } so callers can page with `after`; [] + null on
   * API failure so the VOD picker degrades silently.
   */
  async getVideos(broadcasterId: string, opts: { first?: number, cursor?: string | null, type?: string } = {}): Promise<{ videos: any[], cursor: string | null }> {
    if (!broadcasterId) return { videos: [], cursor: null };
    try {
      const data = await this.request('https://api.twitch.tv/helix/videos', {
        params: {
          user_id: String(broadcasterId),
          first: Math.min(100, Math.max(1, Number(opts.first) || 20)),
          type: String(opts.type || 'archive'),
          ...(opts.cursor ? { after: String(opts.cursor) } : {}),
        },
        timeout: 10000,
      });
      return { videos: data?.data || [], cursor: data?.pagination?.cursor || null };
    } catch (error: any) {
      Logger.debug('TwitchClient', `getVideos(${broadcasterId}) failed | Context: ${error?.response?.status} ${error?.response?.data?.message || error?.message}`);
      return { videos: [], cursor: null };
    }
  }

  /** VOD metadata for specific video ids (GET /helix/videos?id=…). Used by the
   *  "Capture a moment" VOD-link jump to resolve an id to a channel + meta. */
  async getVideosById(ids: string[]): Promise<any[]> {
    const filtered = [...new Set((ids || []).map((i: any) => String(i || '').trim()).filter(Boolean))];
    if (!filtered.length) return [];
    try {
      const data = await this.request('https://api.twitch.tv/helix/videos', {
        params: { id: filtered.slice(0, 50) },
        timeout: 10000,
      });
      return data?.data || [];
    } catch (error: any) {
      Logger.debug('TwitchClient', `getVideosById failed | Context: ${error?.response?.status} ${error?.response?.data?.message || error?.message}`);
      return [];
    }
  }

  /**
   * Official clip-download URL (open-beta helix endpoint): signed temporary
   * files for a clip, usable when the calling user has channel-editor rights
   * on the broadcaster's channel. Requires a USER access token with the
   * clips:edit scope (the app token cannot do this) — loaded via
   * setClipsCredential() from the stored TwitchClipDownloads OAuth consent.
   * Returns null when no credential is present, refresh fails, or the user
   * is not an editor (callers fall through to public CDN / browserless).
   */
  async getClipDownload(broadcasterId: string, clipId: string): Promise<string | null> {
    if (!broadcasterId || !clipId) return null;
    const token = await this.clipsAccessToken();
    if (!token) return null;
    try {
      const res = await axios.get('https://api.twitch.tv/helix/clips/download', {
        headers: { 'Client-ID': this.config.clientId, Authorization: `Bearer ${token}` },
        params: { broadcaster_id: String(broadcasterId), clip_id: String(clipId) },
        timeout: 10000,
      });
      const d = res.data?.data?.[0];
      return d?.landscape_download_url || d?.portrait_download_url || null;
    } catch (error: any) {
      Logger.debug('TwitchClient', `getClipDownload skipped (${clipId}) — not authorized/available: ${error?.response?.status || error?.message}`);
      return null;
    }
  }

  /**
   * Latest archive-VOD thumbnail for a broadcaster (Helix GET /videos), used to
   * backfill the feed's go-live cards once the live preview (which only exists
   * while streaming) stops resolving. Template dims are normalized to 400x225.
   */
  async getLatestVodThumbnail(broadcasterId: string, w = 400, h = 225): Promise<string | null> {
    if (!broadcasterId) return null;
    try {
      const data = await this.request('https://api.twitch.tv/helix/videos', {
        params: { user_id: String(broadcasterId), type: 'archive', first: 1 },
        timeout: 10000,
      });
      const url = String(data?.data?.[0]?.thumbnail_url || '');
      if (!url) return null;
      return url
        .replace(/[%]?\{width\}/g, String(w))
        .replace(/[%]?\{height\}/g, String(h));
    } catch (error: any) {
      Logger.debug('TwitchClient', `getLatestVodThumbnail(${broadcasterId}) failed | Context: ${error?.response?.status || error?.message}`);
      return null;
    }
  }

  async searchUsers(query: string): Promise<any[]> {
    if (!query) {
      if (process.env.DEBUG === 'true') {
        Logger.debug('TwitchClient', 'No query provided for search; returning empty result.');
      }
      return [];
    }
    try {
      const data = await this.request('https://api.twitch.tv/helix/search/channels', {
        params: {
          query: query,
          first: 8,
        },
      });
      return data.data;
    } catch (error: any) {
      Logger.error('TwitchClient', 'Error searching Twitch channels:', error.response?.data || error.message);
      return [];
    }
  }
}
