import axios from 'axios';
import dotenv from 'dotenv';
import { Logger } from '../services/logger.service';

dotenv.config();

export interface TwitchConfig {
  clientId: string;
  clientSecret: string;
}

export class TwitchClient {
  private accessToken: string | null = null;
  private tokenExpiry: number = 0;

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
   * Returns [] on API failure so the crawl degrades silently.
   */
  async getClips(broadcasterId: string, opts: { first?: number, startedAt?: string } = {}): Promise<any[]> {
    if (!broadcasterId) return [];
    try {
      const data = await this.request('https://api.twitch.tv/helix/clips', {
        params: {
          broadcaster_id: String(broadcasterId),
          first: Math.min(20, Math.max(1, Number(opts.first) || 10)),
          ...(opts.startedAt ? { started_at: String(opts.startedAt) } : {}),
        },
        timeout: 10000,
      });
      return data?.data || [];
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
   * Official clip-download URL (open-beta helix endpoint): signed temporary
   * files for a clip, usable when the caller is the broadcaster/editor of the
   * channel. Returns null on any failure (no editor rights / non-owner) so
   * callers fall through to public CDN methods.
   */
  async getClipDownload(broadcasterId: string, clipId: string): Promise<string | null> {
    if (!broadcasterId || !clipId) return null;
    try {
      const data = await this.request('https://api.twitch.tv/helix/clips/download', {
        params: { broadcaster_id: String(broadcasterId), clip_id: String(clipId) },
        timeout: 10000,
      });
      const d = data?.data?.[0];
      return d?.landscape_download_url || d?.portrait_download_url || null;
    } catch (error: any) {
      Logger.debug('TwitchClient', `getClipDownload skipped (${clipId}) — not authorized/available: ${error?.response?.status || error?.message}`);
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
