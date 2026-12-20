import axios from 'axios';
import { PermissionFlagsBits } from 'discord.js';
import { withRetry, LogThrottler } from '../utils/resilience';
import { getEnvPrefix } from '../utils/env';
import { resolveCooldownMinutes, starCount } from '../utils/notification';
import type { CooldownTuning } from '../utils/notification';
import { applyQuietWindow, buildSnapshot, classifyCandidates, parseSnapshot, renderFriendsDigest } from '../utils/friendsDigest';
import { Logger } from './logger.service';
import { DiscordConfig, DISCORD_COOLDOWNS } from './discord/types';
import { UmamiAnalytics } from './umami.service';

const BOT_RUNNER_URL = process.env.DISCORD_BOT_RUNNER_URL || 'http://localhost:3001';

/**
 * Least-privilege invite permissions for the bot — deliberately NOT the old
 * `permissions=8` (Administrator), which made moderators reluctant to approve.
 * Mapped one-to-one from what the bot actually does:
 *  - ManageChannels: create/rename/delete #📯-ward-live + #📌-ward-digest.
 *  - ManageRoles: Discord REQUIRES it to edit channel permission overwrites
 *    (the staff-only posting lock). The bot does not otherwise manage roles.
 *  - ManageMessages: delete a stray post from the Warden message viewer.
 *  - ViewChannel + SendMessages + EmbedLinks: post rich alert embeds.
 *  - ReadMessageHistory: answer commands and mentions addressed to it.
 * Decimal bitfield: 268528656.
 */
const INVITE_PERMISSIONS =
    PermissionFlagsBits.ManageChannels |
    PermissionFlagsBits.ViewChannel |
    PermissionFlagsBits.SendMessages |
    PermissionFlagsBits.ManageMessages |
    PermissionFlagsBits.ReadMessageHistory |
    PermissionFlagsBits.EmbedLinks |
    PermissionFlagsBits.ManageRoles;

export class DiscordNotifier {
    private configs: DiscordConfig[] = [];
    private stateRepo: any;
    private twitchClient: any;

    constructor(stateRepo: any, twitchClient?: any) {
        this.stateRepo = stateRepo;
        this.twitchClient = twitchClient;
        this.initializeConfigs().catch(err => Logger.error('DiscordNotifier', `Initialization failed: ${err}`));
    }

    private async initializeConfigs(): Promise<void> {
        // All Discord targets come from the database (managed in the Warden
        // panel). The legacy DISCORD_BOTS env fallback has been removed.
        try {
            const integrations = await this.stateRepo.getDiscordIntegrations();
            if (integrations && integrations.length > 0) {
                this.configs = integrations.map((i: any) => ({
                    token: i.bot_token || process.env.DISCORD_BOT_TOKEN,
                    guildId: i.guild_id,
                    channelId: i.channel_id,
                    announcementsChannelId: i.announcements_channel_id || null,
                    isActive: Boolean(i.is_active),
                    notifyTwitch: Boolean(i.notify_twitch),
                    notifyYoutube: Boolean(i.notify_youtube),
                    notifyBroadcasts: i.notify_broadcasts === undefined ? true : Boolean(i.notify_broadcasts)
                })).filter((c: any) => c.token && c.channelId) as DiscordConfig[];
            }
        } catch (err) {
            Logger.error('DiscordNotifier', `Error loading configs from DB: ${err}`);
        }
    }

    async syncConfigsFromDb(): Promise<void> {
        const integrations = await this.stateRepo.getDiscordIntegrations();
        if (!integrations || integrations.length === 0) return;

        const dbConfigs = integrations.map((i: any) => ({
            token: i.bot_token || process.env.DISCORD_BOT_TOKEN,
            guildId: i.guild_id,
            channelId: i.channel_id,
            announcementsChannelId: i.announcements_channel_id || null,
            isActive: Boolean(i.is_active),
            notifyTwitch: Boolean(i.notify_twitch),
            notifyYoutube: Boolean(i.notify_youtube),
            notifyBroadcasts: i.notify_broadcasts === undefined ? true : Boolean(i.notify_broadcasts),
        })).filter((c: any) => c.token && c.channelId);

        const allConfigs = [...this.configs, ...dbConfigs];
        const seenChannels = new Set();

        this.configs = allConfigs.filter(c => {
            if (seenChannels.has(c.channelId)) return false;
            seenChannels.add(c.channelId);
            return true;
        });

        Logger.info('DiscordNotifier', `Synced ${integrations.length} integrations from DB. Total unique configs: ${this.configs.length}`);
    }

    /**
     * Every active Twitch-alert channel this server would send to. runCheck
     * uses it for per-target first pings: within the grace window a live
     * streamer is owed its "now LIVE!" on every target with no record yet, so
     * a server added mid-stream is not starved by a platform-global check.
     */
    async getActiveTwitchTargetIds(): Promise<string[]> {
        await this.syncConfigsFromDb();
        return this.configs.filter(c => c.isActive && c.notifyTwitch).map(c => c.channelId);
    }

    async start(): Promise<void> {
        await this.syncConfigsFromDb();
    }

    async handleCommand(message: any): Promise<void> {
        // Handled by Bot Runner
    }

    public async getClientForToken(token: string): Promise<any | null> {
        throw new Error('Direct client access is not available. Use the internal API.');
    }

    /** Channels every message kind routes to: live alerts vs announcements. */
    private channelFor(config: DiscordConfig, kind: 'live' | 'announcements'): string {
        if (kind === 'announcements') return config.announcementsChannelId || config.channelId;
        return config.channelId;
    }

    /**
     * Reconcile a guild's two channels (live + digest) via the bot-runner —
     * idempotent: rename-lazy, create-if-missing. Returns both channel ids.
     */
    public async setupGuildChannels(guildId: string, storedLiveId?: string | null, token?: string | null): Promise<{ liveChannelId: string, announcementsChannelId: string }> {
        try {
            const response = await axios.post(`${BOT_RUNNER_URL}/setup-channels`, {
                guildId,
                storedLiveId: storedLiveId || undefined,
                token: token || undefined,
            }, { timeout: 15000 });
            return response.data;
        } catch (error: any) {
            // The runner returns the real reason in its JSON body ("No bots
            // online", "Unknown Guild", "Missing Permissions") — surface that
            // instead of the bare axios "Request failed with status code 500".
            const detail = error?.response?.data?.error;
            throw new Error(detail ? String(detail) : (error?.message || 'Setup failed'));
        }
    }

    /** Legacy alias used by the OAuth/sync flows — reconciles live + digest now. */
    public async findOrCreateAnnouncementChannel(guildId: string): Promise<string> {
        const result = await this.setupGuildChannels(guildId);
        return result.liveChannelId;
    }

    /** Apply the staff-only posting lock to a guild's two channels (idempotent). */
    public async applyChannelLock(guildId: string, roleIds?: string, token?: string | null): Promise<{ liveChannelId: string; announcementsChannelId: string; lockApplied: boolean }> {
        const response = await axios.post(`${BOT_RUNNER_URL}/lock-channels`, {
            guildId, roleIds: roleIds || undefined, token: token || undefined,
        }, { timeout: 15000 });
        return response.data;
    }

    /** Remove the staff-only posting lock (only the lock's own bits; idempotent). */
    public async removeChannelLock(guildId: string, roleIds?: string, token?: string | null): Promise<{ liveChannelId: string; announcementsChannelId: string; locked: boolean }> {
        const response = await axios.post(`${BOT_RUNNER_URL}/unlock-channels`, {
            guildId, roleIds: roleIds || undefined, token: token || undefined,
        }, { timeout: 15000 });
        return response.data;
    }

    /** Bounded recent-messages listing for the Warden viewer (plain fields only). */
    public async getChannelMessages(channelId: string, limit = 25): Promise<{ channelName: string; messages: any[] }> {
        const response = await axios.get(`${BOT_RUNNER_URL}/channel/${encodeURIComponent(channelId)}/messages`, {
            params: { limit },
            timeout: 10000,
        });
        return response.data;
    }

    /** Delete one message by id (individual delete works at any age). */
    public async deleteChannelMessage(channelId: string, messageId: string): Promise<{ ok: boolean }> {
        const response = await axios.post(`${BOT_RUNNER_URL}/channel/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/delete`, {}, { timeout: 10000 });
        return response.data;
    }

    public async createNotificationChannel(guildId: string): Promise<string> {
        return this.findOrCreateAnnouncementChannel(guildId);
    }

    public async createDigestChannel(guildId: string): Promise<string> {
        const result = await this.setupGuildChannels(guildId);
        return result.announcementsChannelId;
    }

    /** Rename a channel by id via the runner (safe no-op when the name matches). */
    public async renameChannel(channelId: string, name: string): Promise<void> {
        await axios.post(`${BOT_RUNNER_URL}/channel/${encodeURIComponent(channelId)}/rename`, { name }, { timeout: 10000 });
    }

    /** Delete a bot-created channel. Only used by integration removal ("Remove & delete channels"). */
    public async deleteChannel(channelId: string): Promise<void> {
        await axios.post(`${BOT_RUNNER_URL}/channel/${encodeURIComponent(channelId)}/delete`, {}, { timeout: 10000 });
    }

    /** Resolve a Discord user id → username (owner verification in the admin panel). */
    public async resolveUser(userId: string): Promise<{ userId: string, username: string, globalName?: string }> {
        const response = await axios.get(`${BOT_RUNNER_URL}/user/${encodeURIComponent(userId)}`, { timeout: 10000 });
        return response.data;
    }

    async sendTestMessage(integration: any) {
        try {
            const response = await axios.post(`${BOT_RUNNER_URL}/send`, {
                token: integration.bot_token || process.env.DISCORD_BOT_TOKEN,
                channelId: integration.channel_id,
                embed: {
                    title: 'Test Message',
                    description: `${getEnvPrefix()}Test message from Washodo Ward Admin Panel!`,
                    color: 0x00FF00
                }
            }, { timeout: 10000 });
            return response.data.success;
        } catch (error: any) {
            throw new Error(`Discord test failed: ${error.message}`);
        }
    }

    public async getGuildDetails(guildId: string, token: string): Promise<{ name: string, memberCount: number, icon: string | null }> {
        try {
            const response = await axios.get(`${BOT_RUNNER_URL}/guild/${guildId}`, {
                params: { token },
                timeout: 10000
            });
            return response.data;
        } catch (error: any) {
            Logger.error('DiscordNotifier', `Error fetching guild details for ${guildId}:`, error);
            throw error;
        }
    }

    /** The server's chat-able text channels for the warden channel-picker. */
    public async getGuildChannels(guildId: string, token: string): Promise<Array<{ id: string, name: string }>> {
        try {
            const response = await axios.get(`${BOT_RUNNER_URL}/guild/${guildId}/channels`, {
                params: { token },
                timeout: 10000
            });
            return Array.isArray(response.data?.channels) ? response.data.channels : [];
        } catch (error: any) {
            Logger.debug('DiscordNotifier', `Error fetching channels for ${guildId} | Context: ${error?.message || error}`);
            throw error;
        }
    }

    public getInviteUrl(): string {
        const clientId = process.env.DISCORD_CLIENT_ID;
        if (!clientId) {
            throw new Error('DISCORD_CLIENT_ID not configured in environment');
        }
        return `https://discord.com/api/oauth2/authorize?client_id=${clientId}&permissions=${INVITE_PERMISSIONS}&scope=bot%20applications.commands`;
    }

    async isRateLimited(): Promise<boolean> {
        const rateLimitUntil = await this.stateRepo.getGlobalState('discord_rate_limit_until');
        return !!(rateLimitUntil && parseInt(rateLimitUntil) > Date.now());
    }

    async getStatus() {
        try {
            const response = await axios.get(`${BOT_RUNNER_URL}/status`);
            const runnerStatus = response.data;

            const rateLimitUntil = await this.stateRepo.getGlobalState('discord_rate_limit_until');
            const lastPing = await this.stateRepo.getGlobalState('discord_rate_limit_last_ping');
            const retryAfter = await this.stateRepo.getGlobalState('discord_rate_limit_retry_after');
            const isRateLimited = rateLimitUntil && parseInt(rateLimitUntil) > Date.now();

            return {
                connected: runnerStatus.status === 'online',
                disabled: false,
                rateLimited: isRateLimited,
                rateLimitUntil: isRateLimited ? parseInt(rateLimitUntil) : null,
                lastPing: lastPing ? parseInt(lastPing) : null,
                retryAfter: retryAfter ? parseInt(retryAfter) : null,
                sessionStatus: 'Decoupled',
                lastError: null,
                lastFailureTime: null,
                botCount: runnerStatus.botCount,
                bots: runnerStatus.bots,
                activeChannels: this.configs.filter(c => c.isActive).length,
                totalConfigs: this.configs.length
            };
        } catch (error: any) {
            return {
                connected: false,
                disabled: false,
                rateLimited: false,
                botCount: 0,
                bots: [],
                activeChannels: this.configs.filter(c => c.isActive).length,
                totalConfigs: this.configs.length,
                lastError: `Bot Runner unreachable: ${error.message}`
            };
        }
    }

    async forceRetry(): Promise<void> {
        try {
            await axios.post(`${BOT_RUNNER_URL}/restart`);
        } catch (e) {
            Logger.error('DiscordNotifier', 'Failed to trigger runner restart');
        }
    }

    async notify(streamer: any, isRecurring: boolean = false, scheduleText: string = '', eventType: 'TWITCH_LIVE' | 'YOUTUBE_VIDEO' = 'TWITCH_LIVE', category?: string | null, cooldownMinutesOverride?: number | null, targetFilter?: Set<string> | null): Promise<void> {
        // Refresh from the DB each cycle so guilds added after boot (e.g. via
        // !setup, OAuth, or the admin panel) are picked up without a restart.
        await this.syncConfigsFromDb();

        const activeConfigs = this.configs.filter(c => c.isActive);
        Logger.info('DiscordNotifier', `notify called for ${streamer.user_name}. Configs found: ${this.configs.length} (${activeConfigs.length} active)`);

        if (this.configs.length === 0) {
            Logger.warn('DiscordNotifier', 'No Discord integrations configured in the database');
            return;
        }

        const statusText = isRecurring ? 'is STILL LIVE!' : 'is now LIVE!';
        const thumbnail = streamer.thumbnail_url
            ? streamer.thumbnail_url.replace('{width}', '400').replace('{height}', '225')
            : '';

        for (const config of this.configs) {
            if (!config.isActive) {
                Logger.info('DiscordNotifier', `Skipping inactive config for channel ${config.channelId} while notifying ${streamer.user_name}.`);
                continue;
            }
            // Per-target first ping: only announce on targets the caller picked
            // (runCheck computes which servers still owe a "now LIVE!" within
            // the grace window). Null/absent = every active target.
            if (targetFilter && !targetFilter.has(config.channelId)) {
                Logger.info('DiscordNotifier', `Skipping ${config.channelId} for ${streamer.user_name}: not in the first-ping target filter.`);
                continue;
            }

            // Route based on event type
            if (eventType === 'TWITCH_LIVE' && !config.notifyTwitch) {
                Logger.info('DiscordNotifier', `Skipping Twitch notification for ${streamer.user_name} on channel ${config.channelId}: notifyTwitch is disabled.`);
                continue;
            }
            if (eventType === 'YOUTUBE_VIDEO' && !config.notifyYoutube) {
                Logger.info('DiscordNotifier', `Skipping YouTube notification for ${streamer.user_name} on channel ${config.channelId}: notifyYoutube is disabled.`);
                continue;
            }

            try {
                const cooldown = cooldownMinutesOverride ?? resolveCooldownMinutes(category, isRecurring);

                const shouldNotify = await this.stateRepo.shouldNotify(
                    streamer.user_login,
                    'discord',
                    config.channelId,
                    cooldown
                );

                if (!shouldNotify) {
                    Logger.info('DiscordNotifier', `Cooldown active for ${streamer.user_login} on channel ${config.channelId}; skipping.`);
                    continue;
                }

                if (await this.isRateLimited()) {
                    Logger.warn('DiscordNotifier', `Skipping notification for ${config.channelId} due to global rate limit.`);
                    continue;
                }

                await withRetry(
                    async () => {
                        await axios.post(`${BOT_RUNNER_URL}/send`, {
                            token: config.token,
                            channelId: config.channelId,
                            embed: {
                                color: eventType === 'TWITCH_LIVE' ? 0xFF0000 : 0xFF0000, // Can customize color for YT
                                title: `${getEnvPrefix()}${streamer.user_name} ${statusText}`,
                                 description: `**Title:** ${streamer.title || "No title provided"}\n**Link:** ${streamer.url || "https://twitch.tv/" + streamer.user_login}`,
                                thumbnail: thumbnail || null
                            }
                        });
                        Logger.info('DiscordNotifier', `Successfully sent notification for ${streamer.user_name} to channel ${config.channelId}`);
                    },
                    3,
                    1000,
                    (err, attempt) => Logger.info('DiscordNotifier', `Retry ${attempt} for ${config.channelId} due to: ${err.message}`)
                );

                UmamiAnalytics.trackEvent('Discord Notification Sent', { streamer: streamer.user_name, channelId: config.channelId }, { url: '/discord/notifications' })
                    .catch(err => Logger.error('Umami', `Tracking failed for ${streamer.user_name}: ${err.message}`));

                await this.stateRepo.recordNotification(streamer.user_login, 'discord', config.channelId);
                // Remember that THIS target announced the go-live, so the
                // change-driven friends digest keeps it out of "NOW LIVE"
                // within the quiet window (the roundup already told the server).
                if (eventType === 'TWITCH_LIVE') {
                    await this.stateRepo.recordGoLivePing?.(streamer.user_login, 'discord', config.channelId).catch(() => { /* non-critical */ });
                }

            } catch (error: any) {
                const isPermanentFailure =
                    error.message?.includes('not found') ||
                    error.code === 50001 ||
                    error.code === 10003;

                if (isPermanentFailure) {
                    const targetId = config.guildId || config.channelId;
                    Logger.error('DiscordNotifier', `Permanent failure detected for channel ${config.channelId} (guild ${targetId}). Marking as inactive.`);
                    await this.stateRepo.markDiscordIntegrationInactive(targetId);
                    this.configs = this.configs.filter(c => c.channelId !== config.channelId);
                }

                const logKey = `discord_error_${config.channelId}`;
                if (LogThrottler.shouldLog(logKey)) {
                    Logger.error('DiscordNotifier', `Persistent failure for ${config.channelId}:`, error);
                }
            }
        }
    }

    /**
     * One combined "just went live" roundup (the batching path): a single embed
     * per server listing every streamer in the batch. Records each streamer per
     * target so nobody can later get both a batch and a solo ping. Solo batches
     * are flushed through the regular notify() instead, so this always carries 2+.
     */
    async liveBatch(streamers: any[]): Promise<void> {
        if (!streamers?.length) return;
        await this.syncConfigsFromDb();
        if (await this.isRateLimited()) {
            Logger.warn('DiscordNotifier', 'Skipping live batch due to global rate limit.');
            return;
        }
        const active = this.configs.filter(c => c.isActive && c.notifyTwitch);
        if (!active.length) return;

        const lines = [...new Set(streamers.map((s: any) => `**${s.user_name || s.user_login}** — ${s.title || 'Live now'}\nhttps://twitch.tv/${s.user_login}`))];
        const description = lines.join('\n').slice(0, 3800);
        const thumbnail = streamers[0]?.thumbnail_url ? String(streamers[0].thumbnail_url).replace('{width}', '400').replace('{height}', '225') : null;
        const title = `${getEnvPrefix()}🎉 ${starCount(streamers.length)} streamers just went live`;

        for (const config of active) {
            try {
                await withRetry(
                    async () => {
                        await axios.post(`${BOT_RUNNER_URL}/send`, {
                            token: config.token,
                            channelId: config.channelId,
                            embed: { color: 0xFF0000, title, description, thumbnail: thumbnail || null },
                        });
                        Logger.info('DiscordNotifier', `Live batch (${streamers.length}) sent to ${config.channelId}`);
                    },
                    3,
                    1000,
                    (err: any, attempt: number) => Logger.info('DiscordNotifier', `Live batch retry ${attempt} for ${config.channelId}: ${err.message}`),
                );
                for (const s of streamers) {
                    await this.stateRepo.recordNotification(s.user_login, 'discord', config.channelId);
                    // Quiet-window bookkeeping: this target just announced the
                    // go-live roundup, so the friends digest must not re-announce
                    // these streamers as "NOW LIVE" for the quiet window.
                    await this.stateRepo.recordGoLivePing?.(s.user_login, 'discord', config.channelId).catch(() => { /* non-critical */ });
                }
            } catch (error: any) {
                Logger.error('DiscordNotifier', `Live batch failed for ${config.channelId}:`, error);
            }
        }
    }

    /**
     * SUPERSEDED by the channel-owned digests (remindFriendsDigest /
     * remind247) — runCheck no longer dispatches this per-streamer-due recap.
     * Kept only for the current tests / as a revert path.
     *
     * One grouped "still live" recap per server: every streamer whose reminder
     * is due on that server is listed in a single message instead of N separate
     * pings. Records each due streamer.
     */
    async remindStillLive(streamers: any[], scheduleText = '', tuning: CooldownTuning): Promise<void> {
        if (!streamers?.length) return;
        await this.syncConfigsFromDb();
        if (await this.isRateLimited()) return;
        const active = this.configs.filter(c => c.isActive && c.notifyTwitch);
        if (!active.length) return;

        for (const config of active) {
            const due: any[] = [];
            for (const s of streamers) {
                try {
                    // 24/7 streams obey alwaysOnMinutes (default once per 24h);
                    // everyone else uses the recurring interval.
                    const cooldown = resolveCooldownMinutes(s.category, true, tuning);
                    if (await this.stateRepo.shouldNotify(s.user_login, 'discord', config.channelId, cooldown)) due.push(s);
                } catch { /* keep going */ }
            }
            if (!due.length) continue;
            const lines = [...new Set(due.map((s: any) => `**${s.user_name || s.user_login}** — ${s.title || 'Live now'}\nhttps://twitch.tv/${s.user_login}`))];
            const description = lines.join('\n').slice(0, 3800) + (scheduleText ? `\n\n${String(scheduleText).slice(0, 500)}` : '');
            try {
                await withRetry(
                    async () => {
                        await axios.post(`${BOT_RUNNER_URL}/send`, {
                            token: config.token,
                            channelId: config.channelId,
                            embed: { color: 0xa970ff, title: `${getEnvPrefix()}🔔 Still live ${starCount(due.length)}`, description, thumbnail: null },
                        });
                    },
                    3,
                    1000,
                    (err: any, attempt: number) => Logger.info('DiscordNotifier', `Reminder retry ${attempt} for ${config.channelId}: ${err.message}`),
                );
                for (const s of due) {
                    await this.stateRepo.recordNotification(s.user_login, 'discord', config.channelId);
                }
                await this.stateRepo.bumpNotificationVolume('discord', 'reminder');
                Logger.info('DiscordNotifier', `Groupped reminder (${due.length}) sent to ${config.channelId}`);
            } catch (error: any) {
                Logger.error('DiscordNotifier', `Reminder failed for ${config.channelId}:`, error);
            }
        }
    }

    /**
     * One grouped recap per server — shared by the daily 24/7 recap (kind
     * '247') and the channel-owned friends digest (kind 'friends'): EVERY
     * streamer passed is listed together (★ N = the whole list). The CHANNEL
     * owns the cadence via per-target `recap_state`, so per-streamer cooldowns
     * don't apply and a stream that never obtained a platform record still
     * appears. Records each streamer per target so the first-ping/cooldown
     * bookkeeping stays intact.
     */
    private async sendGroupedRecap(streamers: any[], scheduleText: string, kind: string, windowMinutes: number, label: string): Promise<void> {
        if (!streamers?.length) return;
        await this.syncConfigsFromDb();
        if (await this.isRateLimited()) return;
        const active = this.configs.filter(c => c.isActive && c.notifyTwitch);
        if (!active.length) return;

        const windowMs = Math.max(15, Math.round(Number(windowMinutes) || 0)) * 60000;
        for (const config of active) {
            try {
                const last = await this.stateRepo.getRecapLastSent?.('discord', config.channelId, kind);
                if (last && Number.isFinite(new Date(last).getTime()) && Date.now() - new Date(last).getTime() < windowMs) {
                    if (process.env.DEBUG === 'true') {
                        Logger.debug('DiscordNotifier', `${label} skipped for ${config.channelId} — within the recap window.`);
                    }
                    continue;
                }
                const lines = [...new Set(streamers.map((s: any) => `**${s.user_name || s.user_login}** — ${s.title || 'Live now'}\nhttps://twitch.tv/${s.user_login}`))];
                const description = lines.join('\n').slice(0, 3800) + (scheduleText ? `\n\n${String(scheduleText).slice(0, 500)}` : '');
                await withRetry(
                    async () => {
                        await axios.post(`${BOT_RUNNER_URL}/send`, {
                            token: config.token,
                            channelId: config.channelId,
                            embed: { color: 0xa970ff, title: `${getEnvPrefix()}🔔 Still live ${starCount(streamers.length)}`, description, thumbnail: null },
                        });
                    },
                    3,
                    1000,
                    (err: any, attempt: number) => Logger.info('DiscordNotifier', `${label} retry ${attempt} for ${config.channelId}: ${err.message}`),
                );
                await this.stateRepo.setRecapLastSent?.('discord', config.channelId, kind);
                for (const s of streamers) {
                    await this.stateRepo.recordNotification(s.user_login, 'discord', config.channelId);
                }
                await this.stateRepo.bumpNotificationVolume('discord', 'reminder');
                Logger.info('DiscordNotifier', `${label} (${streamers.length}) sent to ${config.channelId}`);
            } catch (error: any) {
                Logger.error('DiscordNotifier', `${label} failed for ${config.channelId}:`, error);
            }
        }
    }

    /** One daily recap per server (kind '247') listing EVERY live 24/7 streamer. */
    async remind247(streamers: any[], scheduleText = '', tuning: CooldownTuning): Promise<void> {
        const windowMinutes = Math.max(30, Math.round(Number(tuning?.alwaysOnMinutes) || 0)) || 1440;
        await this.sendGroupedRecap(streamers, scheduleText, '247', windowMinutes, '24/7 daily recap');
    }

    /**
     * Channel-owned friends digest (kind 'friends'): one grouped message per
     * server, CHANGE-DRIVEN — it fires only when the live set actually has
     * news (a new go-live, or a title/game change) and the target's floor has
     * elapsed, or when the heartbeat caught up (daily "who's still on" even
     * with no news). EVERY currently-live non-24/7 streamer is listed, split
     * into 🔥 NOW LIVE / 🔄 CHANGED / ⏳ STILL LIVE sections with a "live for
     * Xh Ym" duration on every line.
     *
     * Against the legacy timer: identical repeats are impossible (no news +
     * under heartbeat → nothing), and a streamer whose go-live THIS server
     * announced within the quiet window appears under STILL LIVE instead of
     * NOW LIVE, so the roundup + digest never double-announce the same person.
     */
    async remindFriendsDigest(streamers: any[], scheduleText = '', tuning: any): Promise<void> {
        await this.sendFriendsDigest(streamers, scheduleText, tuning);
    }

    private async sendFriendsDigest(streamers: any[], scheduleText = '', tuning: any): Promise<void> {
        if (!streamers?.length) return;
        await this.syncConfigsFromDb();
        if (await this.isRateLimited()) {
            Logger.warn('DiscordNotifier', 'Skipping friends digest due to global rate limit.');
            return;
        }
        const active = this.configs.filter(c => c.isActive && c.notifyTwitch);
        if (!active.length) return;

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

        for (const config of active) {
            try {
                const state = (await this.stateRepo.getRecapState?.('discord', config.channelId, 'friends')) || {};
                const lastSentAt: string | null = state?.lastSentAt || null;
                let classified = classifyCandidates(digestStreamers, parseSnapshot(state?.lastSnapshot || null));

                // Quiet window: a streamer whose go-live this server announced
                // recently drops from "news" to "still live" — they were just
                // announced by the roundup/solo ping.
                if (quietMs > 0) {
                    const quiet: string[] = [];
                    for (const c of classified) {
                        if (c.kind !== 'new') continue;
                        const pingAt = await this.stateRepo.getGoLivePing?.(c.streamer.username, 'discord', config.channelId);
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
                        Logger.debug('DiscordNotifier', `Friends digest skipped for ${config.channelId} | Context: { hasNews: ${hasNews}, ageMin: ${Math.round(age / 60000)} }`);
                    }
                    continue;
                }

                await withRetry(
                    async () => {
                        await axios.post(`${BOT_RUNNER_URL}/send`, {
                            token: config.token,
                            channelId: config.channelId,
                            embed: { color: 0xa970ff, title: `${getEnvPrefix()}🔔 Friends live ${starCount(streamers.length)}`, description, thumbnail: null },
                        });
                    },
                    3,
                    1000,
                    (err: any, attempt: number) => Logger.info('DiscordNotifier', `Friends digest retry ${attempt} for ${config.channelId}: ${err.message}`),
                );
                await this.stateRepo.saveRecap?.('discord', config.channelId, 'friends', snapshotNow);
                for (const s of streamers) {
                    await this.stateRepo.recordNotification(String(s?.user_login || ''), 'discord', config.channelId);
                }
                await this.stateRepo.bumpNotificationVolume('discord', 'reminder');
                Logger.info('DiscordNotifier', `Friends digest (${streamers.length}) sent to ${config.channelId}`);
            } catch (error: any) {
                Logger.error('DiscordNotifier', `Friends digest failed for ${config.channelId}:`, error);
            }
        }
    }

    async broadcast(text: string): Promise<void> {
        if (this.configs.length === 0) {
            Logger.warn('DiscordNotifier', 'No servers configured for broadcast');
            return;
        }

        await this.syncConfigsFromDb();        const activeConfigs = this.configs.filter(c => c.isActive && c.notifyBroadcasts !== false);
        if (activeConfigs.length === 0) {
            Logger.warn('DiscordNotifier', 'No active servers with broadcasts enabled; skipping broadcast');
            return;
        }

        for (const config of activeConfigs) {
            const sendTo = this.channelFor(config, 'announcements');
            try {
                await withRetry(
                    async () => {
                        await axios.post(`${BOT_RUNNER_URL}/send`, {
                            token: config.token,
                            channelId: sendTo,
                            embed: {
                                color: 0xa970ff,
                                title: `${getEnvPrefix()}📢 Community Announcement`,
                                description: text
                            }
                        });
                        Logger.info('DiscordNotifier', `Broadcast successfully sent to channel ${sendTo}`);
                    },
                    3,
                    1000,
                    (err, attempt) => Logger.info('DiscordNotifier', `Broadcast retry ${attempt} for ${sendTo}: ${err.message}`)
                );

                UmamiAnalytics.trackEvent('Discord Broadcast Sent', { channelId: sendTo }, { url: '/discord/broadcasts' })
                    .catch(err => Logger.error('Umami', `Broadcast tracking failed for ${sendTo}: ${err.message}`));
            } catch (error: any) {
                Logger.error('DiscordNotifier', `Broadcast failed for ${sendTo}:`, error);
            }
        }
    }

    /**
     * One daily digest message per integration target (every Discord server
     * with `notifyYoutube` enabled receives the same message). `items` is the
     * exact payload buildDigestPayload() produced — at most one newest-unseen
     * video per channel. No per-message cooldown bookkeeping; the "new-only"
     * contract is enforced by the last_digest_video_id pointers + consumption.
     */
    async sendYoutubeDigest(items: any[]): Promise<void> {
        if (!items || !items.length) return;
        await this.syncConfigsFromDb();

        const targets = this.configs.filter(c => c.isActive && c.notifyYoutube);
        if (!targets.length) {
            Logger.info('DiscordNotifier', 'No Discord servers with YouTube notifications enabled; skipping digest.');
            return;
        }
        if (await this.isRateLimited()) {
            Logger.warn('DiscordNotifier', 'Skipping YouTube digest due to global rate limit.');
            return;
        }

        const lines = items.map(i =>
            `• [${i.title || 'Untitled video'}](${i.url || ''}) — ${i.channel_name || i.channel_id}`);
        const description = lines.join('\n').slice(0, 4000);
        const thumbnail = items[0]?.thumbnail || null;

        for (const config of targets) {
            const sendTo = this.channelFor(config, 'announcements');
            try {
                await withRetry(
                    async () => {
                        await axios.post(`${BOT_RUNNER_URL}/send`, {
                            token: config.token,
                            channelId: sendTo,
                            embed: {
                                color: 0xa970ff,
                                title: `${getEnvPrefix()}📅 YouTube Digest`,
                                description,
                                thumbnail: thumbnail || null
                            }
                        });
                        Logger.info('DiscordNotifier', `Sent YouTube digest (${items.length} channels) to channel ${sendTo}`);
                    },
                    3,
                    1000,
                    (err, attempt) => Logger.info('DiscordNotifier', `Digest retry ${attempt} for ${sendTo}: ${err.message}`)
                );
            } catch (error: any) {
                Logger.error('DiscordNotifier', `Digest failed for ${sendTo}:`, error);
            }
        }
    }

    async getActiveTargets() {
        await this.syncConfigsFromDb();
        const targets = [];
        for (const config of this.configs) {
            if (config.isActive && config.notifyBroadcasts !== false) {
                try {
                    const response = await axios.get(`${BOT_RUNNER_URL}/channel/${config.channelId}`, {
                        params: { token: config.token },
                        timeout: 10000
                    });
                    targets.push({
                        ...response.data,
                        channelId: config.channelId
                    });
                } catch (e) {
                    Logger.error('DiscordNotifier', `Error in getActiveTargets for ${config.channelId}:`, e);
                    targets.push({
                        guildName: 'Error',
                        channelName: 'Error',
                        channelId: config.channelId
                    });
                }
            }
        }
        return targets;
    }
}
