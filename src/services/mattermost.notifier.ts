import axios from 'axios';
import { withRetry, LogThrottler } from '../utils/resilience';
import { getEnvPrefix } from '../utils/env';
import { resolveCooldownMinutes } from '../utils/notification';
import { Logger } from './logger.service';

interface ServerConfig {
  webhookToken: string;
  serverUrl: string;
  botToken: string;
  channelId: string;
  isActive: boolean;
  notifyTwitch?: boolean;
  notifyYoutube?: boolean;
  notifyBroadcasts?: boolean;
  label?: string;
}

export class MattermostNotifier {
  private servers: ServerConfig[] = [];
  private stateRepo: any;

  constructor(stateRepo: any) {
    this.stateRepo = stateRepo;
  }

  async initializeServers(): Promise<void> {
    // 1. Try loading from Database (Preferred)
      try {
        const dbConfigs = await this.stateRepo.getMattermostConfigs();
        if (dbConfigs && dbConfigs.length > 0) {
          this.servers = dbConfigs.map((cfg: any) => ({
            webhookToken: cfg.webhook_token,
            serverUrl: cfg.server_url,
            botToken: cfg.bot_token,
            channelId: cfg.channel_id,
            isActive: Boolean(cfg.is_active),
            notifyTwitch: Boolean(cfg.notify_twitch),
            notifyYoutube: Boolean(cfg.notify_youtube),
            notifyBroadcasts: cfg.notify_broadcasts === undefined ? true : Boolean(cfg.notify_broadcasts),
            label: cfg.label
          }));
          return;
        }
      } catch (err) {
        Logger.error('MattermostNotifier', `Error loading configs from DB: ${err}`);
      }

    // 2. Fallback to Environment Variable
    const botsEnv = process.env.MATTERMOST_BOTS || '';
    const serverStrings = botsEnv.split(',').filter(Boolean);
    
    this.servers = serverStrings.map(str => {
      const [webhookToken, serverUrl, botToken, channelId] = str.split('|');
      if (!webhookToken || !serverUrl || !botToken || !channelId) {
        Logger.warn('MattermostNotifier', `Invalid server config found in env: ${str}`);
        return null;
      }
      return { webhookToken, serverUrl, botToken, channelId };
    }).filter((s): s is ServerConfig => s !== null);
  }

  async sendMattermostTest(message: string, config: any): Promise<void> {
    const serverUrl = String(config?.server_url || '').replace(/\/$/, '');
    if (!serverUrl || !config?.channel_id || !config?.bot_token) {
      throw new Error('Mattermost config is incomplete (server_url, channel_id and bot_token are required)');
    }
    try {
      await axios.post(`${serverUrl}/api/v4/posts`, {
        channel_id: config.channel_id,
        message: message,
      }, {
        headers: {
          'Authorization': `Bearer ${config.bot_token}`,
          'Content-Type': 'application/json',
        },
        timeout: 10000,
      });
      Logger.info('MattermostNotifier', `Test message sent to ${config.label || serverUrl} (Channel: ${config.channel_id})`);
    } catch (error: any) {
      const data = error?.response?.data;
      let detail = error?.message || 'Unknown error';
      if (data && typeof data === 'object') detail = data.message || data.error || JSON.stringify(data);
      else if (data) detail = String(data);
      const status = error?.response?.status ? ` (HTTP ${error.response.status})` : '';
      throw new Error(`Mattermost test failed: ${detail}${status}`);
    }
  }

    async notify(streamer: any, isRecurring: boolean = false, scheduleText: string = '', eventType: 'TWITCH_LIVE' | 'YOUTUBE_VIDEO' = 'TWITCH_LIVE', category?: string | null, cooldownMinutesOverride?: number | null): Promise<void> {
      await this.initializeServers();
      const activeCount = this.servers.filter(s => s.isActive).length;
      Logger.info('MattermostNotifier', `notify called for ${streamer.user_name}. Servers found: ${this.servers.length} (${activeCount} active)`);
      if (this.servers.length === 0) {
        Logger.warn('MattermostNotifier', 'No servers configured in database or MATTERMOST_BOTS');
        return;
      }
    
    const statusText = isRecurring ? 'is STILL LIVE!' : 'is now LIVE!';
    const prefix = isRecurring ? '🔔 *Reminder:* ' : '';
    const envPrefix = getEnvPrefix();
    
    const thumbnail = streamer.thumbnail_url 
      ? streamer.thumbnail_url.replace('{width}', '400').replace('{height}', '225') 
      : '';
    
    // Process servers sequentially to avoid unbounded concurrency and DB pressure
    for (const server of this.servers) {
      if (!server.isActive) {
        Logger.info('MattermostNotifier', `Skipping inactive server ${server.label || server.serverUrl} while notifying ${streamer.user_name}.`);
        continue;
      }

      // Route based on event type
      if (eventType === 'TWITCH_LIVE' && !server.notifyTwitch) {
        Logger.info('MattermostNotifier', `Skipping Twitch notification for ${streamer.user_name} on ${server.label || server.serverUrl}: notifyTwitch is disabled.`);
        continue;
      }
      if (eventType === 'YOUTUBE_VIDEO' && !server.notifyYoutube) {
        Logger.info('MattermostNotifier', `Skipping YouTube notification for ${streamer.user_name} on ${server.label || server.serverUrl}: notifyYoutube is disabled.`);
        continue;
      }

      try {
        const cooldown = cooldownMinutesOverride ?? resolveCooldownMinutes(category, isRecurring);
    
        const shouldNotify = await this.stateRepo.shouldNotify(
          streamer.user_login, 
          'mattermost', 
          server.channelId, 
          cooldown
        );
        Logger.info('MattermostNotifier', `shouldNotify for ${streamer.user_login} on channel ${server.channelId}: ${shouldNotify}`);
    
        if (!shouldNotify) {
          if (process.env.DEBUG === 'true') {
            Logger.debug('MattermostNotifier', `Cooldown active for ${streamer.user_login} on ${server.label || server.serverUrl}; skipping.`);
          }
          continue;
        }
    
        const message = `${envPrefix}${prefix}🔴 **${streamer.user_name}** ${statusText}\n${thumbnail ? `![Stream Thumbnail](${thumbnail})\n` : ''}Title: ${streamer.title || 'No title provided'}\nLink: ${streamer.url || `https://twitch.tv/${streamer.user_login}`}${scheduleText ? `\n\n${scheduleText}` : ''}`;
    
        await withRetry(
          () => axios.post(`${server.serverUrl}/api/v4/posts`, {
            channel_id: server.channelId,
            message: message,
          }, {
            headers: { 'Authorization': `Bearer ${server.botToken}` },
            timeout: 10000 // 10s timeout
          }),
          3,
          1000,
          (err, attempt) => Logger.info('MattermostNotifier', `Retry ${attempt} for ${server.serverUrl} due to: ${err.message}`)
        );
        Logger.info('MattermostNotifier', `Successfully notified ${streamer.user_name} on ${server.label || server.serverUrl} (Channel: ${server.channelId})`);
    
        await this.stateRepo.recordNotification(streamer.user_login, 'mattermost', server.channelId);
        await this.stateRepo.bumpNotificationVolume('mattermost', 'message').catch(() => { /* non-critical */ });
      } catch (error: any) {
        const logKey = `mattermost_error_${server.serverUrl}`;
        if (LogThrottler.shouldLog(logKey)) {
          Logger.error('MattermostNotifier', `Persistent failure for ${server.serverUrl}:`, error.response?.data || error.message);
          Logger.error('MattermostNotifier', `Failed to notify ${streamer.user_name} on ${server.label || server.serverUrl} (Channel: ${server.channelId}): ${error.response?.data || error.message}`);
        }
      }
    }
  }

  /**
   * One combined "just went live" roundup per server (the batching path).
   * Records each streamer per channel so nobody gets both a batch + solo ping.
   */
  async liveBatch(streamers: any[]): Promise<void> {
    if (!streamers?.length) return;
    await this.initializeServers();
    const active = this.servers.filter(s => s.isActive && s.notifyTwitch);
    if (!active.length) return;
    const prefix = getEnvPrefix();
    const lines = [...new Set(streamers.map((s: any) => `🔴 **${s.user_name || s.user_login}** — ${s.title || 'Live now'}\n${s.url || `https://twitch.tv/${s.user_login}`}`))];
    const message = `${prefix}🎉 ${streamers.length} streamers just went live\n\n${lines.join('\n\n')}`.slice(0, 3800);

    for (const server of active) {
      try {
        await withRetry(
          () => axios.post(`${server.serverUrl}/api/v4/posts`, {
            channel_id: server.channelId,
            message,
          }, {
            headers: { 'Authorization': `Bearer ${server.botToken}` },
            timeout: 10000,
          }),
          3,
          1000,
          (err, attempt) => Logger.info('MattermostNotifier', `Live batch retry ${attempt} for ${server.serverUrl}: ${err.message}`),
        );
        for (const s of streamers) {
          await this.stateRepo.recordNotification(s.user_login, 'mattermost', server.channelId);
        }
        await this.stateRepo.bumpNotificationVolume('mattermost', 'message').catch(() => { /* non-critical */ });
        Logger.info('MattermostNotifier', `Live batch (${streamers.length}) sent to ${server.label || server.serverUrl}.`);
      } catch (error: any) {
        Logger.error('MattermostNotifier', `Live batch failed for ${server.serverUrl}:`, error.name === 'AxiosError' ? error.response?.data || error.message : error);
      }
    }
  }

  /**
   * One grouped "still live" recap per server (the recurring path).
   */
  async remindStillLive(streamers: any[], scheduleText = '', tuning: { recurringMinutes: number }): Promise<void> {
    if (!streamers?.length) return;
    await this.initializeServers();
    const active = this.servers.filter(s => s.isActive && s.notifyTwitch);
    if (!active.length) return;
    const prefix = getEnvPrefix();
    const cooldown = tuning.recurringMinutes;

    for (const server of active) {
      const due: any[] = [];
      for (const s of streamers) {
        try {
          if (await this.stateRepo.shouldNotify(s.user_login, 'mattermost', server.channelId, cooldown)) due.push(s);
        } catch { /* keep going */ }
      }
      if (!due.length) continue;
      const lines = [...new Set(due.map((s: any) => `🔴 **${s.user_name || s.user_login}** — ${s.title || 'Live now'}\n${s.url || `https://twitch.tv/${s.user_login}`}`))];
      const message = `${prefix}🔔 Still live (${due.length})\n\n${lines.join('\n\n')}${scheduleText ? `\n\n${String(scheduleText).slice(0, 500)}` : ''}`.slice(0, 3800);
      try {
        await withRetry(
          () => axios.post(`${server.serverUrl}/api/v4/posts`, {
            channel_id: server.channelId,
            message,
          }, {
            headers: { 'Authorization': `Bearer ${server.botToken}` },
            timeout: 10000,
          }),
          3,
          1000,
          (err, attempt) => Logger.info('MattermostNotifier', `Reminder retry ${attempt} for ${server.serverUrl}: ${err.message}`),
        );
        for (const s of due) {
          await this.stateRepo.recordNotification(s.user_login, 'mattermost', server.channelId);
        }
        await this.stateRepo.bumpNotificationVolume('mattermost', 'reminder');
        Logger.info('MattermostNotifier', `Groupped reminder (${due.length}) sent to ${server.label || server.serverUrl}.`);
      } catch (error: any) {
        Logger.error('MattermostNotifier', `Reminder failed for ${server.serverUrl}:`, error.name === 'AxiosError' ? error.response?.data || error.message : error);
      }
    }
  }

  /**
   * Post one message to a specific channel (the collab check / crew notes).
   * Resolves the owning server by exact channel id, else the first active one.
   */
  async postToChannel(channelId: string, message: string): Promise<boolean> {
    await this.initializeServers();
    const server = this.servers.find(s => s.channelId === channelId) || this.servers.find(s => s.isActive);
    if (!server) {
      Logger.warn('MattermostNotifier', `postToChannel: no server for channel ${channelId}.`);
      return false;
    }
    try {
      await withRetry(
        () => axios.post(`${server.serverUrl}/api/v4/posts`, {
          channel_id: server.channelId,
          message: String(message).slice(0, 3800),
        }, {
          headers: { 'Authorization': `Bearer ${server.botToken}` },
          timeout: 10000,
        }),
        3,
        1000,
        (err, attempt) => Logger.info('MattermostNotifier', `postToChannel retry ${attempt}: ${err.message}`),
      );
      await this.stateRepo.bumpNotificationVolume('mattermost', 'crew').catch(() => { /* non-critical */ });
      return true;
    } catch (error: any) {
      Logger.error('MattermostNotifier', `postToChannel failed:`, error.name === 'AxiosError' ? error.response?.data || error.message : error);
      return false;
    }
  }

  /** First active target's channel id (the crew-check fallback). */
  async getFirstActiveChannelId(): Promise<string | null> {
    await this.initializeServers();
    const server = this.servers.find(s => s.isActive);
    return server ? server.channelId : null;
  }

  async broadcast(text: string): Promise<void> {
    // Ensure servers are up-to-date from the database before broadcasting
    await this.initializeServers();    if (this.servers.length === 0) {
      Logger.warn('MattermostNotifier', 'No servers configured for broadcast');
      return;
    }
    
    // Filter active servers first to ensure we are iterating through only enabled ones
    const activeServers = this.servers.filter(s => s.isActive && s.notifyBroadcasts !== false);
    if (activeServers.length === 0) {
      Logger.warn('MattermostNotifier', 'No active servers with broadcasts enabled; skipping broadcast');
      return;
    }
    
    const envPrefix = getEnvPrefix();
    const message = `${envPrefix}📢 **Community Announcement**\n\n${text}`;
    
    for (const server of activeServers) {
      try {
        await withRetry(
          () => axios.post(`${server.serverUrl}/api/v4/posts`, {
            channel_id: server.channelId,
            message: message,
          }, {
            headers: { 'Authorization': `Bearer ${server.botToken}` },
            timeout: 10000
          }),
          3,
          1000,
          (err, attempt) => Logger.info('MattermostNotifier', `Broadcast retry ${attempt} for ${server.serverUrl}: ${err.message}`)
        );
      } catch (error: any) {
        Logger.error('MattermostNotifier', `Broadcast failed for ${server.serverUrl}:`, error);
      }
    }
  }

  /**
   * One daily digest message per integration target (every Mattermost server
   * with `notifyYoutube` enabled receives the same message). `items` is the
   * exact payload buildDigestPayload() produced — at most one newest-unseen
   * video per channel. No per-message cooldown bookkeeping; the "new-only"
   * contract is enforced by last_digest_video_id pointers + consumption.
   */
  async sendYoutubeDigest(items: any[]): Promise<void> {
    if (!items || !items.length) return;
    await this.initializeServers();

    const targets = this.servers.filter(s => s.isActive && s.notifyYoutube);
    if (!targets.length) {
      Logger.info('MattermostNotifier', 'No Mattermost servers with YouTube notifications enabled; skipping digest.');
      return;
    }

    const lines = items.map((i: any) =>
      `- **${i.title || 'Untitled video'}** — ${i.url} (${i.channel_name || i.channel_id})`);
    const envPrefix = getEnvPrefix();
    const message = `${envPrefix}📅 **YouTube Digest**\n${lines.join('\n')}`.slice(0, 4000);

    for (const server of targets) {
      try {
        await withRetry(
          () => axios.post(`${server.serverUrl}/api/v4/posts`, {
            channel_id: server.channelId,
            message: message,
          }, {
            headers: { 'Authorization': `Bearer ${server.botToken}` },
            timeout: 10000
          }),
          3,
          1000,
          (err, attempt) => Logger.info('MattermostNotifier', `Digest retry ${attempt} for ${server.serverUrl}: ${err.message}`)
        );
        Logger.info('MattermostNotifier', `Sent YouTube digest (${items.length} channels) to ${server.label || server.serverUrl}`);
      } catch (error: any) {
        Logger.error('MattermostNotifier', `Digest failed for ${server.serverUrl}:`, error.response?.data || error.message);
      }
    }
  }

  async getActiveTargets() {
    // Ensure servers are up-to-date from the database before returning targets
    await this.initializeServers();
    return this.servers
      .filter(s => s.isActive && s.notifyBroadcasts !== false)
      .map(s => ({
        label: s.label || 'Unnamed Server',
        channelId: s.channelId,
        serverUrl: s.serverUrl
      }));
  }
}