import axios from 'axios';
import { withRetry, LogThrottler } from '../utils/resilience';
import { getEnvPrefix } from '../utils/env';
import { resolveCooldownMinutes, starCount } from '../utils/notification';
import type { CooldownTuning } from '../utils/notification';
import { applyQuietWindow, buildSnapshot, classifyCandidates, parseSnapshot, renderFriendsDigest } from '../utils/friendsDigest';
import { mmAttachments, mmColor, mmField } from '../utils/mattermostAttachments';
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
  /** serverUrl|channelId → resolved team name (permalinks need it; cached 1h). */
  private permalinkTeamCache = new Map<string, { team: string; at: number }>();

  constructor(stateRepo: any) {
    this.stateRepo = stateRepo;
  }

  async initializeServers(): Promise<void> {
    // All Mattermost targets come from the database (managed in the Warden
    // panel). The legacy MATTERMOST_BOTS env fallback has been removed.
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
      }
    } catch (err) {
      Logger.error('MattermostNotifier', `Error loading configs from DB: ${err}`);
    }
  }

  /**
   * Channel picks for one action from the DB ('crew' | 'signup' | 'live' |
   * 'youtube' | 'announcement:<id>'). The action-centric model — a config is a
   * server identity, and actions own their channels — so nothing fans out to
   * every config by default.
   */
  private async actionChannelRows(action: string): Promise<any[]> {
    try {
      return (await this.stateRepo?.getActionChannels?.(action)) || [];
    } catch (err: any) {
      Logger.debug('MattermostNotifier', `actionChannelRows(${action}) failed | Context: ${err?.message || err}`);
      return [];
    }
  }

  /** Turn action rows into postable { server, channelId } pairs (server resolved by url). */
  private async resolveActionTargets(rows: any[]): Promise<Array<{ server: ServerConfig, channelId: string }>> {
    await this.initializeServers();
    const out: Array<{ server: ServerConfig, channelId: string }> = [];
    for (const row of rows || []) {
      const srv = String(row?.server_url || '').trim();
      const channelId = String(row?.channel_id || '').trim();
      if (!srv || !channelId) continue;
      const server = this.servers.find(s => String(s.serverUrl).trim() === srv && s.isActive)
        || this.servers.find(s => String(s.serverUrl).trim() === srv);
      if (!server || !server.botToken) continue;
      out.push({ server, channelId });
    }
    return out;
  }

  /** Post one message to one channel with its server's bot token. */
  private async postRaw(server: ServerConfig, channelId: string, message: string, attachments?: any[]): Promise<boolean> {
    try {
      const payload: any = { channel_id: channelId, message: String(message).slice(0, 4000) };
      if (attachments && attachments.length) payload.props = { attachments };
      await withRetry(
        () => axios.post(`${String(server.serverUrl).replace(/\/$/, '')}/api/v4/posts`, payload, {
          headers: { 'Authorization': `Bearer ${server.botToken}` },
          timeout: 10000, // 10s timeout
        }),
        3,
        1000,
        (err, attempt) => Logger.info('MattermostNotifier', `Retry ${attempt} for ${server.label || server.serverUrl}: ${err.message}`),
      );
      return true;
    } catch (error: any) {
      const logKey = `mm_post_${server.serverUrl}_${channelId}`;
      if (LogThrottler.shouldLog(logKey)) {
        Logger.error('MattermostNotifier', `Post to ${server.label || server.serverUrl} (${channelId}) failed:`, error.name === 'AxiosError' ? error.response?.data || error.message : error);
      }
      return false;
    }
  }

  /**
   * Post one message to every channel assigned to an action (crew / signup /
   * live / youtube / moderation / errors / clips). Returns how many channels accepted it.
   */
  async postToAction(action: string, message: string, attachments?: object[]): Promise<number> {
    const rows = await this.actionChannelRows(action);
    const targets = await this.resolveActionTargets(rows);
    if (!targets.length) {
      Logger.debug('MattermostNotifier', `postToAction(${action}): no channels assigned.`);
      return 0;
    }
    let sent = 0;
    for (const t of targets) {
      if (await this.postRaw(t.server, t.channelId, message, attachments)) sent += 1;
    }
    return sent;
  }

  /**
   * Post a main message to every target of an action, THEN reply to each inside
   * its thread (root_id = the created post) with a second message (the MM
   * threading contract: POST /api/v4/posts + root_id "the post ID to comment on").
   * When `files` are given, each is uploaded to the target channel and attached
   * to the MAIN post via file_ids (renders as real inline images).
   */
  async postToActionThreaded(
    action: string,
    message: string,
    attachments: object[] | undefined,
    replyMessage: string,
    replyAttachments?: object[],
    mgmt?: Record<string, any>,
    files?: Array<{ name: string, buffer: Buffer, contentType: string }>,
  ): Promise<{ sent: number, replies: number, roots: Array<{ server_url: string, channel_id: string, post_id: string }>, uploads: { attempted: number, ok: number, error?: string } }> {
    const rows = await this.actionChannelRows(action);
    const targets = await this.resolveActionTargets(rows);
    if (!targets.length) return { sent: 0, replies: 0, roots: [], uploads: { attempted: 0, ok: 0 } };
    let sent = 0;
    let replies = 0;
    const roots: Array<{ server_url: string, channel_id: string, post_id: string }> = [];
    const uploads: { attempted: number, ok: number, error?: string } = { attempted: files && files.length ? files.length : 0, ok: 0 };
    for (const t of targets) {
      let fileIds: string[] = [];
      if (files && files.length) {
        const up = await this.uploadFiles(t.server, t.channelId, files);
        fileIds = up.ids;
        uploads.ok += up.ids.length;
        if (!uploads.error && up.error) uploads.error = up.error;
      }
      const main = await this.postRawId(t.server, t.channelId, message, attachments, undefined, mgmt, fileIds);
      if (!main) continue;
      sent += 1;
      roots.push({ server_url: String(t.server.serverUrl || ''), channel_id: String(t.channelId || ''), post_id: String(main.id || '') });
      const rep = await this.postRawId(t.server, t.channelId, replyMessage, replyAttachments, main.id);
      if (rep) replies += 1;
    }
    return { sent, replies, roots, uploads };
  }

  /** Reply inside an existing thread (root_id) on a specific server + channel —
   *  used to reflect flag verdicts in their card's thread from the warden UI,
   *  and the trailing "how to act" card on caption threads. */
  async postThreadReply(target: { server_url: string, channel_id: string, post_id: string }, message: string, attachments?: object[]): Promise<boolean> {
    await this.initializeServers();
    const srv = String(target?.server_url || '').trim();
    const server = this.servers.find((s) => String(s.serverUrl).trim() === srv && s.isActive)
      || this.servers.find((s) => String(s.serverUrl).trim() === srv);
    if (!server || !target?.channel_id || !target?.post_id) return false;
    const rep = await this.postRawId(server, String(target.channel_id), String(message).slice(0, 3800), attachments && attachments.length ? attachments : undefined, String(target.post_id));
    return rep != null;
  }

  /** Best-effort shareable permalink for a post: `{server}/{team}/pl/{post}`.
   *  The post payload carries `id` + `channel_id` but NOT the team, so resolve
   *  it via the Channels → Teams APIs (cached per server+channel for 1h). Used
   *  to link fresh rescan/re-caption cards back into the thread that triggered
   *  them, and to link the original thread from the new cards. Null when the
   *  server isn't configured or the lookup fails — callers fall back to text. */
  async permalinkOf(serverUrl: string, channelId: string, postId: string): Promise<string | null> {
    const srv = String(serverUrl || '').trim().replace(/\/+$/, '');
    const ch = String(channelId || '').trim();
    const pid = String(postId || '').trim();
    if (!srv || !ch || !pid) return null;
    await this.initializeServers();
    const server = this.servers.find((s) => String(s.serverUrl).trim() === srv && s.isActive)
      || this.servers.find((s) => String(s.serverUrl).trim() === srv);
    if (!server?.botToken) return null;
    const key = `${srv}|${ch}`;
    const hit = this.permalinkTeamCache.get(key);
    if (hit && Date.now() - hit.at < 60 * 60 * 1000) return `${srv}/${hit.team}/pl/${pid}`;
    try {
      const chan = await axios.get(`${srv}/api/v4/channels/${encodeURIComponent(ch)}`, {
        headers: { Authorization: `Bearer ${server.botToken}` },
        timeout: 8000,
      });
      const teamId = String(chan?.data?.team_id || '').trim();
      const teamRow = teamId
        ? await axios.get(`${srv}/api/v4/teams/${encodeURIComponent(teamId)}`, {
            headers: { Authorization: `Bearer ${server.botToken}` },
            timeout: 8000,
          })
        : null;
      const team = String(teamRow?.data?.name || '').trim();
      if (!team) return null;
      this.permalinkTeamCache.set(key, { team, at: Date.now() });
      return `${srv}/${team}/pl/${pid}`;
    } catch {
      return null;
    }
  }

  /** Upload image files to a channel's file store and return their file ids
   *  (MM REST POST /api/v4/files?channel_id=…). The card then references them
   *  via file_ids so they render as real inline images. Best-effort: on
   *  failure returns ids:[] + the error so callers can surface it (thread
   *  note + the errors channel) instead of silently dropping the images. */
  private async uploadFiles(server: ServerConfig, channelId: string, files: Array<{ name: string, buffer: Buffer, contentType: string }>): Promise<{ ids: string[], error?: string }> {
    if (!server?.botToken || !files || !files.length) return { ids: [] };
    try {
      const form = new FormData();
      for (const f of files.slice(0, 3)) {
        if (!f || !f.buffer || !f.buffer.length) continue;
        // Copy into a clean Uint8Array<ArrayBuffer> (Blob rejects Buffer's
        // ArrayBufferLike directly under modern TS lib types).
        const bytes = new Uint8Array(f.buffer.byteLength);
        bytes.set(f.buffer);
        form.append('files', new Blob([bytes], { type: f.contentType || 'image/png' }), String(f.name || 'frame.png'));
      }
      const res = await withRetry(
        () => axios.post(
          `${String(server.serverUrl).replace(/\/$/, '')}/api/v4/files?channel_id=${encodeURIComponent(channelId)}`,
          form,
          {
            headers: { 'Authorization': `Bearer ${server.botToken}` },
            timeout: 20000,
            maxBodyLength: 20 * 1024 * 1024,
          },
        ),
        2,
        1000,
        (err, attempt) => Logger.info('MattermostNotifier', `File upload retry ${attempt} for ${server.label || server.serverUrl}: ${err.message}`),
      );
      const infos = (res?.data && Array.isArray(res.data.file_infos)) ? res.data.file_infos : [];
      return { ids: infos.map((fi: any) => String(fi?.id || '')).filter(Boolean) };
    } catch (error: any) {
      const logKey = `mm_upload_${server.serverUrl}_${channelId}`;
      const status = error?.response?.status;
      const hint = status === 403
        ? ' — the bot token lacks file-upload permission or isn\'t a member of this channel (System Console → Bot accounts / channel membership). The card posts without the images (they stay in the Saved-frames UI).'
        : '';
      const detail = `${error?.response?.data?.message || error.message}${hint}`;
      if (LogThrottler.shouldLog(logKey)) {
        Logger.error('MattermostNotifier', `File upload to ${server.label || server.serverUrl} (${channelId}) failed:`, detail);
      }
      return { ids: [], error: `${status ? `HTTP ${status} — ` : ''}${detail}`.slice(0, 400) };
    }
  }

  /** Like postRaw but returns the created post id (needed for threaded replies).
   *  `fileIds` attaches previously-uploaded files to the post (renders inline). */
  private async postRawId(server: ServerConfig, channelId: string, message: string, attachments?: any[], rootId?: string, mgmt?: Record<string, any>, fileIds?: string[]): Promise<{ id: string } | null> {
    try {
      const payload: any = { channel_id: channelId, message: String(message).slice(0, 4000) };
      if (attachments && attachments.length) payload.props = { attachments };
      if (mgmt) payload.props = { ...(payload.props || {}), mgmt };
      if (fileIds && fileIds.length) payload.file_ids = fileIds;
      if (rootId) payload.root_id = String(rootId); // thread reply contract
      const res = await withRetry(
        () => axios.post(`${String(server.serverUrl).replace(/\/$/, '')}/api/v4/posts`, payload, {
          headers: { 'Authorization': `Bearer ${server.botToken}` },
          timeout: 10000,
        }),
        3,
        1000,
        (err, attempt) => Logger.info('MattermostNotifier', `Retry ${attempt} for ${server.label || server.serverUrl}: ${err.message}`),
      );
      const id = String(res?.data?.id || '');
      return id ? { id } : null;
    } catch (error: any) {
      const logKey = `mm_postid_${server.serverUrl}_${channelId}${rootId ? '_reply' : ''}`;
      if (LogThrottler.shouldLog(logKey)) {
        Logger.error('MattermostNotifier', `Post${rootId ? ' reply' : ''} to ${server.label || server.serverUrl} (${channelId}) failed:`, error.response?.data || error.message);
      }
      return null;
    }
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

    /**
     * Every channel the 'live' action currently points at. runCheck uses it
     * for per-target first pings so a channel added mid-stream still gets the
     * "now LIVE!" for streams already underway.
     */
    async getActiveLiveTargetIds(): Promise<string[]> {
      const rows = await this.actionChannelRows('live');
      const targets = await this.resolveActionTargets(rows);
      return [...new Set(targets.map((t) => t.channelId))];
    }

    async notify(streamer: any, isRecurring: boolean = false, scheduleText: string = '', eventType: 'TWITCH_LIVE' | 'YOUTUBE_VIDEO' = 'TWITCH_LIVE', category?: string | null, cooldownMinutesOverride?: number | null, targetFilter?: Set<string> | null): Promise<void> {
      // Action-centric: TWITCH_LIVE posts to the 'live' channels, YOUTUBE_VIDEO
      // to the 'youtube' channels. A config is a server identity — no fan-out
      // to every config by default.
      const action = eventType === 'YOUTUBE_VIDEO' ? 'youtube' : 'live';
      const targets = await this.resolveActionTargets(await this.actionChannelRows(action));
      if (!targets.length) {
        Logger.info('MattermostNotifier', `notify skipped for ${streamer.user_name}: no channels assigned to action "${action}".`);
        return;
      }
      Logger.info('MattermostNotifier', `notify called for ${streamer.user_name} → ${targets.length} channel(s) on action "${action}".`);

    const statusText = isRecurring ? 'is STILL LIVE!' : 'is now LIVE!';
    const prefix = isRecurring ? '🔔 *Reminder:* ' : '';
    const envPrefix = getEnvPrefix();
    
    const thumbnail = streamer.thumbnail_url 
      ? streamer.thumbnail_url.replace('{width}', '400').replace('{height}', '225') 
      : '';
    
    for (const { server, channelId } of targets) {
      try {
        // Per-target first ping: only announce on channels the caller picked.
        if (targetFilter && !targetFilter.has(channelId)) {
          Logger.info('MattermostNotifier', `Skipping ${channelId} for ${streamer.user_name}: not in the first-ping target filter.`);
          continue;
        }
        const cooldown = cooldownMinutesOverride ?? resolveCooldownMinutes(category, isRecurring);
    
        const shouldNotify = await this.stateRepo.shouldNotify(
          streamer.user_login, 
          'mattermost', 
          channelId, 
          cooldown
        );
        Logger.info('MattermostNotifier', `shouldNotify for ${streamer.user_login} on channel ${channelId}: ${shouldNotify}`);
    
        if (!shouldNotify) {
          if (process.env.DEBUG === 'true') {
            Logger.debug('MattermostNotifier', `Cooldown active for ${streamer.user_login} on ${server.label || server.serverUrl}; skipping.`);
          }
          continue;
        }
    
        const message = `${envPrefix}${prefix}🔴 **${streamer.user_name}** ${statusText}${thumbnail ? `\n![Stream Thumbnail](${thumbnail})` : ''}`;
        const scheduleBlock = String(scheduleText || '').trim();
        const attachments = mmAttachments({
          color: mmColor(isRecurring ? 'amber' : 'red'),
          title: `${streamer.user_name} ${statusText}`,
          ...(scheduleBlock ? { text: scheduleBlock } : {}),
          fields: [
            mmField('Stream', streamer.url || `https://twitch.tv/${streamer.user_login}`, false),
            mmField('Title', streamer.title || 'No title provided', false),
          ],
        });

        const ok = await this.postRaw(server, channelId, message, attachments);
        if (!ok) continue;
        Logger.info('MattermostNotifier', `Successfully notified ${streamer.user_name} on ${server.label || server.serverUrl} (Channel: ${channelId})`);
    
        await this.stateRepo.recordNotification(streamer.user_login, 'mattermost', channelId);
        // Remember that THIS channel announced the go-live, so the change-driven
        // friends digest keeps it out of "NOW LIVE" within the quiet window.
        if (eventType === 'TWITCH_LIVE') {
          await this.stateRepo.recordGoLivePing?.(streamer.user_login, 'mattermost', channelId).catch(() => { /* non-critical */ });
        }
        await this.stateRepo.bumpNotificationVolume('mattermost', 'message').catch(() => { /* non-critical */ });
      } catch (error: any) {
        const logKey = `mattermost_error_${server.serverUrl}`;
        if (LogThrottler.shouldLog(logKey)) {
          Logger.error('MattermostNotifier', `Persistent failure for ${server.serverUrl}:`, error.response?.data || error.message);
          Logger.error('MattermostNotifier', `Failed to notify ${streamer.user_name} on ${server.label || server.serverUrl} (Channel: ${channelId}): ${error.response?.data || error.message}`);
        }
      }
    }
  }

  /**
   * One combined "just went live" roundup (the batching path) to every channel
   * assigned to the 'live' action. Records each streamer per channel so nobody
   * gets both a batch + solo ping.
   */
  async liveBatch(streamers: any[]): Promise<void> {
    if (!streamers?.length) return;
    const targets = await this.resolveActionTargets(await this.actionChannelRows('live'));
    if (!targets.length) {
      Logger.info('MattermostNotifier', 'Live batch skipped: no channels assigned to action "live".');
      return;
    }
    const prefix = getEnvPrefix();
    const lines = [...new Set(streamers.map((s: any) => `🔴 **${s.user_name || s.user_login}** — ${s.title || 'Live now'}`))];
    const links = [...new Set(streamers.map((s: any) => `${s.url || `https://twitch.tv/${s.user_login || s.user_name}`}`))];
    const message = `${prefix}🎉 ${starCount(streamers.length)} streamers just went live`;
    const attachments = mmAttachments({
      color: mmColor('red'),
      title: `${starCount(streamers.length)} streamers just went live`,
      text: `${lines.join('\n')}${links.length ? `\n\n${links.join('\n')}` : ''}`.slice(0, 3800),
    });

    for (const { server, channelId } of targets) {
      const ok = await this.postRaw(server, channelId, message, attachments);
      if (!ok) continue;
      for (const s of streamers) {
        await this.stateRepo.recordNotification(s.user_login, 'mattermost', channelId);
        // Quiet-window bookkeeping: this channel just announced the roundup, so
        // the friends digest must not re-announce these streamers as news.
        await this.stateRepo.recordGoLivePing?.(s.user_login, 'mattermost', channelId).catch(() => { /* non-critical */ });
      }
      await this.stateRepo.bumpNotificationVolume('mattermost', 'message').catch(() => { /* non-critical */ });
      Logger.info('MattermostNotifier', `Live batch (${streamers.length}) sent to ${server.label || server.serverUrl}.`);
    }
  }

  /**
   * SUPERSEDED by the channel-owned digests (remindFriendsDigest / remind247) —
   * runCheck no longer dispatches this per-streamer-due recap. Kept only for
   * the current tests / as a revert path.
   *
   * One grouped "still live" recap per assigned 'live' channel.
   */
  async remindStillLive(streamers: any[], scheduleText = '', tuning: CooldownTuning): Promise<void> {
    if (!streamers?.length) return;
    const targets = await this.resolveActionTargets(await this.actionChannelRows('live'));
    if (!targets.length) {
      Logger.info('MattermostNotifier', 'Still-live recap skipped: no channels assigned to action "live".');
      return;
    }
    const prefix = getEnvPrefix();

    for (const { server, channelId } of targets) {
      const due: any[] = [];
      for (const s of streamers) {
        try {
          // 24/7 streams obey alwaysOnMinutes (default once per 24h);
          // everyone else uses the recurring interval.
          const cooldown = resolveCooldownMinutes(s.category, true, tuning);
          if (await this.stateRepo.shouldNotify(s.user_login, 'mattermost', channelId, cooldown)) due.push(s);
        } catch { /* keep going */ }
      }
      if (!due.length) continue;
      const lines = [...new Set(due.map((s: any) => `🔴 **${s.user_name || s.user_login}** — ${s.title || 'Live now'}`))];
      const message = `${prefix}🔔 Still live ${starCount(due.length)}`;
      const attachments = mmAttachments({
        color: mmColor('amber'),
        title: `Still live ${starCount(due.length)}`,
        text: `${lines.join('\n')}${scheduleText ? `\n\n${String(scheduleText).slice(0, 500)}` : ''}`.slice(0, 3800),
      });
      const ok = await this.postRaw(server, channelId, message, attachments);
      if (!ok) continue;
      for (const s of due) {
        await this.stateRepo.recordNotification(s.user_login, 'mattermost', channelId);
      }
      await this.stateRepo.bumpNotificationVolume('mattermost', 'reminder');
      Logger.info('MattermostNotifier', `Groupped reminder (${due.length}) sent to ${server.label || server.serverUrl}.`);
    }
  }

  /**
   * One grouped recap per assigned 'live' channel — shared by the daily 24/7
   * recap (kind '247') and the channel-owned friends digest (kind 'friends'):
   * EVERY streamer passed is listed together (★ N = the whole list). The
   * CHANNEL owns the cadence via per-target `recap_state`, so per-streamer
   * cooldowns don't apply and a stream that never obtained a platform record
   * still appears. Records each streamer per channel.
   */
  private async sendGroupedRecap(streamers: any[], scheduleText: string, kind: string, windowMinutes: number, label: string): Promise<void> {
    if (!streamers?.length) return;
    const targets = await this.resolveActionTargets(await this.actionChannelRows('live'));
    if (!targets.length) {
      Logger.info('MattermostNotifier', `${label} skipped: no channels assigned to action "live".`);
      return;
    }
    const prefix = getEnvPrefix();
    const windowMs = Math.max(15, Math.round(Number(windowMinutes) || 0)) * 60000;

    for (const { server, channelId } of targets) {
      try {
        const last = await this.stateRepo.getRecapLastSent?.('mattermost', channelId, kind);
        if (last && Number.isFinite(new Date(last).getTime()) && Date.now() - new Date(last).getTime() < windowMs) {
          if (process.env.DEBUG === 'true') {
            Logger.debug('MattermostNotifier', `${label} skipped for ${channelId} — within the recap window.`);
          }
          continue;
        }
        const lines = [...new Set(streamers.map((s: any) => `🔴 **${s.user_name || s.user_login}** — ${s.title || 'Live now'}`))];
        const links = [...new Set(streamers.map((s: any) => `${s.url || `https://twitch.tv/${s.user_login || s.user_name}`}`))];
        const message = `${prefix}🔔 Still live ${starCount(streamers.length)}`;
        const attachments = mmAttachments({
          color: mmColor('amber'),
          title: `Still live ${starCount(streamers.length)}`,
          text: `${lines.join('\n')}${links.length ? `\n\n${links.join('\n')}` : ''}${scheduleText ? `\n\n${String(scheduleText).slice(0, 500)}` : ''}`.slice(0, 3800),
        });
        const ok = await this.postRaw(server, channelId, message, attachments);
        if (!ok) continue;
        await this.stateRepo.setRecapLastSent?.('mattermost', channelId, kind);
        for (const s of streamers) {
          await this.stateRepo.recordNotification(s.user_login, 'mattermost', channelId);
        }
        await this.stateRepo.bumpNotificationVolume('mattermost', 'reminder');
        Logger.info('MattermostNotifier', `${label} (${streamers.length}) sent to ${server.label || server.serverUrl}.`);
      } catch (error: any) {
        Logger.error('MattermostNotifier', `${label} failed for ${server.label || server.serverUrl} (${channelId}):`, error);
      }
    }
  }

  /** One daily recap per channel (kind '247') listing EVERY live 24/7 streamer. */
  async remind247(streamers: any[], scheduleText = '', tuning: CooldownTuning): Promise<void> {
    const windowMinutes = Math.max(30, Math.round(Number(tuning?.alwaysOnMinutes) || 0)) || 1440;
    await this.sendGroupedRecap(streamers, scheduleText, '247', windowMinutes, '24/7 daily recap');
  }

  /**
   * Channel-owned friends digest — one grouped message per 'live' channel,
   * CHANGE-DRIVEN: fires only when the live set has news (a new go-live, or a
   * title/game change) and the target's floor elapsed, or when the heartbeat
   * caught up (daily "who's still on" even with no news). EVERY currently-live
   * non-24/7 streamer is listed split into 🔥 NOW LIVE / 🔄 CHANGED / ⏳ STILL
   * LIVE sections with a "live for Xh Ym" duration on every line. Against the
   * legacy timer: identical repeats are impossible, and a streamer whose
   * go-live THIS channel announced within the quiet window lands in STILL LIVE
   * (not NOW LIVE) so roundup + digest never double-announce the same person.
   */
  async remindFriendsDigest(streamers: any[], scheduleText = '', tuning: any): Promise<void> {
    await this.sendFriendsDigest(streamers, scheduleText, tuning);
  }

  private async sendFriendsDigest(streamers: any[], scheduleText = '', tuning: any): Promise<void> {
    if (!streamers?.length) return;
    const targets = await this.resolveActionTargets(await this.actionChannelRows('live'));
    if (!targets.length) {
      Logger.info('MattermostNotifier', 'Friends digest skipped: no channels assigned to action "live".');
      return;
    }
    const prefix = getEnvPrefix();
    const floorMs = (Math.max(15, Math.round(Number(tuning?.friendsDigestMinutes) || 0)) || 60) * 60000;
    const heartbeatMs = (Math.max(60, Math.round(Number(tuning?.friendsDigestHeartbeatMinutes) || 0)) || 1440) * 60000;
    const quietMs = (Math.max(0, Math.round(Number(tuning?.friendsDigestQuietMinutes) || 0))) * 60000;

    const digestStreamers = (streamers || []).map((s: any) => ({
      username: String(s?.user_login || s?.user_name || ''),
      user_name: String(s?.user_name || s?.user_login || ''),
      title: String(s?.title || ''),
      game: String(s?.game || s?.game_name || ''),
      startedAt: String(s?.started_at || s?.startedAt || ''),
      url: String(s?.url || ''),
    }));
    const snapshotNow = JSON.stringify(buildSnapshot(digestStreamers));

    for (const { server, channelId } of targets) {
      try {
        const state = (await this.stateRepo.getRecapState?.('mattermost', channelId, 'friends')) || {};
        const lastSentAt: string | null = state?.lastSentAt || null;
        let classified = classifyCandidates(digestStreamers, parseSnapshot(state?.lastSnapshot || null));

        // Quiet window: a streamer whose go-live this channel announced
        // recently drops from "news" to "still live".
        if (quietMs > 0) {
          const quiet: string[] = [];
          for (const c of classified) {
            if (c.kind !== 'new') continue;
            const pingAt = await this.stateRepo.getGoLivePing?.(c.streamer.username, 'mattermost', channelId);
            if (pingAt && Number.isFinite(new Date(pingAt).getTime()) && Date.now() - new Date(pingAt).getTime() < quietMs) {
              quiet.push(c.streamer.username);
            }
          }
          if (quiet.length) classified = applyQuietWindow(classified, quiet);
        }

        const { hasNews, description } = renderFriendsDigest(classified, Date.now(), scheduleText);
        const lastTs = lastSentAt ? new Date(lastSentAt).getTime() : NaN;
        const age = Number.isFinite(lastTs) ? Date.now() - lastTs : Infinity;
        const due = (hasNews && age >= floorMs) || (!hasNews && age >= heartbeatMs);
        if (!due) {
          if (process.env.DEBUG === 'true') {
            Logger.debug('MattermostNotifier', `Friends digest skipped for ${channelId} | Context: { hasNews: ${hasNews}, ageMin: ${Math.round(age / 60000)} }`);
          }
          continue;
        }

        const headline = `Friends live ${starCount(streamers.length)}`;
        const message = `${prefix}🔔 ${headline}`;
        const attachments = mmAttachments({ color: mmColor('amber'), title: headline, text: description });
        const ok = await this.postRaw(server, channelId, message, attachments);
        if (!ok) continue;
        await this.stateRepo.saveRecap?.('mattermost', channelId, 'friends', snapshotNow);
        for (const s of streamers) {
          await this.stateRepo.recordNotification(String(s?.user_login || ''), 'mattermost', channelId);
        }
        await this.stateRepo.bumpNotificationVolume('mattermost', 'reminder');
        Logger.info('MattermostNotifier', `Friends digest (${streamers.length}) sent to ${server.label || server.serverUrl}.`);
      } catch (error: any) {
        Logger.error('MattermostNotifier', `Friends digest failed for ${server.label || server.serverUrl} (${channelId}):`, error);
      }
    }
  }

  /**
   * Post one message to a specific channel (the collab check / crew notes).
   * Resolves the owning server by exact channel id, else the first active one.
   */
  async postToChannel(channelId: string, message: string, attachments?: any[]): Promise<boolean> {
    await this.initializeServers();
    const server = this.servers.find(s => s.channelId === channelId) || this.servers.find(s => s.isActive);
    if (!server) {
      Logger.warn('MattermostNotifier', `postToChannel: no server for channel ${channelId}.`);
      return false;
    }
    try {
      const payload: any = { channel_id: server.channelId, message: String(message).slice(0, 3800) };
      if (attachments && attachments.length) payload.props = { attachments };
      await withRetry(
        () => axios.post(`${server.serverUrl}/api/v4/posts`, payload, {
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

  /**
   * Post one message to a specific server + channel (the crew-check path).
   * Resolves the bot token by server url — the action-centric equivalent of
   * postToChannel, used by the 'crew' action row.
   */
  async postToChannelByServer(serverUrl: string, channelId: string, message: string, attachments?: any[]): Promise<boolean> {
    await this.initializeServers();
    const srv = String(serverUrl || '').trim();
    const server = this.servers.find(s => String(s.serverUrl).trim() === srv && s.isActive)
      || this.servers.find(s => String(s.serverUrl).trim() === srv);
    if (!server || !server.botToken) {
      Logger.warn('MattermostNotifier', `postToChannelByServer: no bot config for server ${srv}.`);
      return false;
    }
    return this.postRaw(server, String(channelId || ''), message, attachments);
  }

  /**
   * Post a community announcement. When `targets` is given ({server_url,
   * channel_id} pairs — the per-announcement picks), the message goes ONLY to
   * those channels; an empty list sends nowhere. Nothing fans out to every
   * config by default.
   */
  async broadcast(text: string, targets?: Array<{ server_url: string, channel_id: string }>): Promise<void> {
    const envPrefix = getEnvPrefix();
    const message = `${envPrefix}📢 **Community Announcement**`;
    const attachments = mmAttachments({
      color: mmColor('purple'),
      title: 'Community Announcement',
      text: String(text || ''),
    });
    await this.initializeServers();

    const picks = (targets || [])
      .filter((t: any) => t && String(t?.server_url || '').trim() && String(t?.channel_id || '').trim())
      .map((t: any) => ({ serverUrl: String(t.server_url).trim(), channelId: String(t.channel_id).trim() }));

    if (!picks.length) {
      Logger.info('MattermostNotifier', 'Broadcast skipped: no Mattermost channels selected for this announcement.');
      return;
    }

    for (const t of picks) {
      const server = this.servers.find(s => String(s.serverUrl).trim() === t.serverUrl && s.isActive)
        || this.servers.find(s => String(s.serverUrl).trim() === t.serverUrl);
      if (!server || !server.botToken) {
        Logger.warn('MattermostNotifier', `Broadcast target ${t.serverUrl} has no bot config; skipping.`);
        continue;
      }
      await this.postRaw(server, t.channelId, message, attachments);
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
    const targets = await this.resolveActionTargets(await this.actionChannelRows('youtube'));
    if (!targets.length) {
      Logger.info('MattermostNotifier', 'No channels assigned to the "youtube" action; skipping digest.');
      return;
    }

    const lines = items.map((i: any) =>
      `- **${i.title || 'Untitled video'}** — ${i.url} (${i.channel_name || i.channel_id})`);
    const envPrefix = getEnvPrefix();
    const message = `${envPrefix}📅 **YouTube Digest**`;
    const attachments = mmAttachments({
      color: mmColor('blue'),
      title: 'YouTube Digest',
      text: lines.join('\n').slice(0, 3980),
    });

    for (const { server, channelId } of targets) {
      const ok = await this.postRaw(server, channelId, message, attachments);
      if (ok) Logger.info('MattermostNotifier', `Sent YouTube digest (${items.length} channels) to ${server.label || server.serverUrl}`);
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