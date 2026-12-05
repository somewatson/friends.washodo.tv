import express from 'express';
import bodyParser from 'body-parser';
import { TwitchClient } from '../clients/twitch.client';
import { Logger } from '../services/logger.service';
import { UmamiAnalytics } from '../services/umami.service';
import dotenv from 'dotenv';
import axios from 'axios';
import { buildLiveMessage, buildStatusMessage, buildStreamersMessage, buildUptimeMessage } from '../utils/streamerList';
import { Smalltalk, loadChatConfig } from '../utils/smalltalk';
import { YouTubeStateRepository } from '../youtubeStateRepository';
import { EMPTY_DIGEST_MESSAGE, buildDigestChatMessage } from '../utils/digestMessage';

dotenv.config();

interface ServerConfig {
  webhookToken: string;
  serverUrl: string;
  botToken: string;
}

export class InteractiveReceiver {
  private app: express.Application;
  private twitchClient: TwitchClient;
  private stateRepo: any;
  private servers: Map<string, ServerConfig> = new Map();
  private smalltalk = new Smalltalk();
  private ytRepo: YouTubeStateRepository | null = null;

  constructor(twitchClient: TwitchClient, stateRepo: any) {
    this.app = express();
    this.twitchClient = twitchClient;
    this.stateRepo = stateRepo;
    
    this.app.use(bodyParser.urlencoded({ extended: true }));
    this.app.use(express.json());

    this.initializeServers().catch(err => Logger.error('Receiver', `Initialization failed: ${err}`));
    this.setupRoutes();
  }

  private async initializeServers(): Promise<void> {
    // 1. Try loading from Database (Preferred)
    try {
      const dbConfigs = await this.stateRepo.getMattermostConfigs();
      if (dbConfigs && dbConfigs.length > 0) {
        dbConfigs.forEach((cfg: any) => {
          const key = `${cfg.webhook_token}:${cfg.channel_id}`;
          this.servers.set(key, { 
            webhookToken: cfg.webhook_token, 
            serverUrl: cfg.server_url, 
            botToken: cfg.bot_token 
          });
          Logger.info('Receiver', `Configured server from DB: ${cfg.server_url} (Channel: ${cfg.channel_id})`);
        });
        return;
      }
    } catch (err) {
      Logger.error('Receiver', `Error loading configs from DB: ${err}`);
    }

    // 2. Fallback to Environment Variable
    const botsEnv = process.env.MATTERMOST_BOTS || '';
    const serverStrings = botsEnv.split(',').filter(Boolean);
    
    serverStrings.forEach(str => {
      const [webhookToken, serverUrl, botToken] = str.split('|');
      if (webhookToken && serverUrl && botToken) {
        this.servers.set(webhookToken, { webhookToken, serverUrl, botToken });
        Logger.info('Receiver', `Configured server from env: ${serverUrl}`);
      } else {
        Logger.warn('Receiver', `Invalid server config found in env: ${str}`);
      }
    });
  }

  private setupRoutes(): void {
    this.app.post('/mattermost/webhook', async (req, res) => {
      const { token, text, channel_id, root_id, user_name } = req.body as any;

      // Log every incoming webhook up front (token masked) so we can tell whether
      // Mattermost is even reaching the app, and whether the server matched, before
      // the auth check below decides the outcome.
      const maskedToken = token ? `${String(token).slice(0, 4)}…` : '(none)';
      const serverConfig = this.servers.get(`${token}:${channel_id}`) || this.servers.get(token);
      Logger.info('Webhook', `Incoming Mattermost webhook from ${user_name || 'unknown'} | Context: { channel: ${channel_id}, token: ${maskedToken}, serverMatched: ${!!serverConfig} }`);

      if (!serverConfig) {
        Logger.error('Security', `Unauthorized webhook attempt from ${req.ip} with token ${token} for channel ${channel_id}`);
        return res.status(401).send('Unauthorized');
      }

      Logger.info('Webhook', `Received message from ${user_name} on ${serverConfig.serverUrl}: ${text}`);
      
      // Log the chat event and track in Umami
      await Logger.info('MATTERMOST_CHAT', `Message from ${user_name} on ${serverConfig.serverUrl}: ${text}`);
      UmamiAnalytics.trackEvent('Mattermost Chat', { user: user_name, server: serverConfig.serverUrl }, { url: '/mattermost/chat' })
        .catch(err => Logger.error('Umami', `Tracking failed for ${user_name}: ${err.message}`));

      try {
        const command = await this.handleCommand(text, channel_id, serverConfig, root_id);
        // Persist the interaction for the Mattermost Logs admin page. Failures to
        // persist must never break the webhook response or the command reply.
        if (this.stateRepo?.saveMattermostLog) {
          await this.stateRepo.saveMattermostLog({
            username: user_name || 'unknown',
            server_url: serverConfig.serverUrl,
            channel_id,
            content: text,
            command,
          }).catch((err: any) => Logger.error('Receiver', `Failed to persist Mattermost log: ${err.message}`));
        }
        res.status(200).send('OK');
      } catch (error) {
        Logger.error('Receiver', 'Error handling command:', error);
        res.status(500).send('Internal Server Error');
      }
    });
  }

  private async handleCommand(text: string, channelId: string, serverConfig: ServerConfig, rootId?: string): Promise<string | null> {
    const trimmedText = text.trim();
    if (!trimmedText) return null;

    // Truth-confirming logic: Check for "true" and "?" (case-insensitive)
    const lowerText = trimmedText.toLowerCase();
    if (lowerText.includes('true') && lowerText.includes('?')) {
      await this.sendResponse(channelId, 'Of course, that sounds about right!', serverConfig, rootId, false);
      return null;
    }

    const parts = trimmedText.split(/\s+/);
    const lowerParts = parts.map(p => p.toLowerCase());

    // Friendly chat-back for short greetings/pleasantries (scope 'any' only —
    // Mattermost outgoing-webhooks don't expose mention data reliably, so we
    // never guess from text). Respects /warden/bot chat-rule settings.
    try {
      const chatConfig = await loadChatConfig(this.stateRepo);
      this.smalltalk.configure(chatConfig);
      if (chatConfig.enabled && chatConfig.scope === 'any') {
        const chat = this.smalltalk.maybeReply(trimmedText, channelId);
        if (chat) {
          await this.sendResponse(channelId, chat, serverConfig, rootId, false);
          return 'chat';
        }
      }
    } catch (error: any) {
      Logger.debug('Receiver', `Chat-back skipped: ${error.message}`);
    }

    // 1. Define recognized command keywords (without prefix)
    const commandKeywords = ['help', 'status', 'streamers', 'live', 'check', 'uptime', 'schedule', 'digest', 'support', 'privacy'];
    
    // 2. Verify if the bot was actually triggered (starts with !)
    // Note: Mattermost webhooks don't give us a "mentions" list like Discord, 
    // so we only trigger on '!' to avoid responding to random @mentions.
    const hasTrigger = parts.some(p => p.startsWith('!'));
    if (!hasTrigger) return null;

    // 3. Find the first word that matches a known command (with or without !)
    let commandIndex = -1;
    let matchedKeyword = '';

    for (let i = 0; i < lowerParts.length; i++) {
      const word = lowerParts[i];
      if (!word) continue;
      const cleanWord = word.startsWith('!') ? word.slice(1) : word;
      
      if (commandKeywords.includes(cleanWord)) {
        commandIndex = i;
        matchedKeyword = cleanWord;
        break;
      }
    }

    if (commandIndex === -1) {
      // No recognized command found, but triggered with !
      if (parts[0]?.startsWith('!')) {
        await this.sendResponse(channelId, `I heard you mention me, but I don't recognize a command. Try \`!help\`.`, serverConfig, rootId, false);
      }
      return null;
    }

    // 4. Determine the final command string and arguments
    const command = `!${matchedKeyword}`;
    const args = parts.slice(commandIndex + 1);

    if (command === '!help') {
      await this.sendResponse(channelId, '🤖 **Bot Help Menu**\n- `!status`: Bot health + tracking summary\n- `!streamers`: Show all tracked streamers and their status\n- `!live`: Who is live right now\n- `!check <username>`: Check a specific streamer\n- `!uptime <username>`: How long a streamer has been live\n- `!schedule`: View the current stream schedule\n- `!digest`: Show the most recent YouTube digest\n- `!support`: Support Washodo on Ko-fi\n- `!privacy`: Bot privacy policy & terms\n- `!help`: Show this menu', serverConfig, rootId, true);
    } else if (command === '!privacy') {
      const site = process.env.BASE_URL || 'https://friends.washodo.tv';
      await this.sendResponse(channelId, `🔒 **Privacy & Terms**\n• Privacy Policy: ${site}/privacy\n• Terms of Service: ${site}/terms\n\nWashodo Ward only stores what it needs to run — server/channel configuration and logs of bot-directed commands. General conversation is never read or stored.`, serverConfig, rootId, true);
    } else if (command === '!support') {
      await this.sendResponse(channelId, '💜 **Support Washodo** — thank you! ☕\nKo-fi tips go straight to the art, editing, and the hours that never make it into a stream.\n\n☕ Tip or become a member: https://ko-fi.com/washodo\n\nNo pressure — your chats and views already mean a lot.', serverConfig, rootId, true);
    } else if (command === '!status') {
      const statusMessage = await buildStatusMessage(this.stateRepo, this.twitchClient);
      await this.sendResponse(channelId, statusMessage, serverConfig, rootId, true);
    } else if (command === '!schedule') {
      const schedule = process.env.BOT_SCHEDULE_TEXT || 'No schedule configured.';
      await this.sendResponse(channelId, `📅 **Current Schedule**\n${schedule}`, serverConfig, rootId, false);
    } else if (command === '!digest') {
      await this.handleDigest(channelId, serverConfig, rootId);
    } else if (command === '!streamers') {
      await this.handleListStreamers(channelId, serverConfig, rootId);
    } else if (command === '!live') {
      await this.handleListLive(channelId, serverConfig, rootId);
    } else if (command === '!check') {
      if (args.length === 0) {
        await this.sendResponse(channelId, '❌ Please provide a username. Usage: `!check <username>`', serverConfig, rootId, false);
        return matchedKeyword;
      }
      await this.handleCheckStreamer(args[0] || '', channelId, serverConfig, rootId);
    } else if (command === '!uptime') {
      if (args.length === 0) {
        await this.sendResponse(channelId, '❌ Please provide a username. Usage: `!uptime <username>`', serverConfig, rootId, false);
        return matchedKeyword;
      }
      await this.handleCheckUptime(args[0] || '', channelId, serverConfig, rootId);
    }

    return matchedKeyword || null;
  }

  private async handleListStreamers(channelId: string, serverConfig: ServerConfig, rootId?: string): Promise<void> {
    if (!this.stateRepo) {
      await this.sendResponse(channelId, '❌ Database repository not initialized.', serverConfig, rootId, false);
      return;
    }

    try {
      const message = await buildStreamersMessage(this.stateRepo, this.twitchClient);
      if (message === null) {
        await this.sendResponse(channelId, 'No streamers are currently being tracked.', serverConfig, rootId, false);
        return;
      }
      await this.sendResponse(channelId, message, serverConfig, rootId, true);
    } catch (error) {
      Logger.error('Receiver', 'Error listing streamers:', error);
      await this.sendResponse(channelId, '❌ Error fetching streamer statuses.', serverConfig, rootId, false);
    }
  }

  private async handleListLive(channelId: string, serverConfig: ServerConfig, rootId?: string): Promise<void> {
    if (!this.stateRepo) {
      await this.sendResponse(channelId, '❌ Database repository not initialized.', serverConfig, rootId, false);
      return;
    }

    try {
      const message = await buildLiveMessage(this.stateRepo, this.twitchClient);
      if (message === null) {
        await this.sendResponse(channelId, '💤 Nobody is live right now.', serverConfig, rootId, false);
        return;
      }
      await this.sendResponse(channelId, message, serverConfig, rootId, true);
    } catch (error) {
      Logger.error('Receiver', 'Error listing live streamers:', error);
      await this.sendResponse(channelId, '❌ Error fetching live statuses.', serverConfig, rootId, false);
    }
  }

  private async handleCheckStreamer(username: string, channelId: string, serverConfig: ServerConfig, rootId?: string): Promise<void> {
    try {
      const liveStreams = await this.twitchClient.getStreamStatus([username]);
      const stream = liveStreams[0];

      if (stream) {
        await this.sendResponse(channelId, `🔴 **${stream.user_name}** is currently LIVE!\nTitle: ${stream.title}\nLink: https://twitch.tv/${stream.user_login}`, serverConfig, rootId, false);
      } else {
        await this.sendResponse(channelId, `⚪ **${username}** is currently offline.`, serverConfig, rootId, false);
      }
    } catch (error) {
      Logger.error('Receiver', 'Error checking streamer:', error);
      await this.sendResponse(channelId, `❌ Error checking status for ${username}.`, serverConfig, rootId, false);
    }
  }

  private async handleCheckUptime(username: string, channelId: string, serverConfig: ServerConfig, rootId?: string): Promise<void> {
    try {
      const message = await buildUptimeMessage(this.twitchClient, username);
      await this.sendResponse(channelId, message, serverConfig, rootId, false);
    } catch (error) {
      Logger.error('Receiver', 'Error checking uptime:', error);
      await this.sendResponse(channelId, `❌ Error checking uptime for ${username}.`, serverConfig, rootId, false);
    }
  }

  private async getYtRepo(): Promise<YouTubeStateRepository> {
    if (!this.ytRepo) {
      this.ytRepo = new YouTubeStateRepository();
      await this.ytRepo.init();
    }
    return this.ytRepo;
  }

  /**
   * `!digest` — replay the MOST RECENT digest that was actually sent (the
   * `youtube_digest_log` row recorded by sendDigest when it delivered items).
   * Mirrors the Discord command; the shared builder keeps both platforms in
   * lockstep. Read-only: never consumes the pending queue or re-sends.
   */
  private async handleDigest(channelId: string, serverConfig: ServerConfig, rootId?: string): Promise<void> {
    try {
      const repo = await this.getYtRepo();
      const last = await repo.getLastDigest();
      if (!last || !last.items?.length) {
        await this.sendResponse(channelId, EMPTY_DIGEST_MESSAGE, serverConfig, rootId, false);
        return;
      }
      await this.sendResponse(channelId, buildDigestChatMessage(last.items, 4000), serverConfig, rootId, true);
    } catch (error: any) {
      Logger.error('Receiver', 'Error fetching digest:', error);
      await this.sendResponse(channelId, '❌ Error fetching the latest YouTube digest.', serverConfig, rootId, false);
    }
  }

  private async sendResponse(channelId: string, message: string, serverConfig: ServerConfig, rootId?: string, includePromo: boolean = true): Promise<void> {
    let finalMessage = message;
    if (includePromo) {
      const websiteUrl = 'https://friends.washodo.tv';
      finalMessage += `\n\n🌐 Check out the status page: ${websiteUrl}`;
    }

    try {
      await axios.post(`${serverConfig.serverUrl}/api/v4/posts`, {
        channel_id: channelId,
        root_id: rootId,
        message: finalMessage,
      }, {
        headers: { 'Authorization': `Bearer ${serverConfig.botToken}` },
        timeout: 10000,
      });
    } catch (error: any) {
      Logger.error('Receiver', `Failed to send response to ${serverConfig.serverUrl}:`, error.response?.data || error.message);
    }
  }

  public getApp(): express.Application {
    return this.app;
  }

  public listen(port: number): void {
    this.app.listen(port, () => {
      const baseUrl = process.env.BASE_URL || 'http://localhost';
      Logger.info('Receiver', `🚀 Mattermost Outgoing Webhook ready at: ${baseUrl}/mattermost/webhook`);
    });
  }
}
