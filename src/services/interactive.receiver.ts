import express from 'express';
import bodyParser from 'body-parser';
import { TwitchClient } from '../clients/twitch.client';
import { Logger } from '../services/logger.service';
import { UmamiAnalytics } from '../services/umami.service';
import dotenv from 'dotenv';
import axios from 'axios';
import { Smalltalk, loadChatConfig, classifyReply, gifUrlFor } from '../utils/smalltalk';
import { COMMAND_KEYWORDS, isCommandAllowed, respondToCommand } from './command.responder';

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
  /** ChannelId → expiry for the simulated crew check (see armCrewTest). */
  private crewTestUntil = new Map<string, number>();
  /**
   * post_id → { rootId, at } — the MM outgoing-webhook payload carries the
   * reply's post_id but NOT root_id, so we look the thread root up via the
   * Posts API once and cache it briefly (thread replies to the same card arrive
   * within a short window).
   */
  private postRootCache = new Map<string, { rootId: string; at: number }>();

  constructor(twitchClient: TwitchClient, stateRepo: any, private liveBatch?: any, private chatIntelligence?: any) {
    this.app = express();
    this.twitchClient = twitchClient;
    this.stateRepo = stateRepo;
    
    this.app.use(bodyParser.urlencoded({ extended: true }));
    this.app.use(express.json());

    this.initializeServers().catch(err => Logger.error('Receiver', `Initialization failed: ${err}`));
    this.setupRoutes();
  }

  private async initializeServers(): Promise<void> {
    // All Mattermost targets come from the database (managed in the Warden
    // panel). The legacy MATTERMOST_BOTS env fallback has been removed.
    try {
      const dbConfigs = await this.stateRepo.getMattermostConfigs();
      if (dbConfigs && dbConfigs.length > 0) {
        dbConfigs.forEach((cfg: any) => {
          const server = {
            webhookToken: cfg.webhook_token,
            serverUrl: cfg.server_url,
            botToken: cfg.bot_token,
          };
          // Prefer the exact webhook-token + channel match; also keep the
          // bare-token key so a valid token works from any channel (matches
          // the behaviour of the old MATTERMOST_BOTS env registration).
          this.servers.set(`${cfg.webhook_token}:${cfg.channel_id}`, server);
          if (!this.servers.has(cfg.webhook_token)) {
            this.servers.set(cfg.webhook_token, server);
          }
          Logger.info('Receiver', `Configured server from DB: ${cfg.server_url} (Channel: ${cfg.channel_id})`);
        });
      }
    } catch (err) {
      Logger.error('Receiver', `Error loading configs from DB: ${err}`);
    }
  }

  private setupRoutes(): void {
    this.app.post('/mattermost/webhook', async (req, res) => {
      const { token, text, channel_id, root_id, post_id, user_name } = req.body as any;

      // Log every incoming webhook up front (token masked) so we can tell whether
      // Mattermost is even reaching the app, and whether the server matched, before
      // the auth check below decides the outcome.
      const maskedToken = token ? `${String(token).slice(0, 4)}…` : '(none)';
      const serverConfig = this.servers.get(`${token}:${channel_id}`) || this.servers.get(token);
      Logger.info('Webhook', `Incoming Mattermost webhook from ${user_name || 'unknown'} | Context: { channel: ${channel_id}, postId: ${post_id || '(none)'}, rootId: ${root_id || '(none)'}, token: ${maskedToken}, serverMatched: ${!!serverConfig} }`);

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
        // Mattermost's outgoing-webhook payload omits root_id even for thread
        // replies, so a reply-in-thread arrives looking like a channel message.
        // Resolve the thread root from the reply's post_id so thread commands
        // (flag/recap/clip cards) act on their card instead of falling through
        // to the "reply in the thread" hint.
        const effectiveRootId = root_id || await this.resolveThreadRoot(post_id, serverConfig);
        const command = await this.handleCommand(text, channel_id, serverConfig, effectiveRootId, user_name);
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

  private async handleCommand(text: string, channelId: string, serverConfig: ServerConfig, rootId?: string, userName?: string): Promise<string | null> {
    const trimmedText = text.trim();
    if (!trimmedText) return null;

    // Crew collab check: while a batch has an outstanding question, an answer
    // (yes/no) mentioned in the reply is a window decision — not a chat-back
    // or a command. Everything else falls through untouched below.
    if (this.liveBatch?.hasPendingCheck && !trimmedText.startsWith('!')) {
      const lowerReply = trimmedText.toLowerCase();
      if (/\b(yes|yeah|yep|y|more|more coming|more to come)\b/.test(lowerReply)) {
        await this.liveBatch.crewReply('yes');
        await this.sendResponse(channelId, '👍 Got it — extending the window a little.', serverConfig, rootId, false);
        return 'crew-reply';
      }
      if (/\b(no|nope|thats all|that is all|done|flush)\b/.test(lowerReply)) {
        await this.liveBatch.crewReply('no');
        await this.sendResponse(channelId, '👌 Rounding up the roundup then.', serverConfig, rootId, false);
        return 'crew-reply';
      }
    }

    // Simulated crew check (the "Test batch question" button): while armed on
    // this channel, a yes/no reply gets the exact same responses a real batch
    // would give, so the whole reply loop can be verified without waiting for
    // a live 2+ go-live. One-shot + TTL; a real pending batch always wins.
    if (this.liveBatch?.hasPendingCheck !== true && this.isCrewTestArmed(channelId) && !trimmedText.startsWith('!')) {
      const testReply = trimmedText.toLowerCase();
      const testYes = /\b(yes|yeah|yep|y|more|more coming|more to come)\b/.test(testReply);
      const testNo = /\b(no|nope|thats all|that is all|done|flush)\b/.test(testReply);
      if (testYes || testNo) {
        this.crewTestUntil.delete(channelId);
        if (testYes) {
          await this.sendResponse(channelId, '👍 Got it — extending the window a little.', serverConfig, rootId, false);
        } else {
          await this.sendResponse(channelId, '👌 Rounding up the roundup then.', serverConfig, rootId, false);
        }
        Logger.info('Receiver', `Simulated crew reply (${testYes ? 'yes' : 'no'}) in channel ${channelId}.`);
        return 'crew-reply';
      }
    }

    // Truth-confirming logic: Check for "true" and "?" (case-insensitive)
    const lowerText = trimmedText.toLowerCase();
    if (lowerText.includes('true') && lowerText.includes('?')) {
      await this.sendResponse(channelId, 'Of course, that sounds about right!', serverConfig, rootId, false);
      return null;
    }

    const parts = trimmedText.split(/\s+/);
    const lowerParts = parts.map(p => p.toLowerCase());

    // Friendly chat-back for short greetings/pleasantries (the "any channel"
    // toggle — Mattermost outgoing-webhooks don't expose mention data reliably,
    // so we never guess from text). Respects /warden/bot chat-rule settings.
    try {
      const chatConfig = await loadChatConfig(this.stateRepo);
      this.smalltalk.configure(chatConfig);
      if (chatConfig.enabled && chatConfig.channels) {
        const chat = this.smalltalk.maybeReply(trimmedText, channelId);
        if (chat) {
          // Attach the matching reaction GIF when the mode + an upload allow
          // it (Mattermost renders the markdown image inline).
          const replyType = classifyReply(chat);
          const gifUrl = replyType ? gifUrlFor(chatConfig, replyType) : null;
          const reply = gifUrl ? `${chat}\n\n![heyyy...](${gifUrl})` : chat;
          await this.sendResponse(channelId, reply, serverConfig, rootId, false);
          return 'chat';
        }
      }
    } catch (error: any) {
      Logger.debug('Receiver', `Chat-back skipped: ${error.message}`);
    }

    // 1. Define recognized command keywords (without prefix) — single source of
    // truth is the shared command responder (gated per platform; `setup` is
    // Discord-only and thus not usable in Mattermost).
    const commandKeywords = COMMAND_KEYWORDS.filter((k) => isCommandAllowed('mattermost', k));
    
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
        await this.sendResponse(channelId, `I heard you mention me, but I don't recognize a command. Try \`@wardbot !help\`.`, serverConfig, rootId, false);
      }
      return null;
    }

    // 4. Determine the final command string and arguments
    const command = `!${matchedKeyword}`;
    const args = parts.slice(commandIndex + 1);

    // Human-review thread commands (safe/dismiss/review/rescan/retry): they
    // need a flag/recap/clip card's thread to act on. ALWAYS answer — act in
    // the thread, or tell the user where commands work — never silently no-op.
    const MGMT_CMDS = ['safe', 'dismiss', 'review', 'rescan', 'retry'];
    if (MGMT_CMDS.indexOf(matchedKeyword) !== -1) {
      let reply: string | null;
      if (rootId && this.chatIntelligence) {
        reply = await this.handleMgmtCommand(matchedKeyword, args, rootId, serverConfig, channelId, String(userName || ''));
      } else if (!rootId) {
        reply = 'These commands only work as a reply to a flag / recap / clip card\'s thread — mention me there, e.g. `@wardbot !safe [reason]`.';
      } else {
        reply = 'That command isn\'t wired up in this instance yet, sorry.';
      }
      if (reply) await this.sendResponse(channelId, reply, serverConfig, rootId, false);
      return matchedKeyword;
    }

    // Shared responder: identical reply text on every platform. `includePromo`
    // keeps the old per-command "🌐 status page" footer behavior.
    const reply = await respondToCommand('mattermost', command, args, {
      stateRepo: this.stateRepo,
      twitch: this.twitchClient,
    });
    if (reply) {
      const includePromo = ['!help', '!privacy', '!support', '!status', '!digest'].indexOf(command) !== -1;
      await this.sendResponse(channelId, reply, serverConfig, rootId, includePromo);
    }
    return matchedKeyword || null;
  }

  /**
   * Thread review commands: read the root post's `props.mgmt` metadata (kind,
   * id / channel / clipId) that OUR cards embed, act on the record, and return
   * the text to reply into the thread. Returns null when nothing applies.
   */
  private async handleMgmtCommand(keyword: string, args: string[], rootId: string, serverConfig: ServerConfig, channelId: string, reviewer: string): Promise<string | null> {
    if (!this.chatIntelligence) return 'Review commands are not wired up in this instance.';
    let mgmt: any = null;
    try {
      const res = await axios.get(`${serverConfig.serverUrl}/api/v4/posts/${encodeURIComponent(rootId)}`, {
        headers: { Authorization: `Bearer ${serverConfig.botToken}` },
        timeout: 8000,
      });
      mgmt = res.data && res.data.props && res.data.props.mgmt ? res.data.props.mgmt : null;
    } catch { /* fall through to the "can't read" reply */ }
    if (!mgmt) {
      return 'I can’t tell what this thread is about — reply to one of my flag / recap / clip cards (or see `@wardbot !help`).';
    }
    const reason = args.join(' ').trim() || null;

    if (keyword === 'safe' || keyword === 'dismiss' || keyword === 'review') {
      if (mgmt.kind !== 'flag' && mgmt.kind !== 'notable') return 'This thread is not a moderation flag / notable card.';
      const verdict = keyword === 'safe' ? 'verified' : keyword === 'dismiss' ? 'dismissed' : 'review';
      const out = await this.chatIntelligence.updateFlagVerdict(Number(mgmt.id), verdict, reason, reviewer || null, { reflectInThread: false });
      if (!out.ok) return `❌ ${out.error || 'could not update the flag'}`;
      const flag = this.chatIntelligence.getFlag ? this.chatIntelligence.getFlag(Number(mgmt.id)) : null;
      const notable = flag ? Number(flag.rule_violation) !== 1 : mgmt.kind === 'notable';
      return `${notable ? '✨' : '✅'} ${notable ? `Notable #${mgmt.id}` : `Flag #${mgmt.id}`} marked **${verdict}**${reason ? ` — _${String(reason).slice(0, 200)}_` : ''}${reviewer ? ` (by ${String(reviewer).slice(0, 40)})` : ''}`;
    }
    if (keyword === 'rescan') {
      const ch = String(reason || mgmt.channel || '').replace(/^#/, '');
      if (!ch) return 'No channel on this thread — reply `@wardbot !rescan <channel>` instead.';
      // Acknowledge immediately; the (slow) LLM pass runs in the background, posts
      // fresh recap/flag cards as new threads, then links them back here.
      const source = { server_url: serverConfig.serverUrl, channel_id: channelId, post_id: rootId };
      void this.chatIntelligence.rerunChannel(ch, source)
        .then((out: any) => Logger.info('Receiver', `Thread !rescan for #${ch} done | Context: ${JSON.stringify(out)}`))
        .catch((err: any) => Logger.warn('Receiver', `Thread !rescan for #${ch} failed | Context: ${err?.message || err}`));
      return `⏳ **Queued** — rescanning #${ch}. Fresh recap + flag cards post as new cards; I’ll link them here when it’s done (give it a minute or two).`;
    }
    if (keyword === 'retry') {
      if (mgmt.kind !== 'clip' || !mgmt.clipId) return 'This thread is not a clip caption.';
      const source = { server_url: serverConfig.serverUrl, channel_id: channelId, post_id: rootId };
      const out = await this.chatIntelligence.startRecaptionJob(String(mgmt.clipId), source);
      if (!out || !out.ok) return `❌ ${(out && out.error) || 'could not start the re-caption'}`;
      return '⏳ **Queued** — re-caption started. The new caption (with screen grabs, when the bot can upload them) posts to the clips channel; I’ll link it here when it’s done.';
    }
    return null;
  }

  /**
   * Resolve the thread root for a post. The MM outgoing-webhook payload carries
   * the reply's `post_id` but NOT `root_id`, so a reply-in-thread arrives
   * looking like a channel message. Look the post up via the Posts API and use
   * its `root_id` (`parent_id` on older servers). Cached briefly per post.
   *
   * Returns undefined when there is no post_id, no usable thread, or the lookup
   * fails — callers keep their non-silent fallback (e.g. the "reply to the
   * thread" hint) in that case.
   */
  private async resolveThreadRoot(postId: string | undefined, serverConfig: ServerConfig): Promise<string | undefined> {
    const pid = String(postId || '').trim();
    if (!pid || !serverConfig?.botToken) return undefined;
    const hit = this.postRootCache.get(pid);
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.rootId || undefined;
    try {
      const res = await axios.get(`${serverConfig.serverUrl}/api/v4/posts/${encodeURIComponent(pid)}`, {
        headers: { Authorization: `Bearer ${serverConfig.botToken}` },
        timeout: 8000,
      });
      const root = String((res.data && (res.data.root_id || res.data.parent_id)) || '').trim() || undefined;
      this.postRootCache.set(pid, { rootId: root || '', at: Date.now() });
      if (root) {
        Logger.info('Receiver', `Resolved thread root ${root} for reply post ${pid} | Context: { server: ${serverConfig.serverUrl} }`);
      } else {
        Logger.info('Receiver', `Reply post ${pid} is not in a thread — treating as a channel message | Context: { server: ${serverConfig.serverUrl} }`);
      }
      return root;
    } catch (error: any) {
      Logger.warn('Receiver', `Could not resolve thread root for post ${pid} | Context: { server: ${serverConfig.serverUrl}, error: ${error?.message || String(error)} }`);
      return undefined;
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

  /**
   * Arm a simulated crew check on a channel (the "Test batch question"
   * button): while armed, a yes/no reply there gets the same responses a real
   * batch would give. One-shot — the first yes/no disarms it — with a TTL so
   * an unanswered arm never lingers.
   */
  public armCrewTest(channelId: string, ttlMs: number = 5 * 60_000): void {
    const ch = String(channelId || '').trim();
    if (!ch) return;
    this.crewTestUntil.set(ch, Date.now() + Math.max(1000, ttlMs));
    Logger.info('Receiver', `Crew test armed on channel ${ch} for ~${Math.round(Math.max(1000, ttlMs) / 1000)}s — simulating a yes/no reply works.`);
  }

  private isCrewTestArmed(channelId: string): boolean {
    const expires = this.crewTestUntil.get(String(channelId || ''));
    if (expires === undefined) return false;
    if (Date.now() > expires) {
      this.crewTestUntil.delete(channelId);
      return false;
    }
    return true;
  }

  public listen(port: number): void {
    this.app.listen(port, () => {
      const baseUrl = process.env.BASE_URL || 'http://localhost';
      Logger.info('Receiver', `🚀 Mattermost Outgoing Webhook ready at: ${baseUrl}/mattermost/webhook`);
    });
  }
}
