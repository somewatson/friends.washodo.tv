import cron from 'node-cron';
import cronParser from 'cron-parser';
import { TwitchClient } from './clients/twitch.client';
import { TwitchChatClient } from './clients/twitch_chat.client';
import { MattermostNotifier } from './services/mattermost.notifier';
import { DiscordNotifier } from './services/discord.notifier';
import { StateManager } from './services/state.manager';
import { InteractiveReceiver } from './services/interactive.receiver';
import { StreamerStateRepository } from './streamerStateRepository';
import { FeedRepository } from './feedRepository';
import { LlmRepository } from './repositories/llmRepository';
import { LlmClient } from './services/llm.client';
import { ChatIntelligenceService } from './services/chat.intelligence';
import { ErrorReporter } from './services/error.reporter';
import { ApiServer } from './server';
import { AnnouncementAssembler } from './services/announcement.assembler';
import { getEnvPrefix } from './utils/env';
import { UmamiAnalytics } from './services/umami.service';
import { UmamiSettingsService, UmamiAdminClient } from './services/umami.service';
import { UmamiSettingsRepository } from './repositories/umamiSettingsRepository';
import { EmailLogRepository } from './repositories/emailLogRepository';
import { MailSettingsRepository } from './repositories/mailSettingsRepository';
import { MailSettingsService } from './services/mailSettings.service';
import { KoFiSettingsRepository } from './repositories/kofiSettingsRepository';
import { KoFiSettingsService } from './services/kofiSettings.service';
import { MetricsCollector } from './services/metrics.collector';
import { Logger } from './services/logger.service';
import { YouTubeStateRepository } from './youtubeStateRepository';
import { YouTubeNotificationService } from './services/youtube.notification.service';
import { YouTubeClient } from './clients/youtube.client';
import { StreamStatsRepository } from './streamStatsRepository';
import { UserRepository } from './repositories/userRepository';
import { StreamerAccessRepository } from './repositories/streamerAccessRepository';
import { PostRepository } from './repositories/postRepository';
import { InteractionsRepository } from './repositories/interactionsRepository';
import { GrantRepository } from './repositories/grantRepository';
import { MemberDigestService } from './services/member.digest.service';
import { GrantService } from './services/grant.service';
import { StripeService } from './services/stripe.service';
import { LiveBatchService } from './services/live.batch.service';
import { runScribeCanary } from './services/clip.studio.service';
import { filterNotifyEnabled, loadLiveAlertsTuning, LIVE_ALERTS_DEFAULTS } from './utils/liveAlerts';
import { ALWAYS_ON_CATEGORY } from './utils/notification';
import { AuthService } from './services/auth.service';
import { PushService } from './services/push.service';
import { NotificationDispatch } from './services/notification.dispatch';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';

dotenv.config();

export class WashodoWardApp {
    private stateRepo!: StreamerStateRepository;
    private broadcastJobs: Map<number, any> = new Map();
    private youtubeDigestJob: any = null;
    private memberDigestJob: any = null;

    /** Grace window for a live streamer's first "now LIVE!" ping. */
    private static readonly FIRST_PING_GRACE_MS = 120 * 60 * 1000;

    /**
     * A stream must be observed offline for this long before it counts as
     * ENDED (offline feed event, stats-session close, live-state flip). Blips
     * (crash/network) that resolve within it are ignored — no false goodbye,
     * no duplicate "now LIVE!" when the same stream returns.
     */
    private static readonly OFFLINE_CONFIRM_MS = 9 * 60 * 1000;

    /**
     * Schedule (or reschedule) the daily YouTube digest from the DB settings.
     * Cancels any previous job first; a disabled/invalid setting disables it.
     */
    async scheduleYoutubeDigest() {
        try {
            if (this.youtubeDigestJob) {
                this.youtubeDigestJob.stop();
                this.youtubeDigestJob = null;
            }
            const settings = await (this as any).ytRepo?.getDigestSettings?.();
            const service = (this as any).ytNotificationService;
            if (!settings || !service) {
                Logger.info('YOUTUBE_DIGEST', 'Daily digest not scheduled (missing settings or service).');
                return;
            }
            if (!settings.is_enabled || !settings.cron_schedule) {
                Logger.info('YOUTUBE_DIGEST', `Daily YouTube digest is ${settings.is_enabled ? 'enabled' : 'disabled'} — not scheduling.`);
                return;
            }
            // Throws for invalid cron; the admin API already validates, this is a boot-time guard.
            cronParser.parse(settings.cron_schedule);
            this.youtubeDigestJob = cron.schedule(settings.cron_schedule, () => {
                Logger.info('YOUTUBE_DIGEST', `Scheduled digest trigger: ${settings.cron_schedule}`);
                service.sendDigest().catch((err: any) => Logger.error('YOUTUBE_DIGEST', `Scheduled digest failed: ${err.message}`, err));
            });
            const nextDate = cronParser.parse(settings.cron_schedule).next().toDate();
            const diffMin = Math.max(0, Math.round((nextDate.getTime() - Date.now()) / 60000));
            Logger.info('YOUTUBE_DIGEST', `Daily YouTube digest scheduled: ${settings.cron_schedule} (UTC; next in ~${diffMin}m).`);
        } catch (error: any) {
            Logger.error('YOUTUBE_DIGEST', `Error scheduling daily digest: ${error.message}`, error);
        }
    }

    /**
     * Schedule (or reschedule) the daily member digest (community posts) from
     * the DB settings. Cancels any previous job first; disabled/invalid → off.
     */
    async scheduleMemberDigest() {
        try {
            if (this.memberDigestJob) {
                this.memberDigestJob.stop();
                this.memberDigestJob = null;
            }
            const digestService = (this as any).memberDigestService;
            if (!digestService) return;
            const settings = digestService.getSettings?.() || {};
            if (!settings.is_enabled || !settings.cron_schedule) {
                Logger.info('MEMBER_DIGEST', `Member digest is ${settings.is_enabled ? 'enabled' : 'disabled'} — not scheduling.`);
                return;
            }
            cronParser.parse(settings.cron_schedule);
            this.memberDigestJob = cron.schedule(settings.cron_schedule, () => {
                Logger.info('MEMBER_DIGEST', `Scheduled member digest trigger: ${settings.cron_schedule}`);
                digestService.runFor(new Date()).catch(() => { /* never throws */ });
            });
            Logger.info('MEMBER_DIGEST', `Member digest scheduled: ${settings.cron_schedule} (UTC).`);
        } catch (error: any) {
            Logger.error('MEMBER_DIGEST', `Error scheduling member digest: ${error.message}`, error);
        }
    }

    async triggerForcedBroadcast(mattermostNotifier: MattermostNotifier, discordNotifier: DiscordNotifier, twitchChatClient: TwitchChatClient) {
        Logger.info('SYSTEM', 'Manual trigger: Running forced community broadcast...');
        try {
            const announcements = await this.stateRepo.getAnnouncements();
            const activeAnnouncements = announcements.filter(a => a.is_active);
            
            for (const ann of activeAnnouncements) {
                await this.executeBroadcast(ann, mattermostNotifier, discordNotifier, twitchChatClient);
            }
            Logger.info('SYSTEM', 'Forced community broadcast completed.');
        } catch (error) {
            Logger.error('SYSTEM', 'Error during forced broadcast', error);
            throw error;
        }
    }

    /**
     * Send a SINGLE announcement immediately (per-row "Test Now"). Unlike
     * triggerForcedBroadcast this must never send the other announcements.
     * Returns the send summary string, or null when the id doesn't exist.
     * `opts.force` bypasses the Twitch-chat dedup (repeating a message the bot
     * already displayed).
     */
    async triggerSingleBroadcast(announcementId: number, mattermostNotifier: MattermostNotifier, discordNotifier: DiscordNotifier, twitchChatClient: TwitchChatClient, opts?: { force?: boolean }): Promise<string | null> {
        const announcements = await this.stateRepo.getAnnouncements();
        const ann = (announcements || []).find((a: any) => Number(a.id) === Number(announcementId));
        if (!ann) return null;
        Logger.info('SYSTEM', `Manual trigger: Test broadcast for announcement ${ann.id}...`);
        return this.executeBroadcast(ann, mattermostNotifier, discordNotifier, twitchChatClient, opts);
    }


    private async executeBroadcast(ann: any, mattermostNotifier: MattermostNotifier, discordNotifier: DiscordNotifier, twitchChatClient: TwitchChatClient, opts?: { force?: boolean }): Promise<string> {
        try {
            const assembled = await AnnouncementAssembler.assemble([ann], 0);
            if (!assembled.discord && !assembled.mattermost && !assembled.twitch) {
                if (process.env.DEBUG === 'true') {
                    Logger.debug('BROADCAST', `Announcement ${ann.id} has no content for any enabled platform; skipping execution.`);
                }
                return 'no enabled platforms';
            }
    
            const notifications: Promise<any>[] = [];
            if (assembled.mattermost && ann.mattermost_enabled) {
                // Per-announcement picks: broadcasts go ONLY to the channels
                // explicitly chosen for this announcement (JSON on mm_targets).
                notifications.push(mattermostNotifier.broadcast(assembled.mattermost, this.stateRepo.announcementMattermostTargets(ann)));
            }
            if (assembled.discord && ann.discord_enabled) {
                notifications.push(discordNotifier.broadcast(assembled.discord));
            }

            // Twitch leg: send through the chat-runner, which only chats where
            // the bot is modded (our standard). Non-modded channels are skipped
            // and dedup-skipped channels are reported separately — a repeated
            // identical message the bot already displayed never spams a chat.
            let twitchSummary = '';
            if (assembled.twitch && ann.twitch_enabled) {
                notifications.push((async () => {
                    const channels = await this.stateRepo.getTwitchChatChannels();
                    if (!channels.length) {
                        twitchSummary = 'no Twitch chats enabled';
                        return;
                    }
                    const result = await twitchChatClient.broadcast(`${getEnvPrefix()}${assembled.twitch}`, channels, { force: opts?.force === true });
                    const parts = [`📡 ${result.sentCount || 0} chat(s)`];
                    if (result.dedupedCount) parts.push(`${result.dedupedCount} deduped (same message)`);
                    if (result.skippedCount) parts.push(`${result.skippedCount} skipped (bot not modded)`);
                    if (result.failedCount) parts.push(`${result.failedCount} failed`);
                    twitchSummary = parts.join(' · ');
                    Logger.info('TWITCH_CHAT', `Announcement ${ann.id} → ${twitchSummary}`);
                })());
            }

            await Promise.allSettled(notifications);

            const summaryBits: string[] = [];
            if (assembled.discord && ann.discord_enabled) summaryBits.push('discord');
            if (assembled.mattermost && ann.mattermost_enabled) summaryBits.push('mattermost');
            if (twitchSummary) summaryBits.push(`twitch: ${twitchSummary}`);
            if (summaryBits.length) {
                await this.stateRepo.recordBroadcastSent(ann.id, summaryBits.join(' · ')).catch(() => { /* non-critical */ });
            }
            return summaryBits.join(' · ');
        } catch (error) {
            Logger.error('BROADCAST', `Error executing announcement ${ann.id}`, error);
            return 'error (see logs)';
        }
    }



    async scheduleBroadcasts(mattermostNotifier: MattermostNotifier, discordNotifier: DiscordNotifier, twitchChatClient: TwitchChatClient) {
        Logger.info('BROADCAST', 'Scheduling community broadcasts...');
        try {
            const announcements = await this.stateRepo.getAnnouncements();
    
            
            for (const job of this.broadcastJobs.values()) {
                job.stop();
            }
            this.broadcastJobs.clear();

            for (const ann of announcements) {
                // Ensure we check both is_active AND that at least one platform is enabled
                const hasTarget = ann.discord_enabled || ann.mattermost_enabled || ann.twitch_enabled;
                if (!ann.is_active || !ann.cron_schedule || !hasTarget) {
                    if (process.env.DEBUG === 'true') {
                        Logger.debug('BROADCAST', `Skipping schedule for announcement ${ann.id}: active=${ann.is_active}, hasSchedule=${!!ann.cron_schedule}, hasTarget=${hasTarget}`);
                    }
                    continue;
                }

                    try {
                        const job = cron.schedule(ann.cron_schedule, () => {
                            Logger.info('BROADCAST', `Scheduled trigger for announcement ${ann.id}: ${ann.cron_schedule}`);
                            this.executeBroadcast(ann, mattermostNotifier, discordNotifier, twitchChatClient);
                        });
                        this.broadcastJobs.set(ann.id, job);
    
                        
                        // cron-parser v5 exports CronExpressionParser.parse() (there is no parseExpression)
                        const nextDate = cronParser.parse(ann.cron_schedule).next().toDate();
                        const diffMs = nextDate.getTime() - Date.now();
                        const diffHrs = Math.floor(diffMs / 3600000);
                        const diffMins = Math.floor((diffMs % 3600000) / 60000);
                        const relativeTime = diffHrs > 0 ? `${diffHrs}h ${diffMins}m` : `${diffMins}m`;

                        const textSnippet = ann.text.substring(0, 30).replace(/\n/g, ' ') + (ann.text.length > 30 ? '...' : '');
                        Logger.info('BROADCAST', `Successfully scheduled announcement ${ann.id} ("${textSnippet}") with schedule: ${ann.cron_schedule} (next event in ${relativeTime})`);
                    } catch (err) {
                    Logger.error('BROADCAST', `Invalid cron expression for announcement ${ann.id}: ${ann.cron_schedule}`, err);
                }
            }
            Logger.info('BROADCAST', `Scheduled ${this.broadcastJobs.size} active community broadcasts.`);
        } catch (error) {
            Logger.error('BROADCAST', 'Error scheduling broadcasts', error);
        }
    }

    async runCheck(
        twitchClient: TwitchClient, 
        mattermostNotifier: MattermostNotifier, 
        discordNotifier: DiscordNotifier, 
        twitchChatClient: TwitchChatClient,
        stateManager: StateManager,
        stateRepo: StreamerStateRepository,
        feedRepo?: FeedRepository,
        streamStatsRepo?: StreamStatsRepository,
        notificationDispatch?: NotificationDispatch,
        liveBatch?: LiveBatchService
    ) {
        await Logger.info('STREAMER_CHECK', 'Starting streamer status check cycle...');
        Logger.info('STREAMER_CHECK', 'Checking streamers...');
    

        const entities = await stateRepo.getStreamers();
        const uniqueStreamers = [...new Set(entities.map((e: any) => e.username))];
        const tuning = await loadLiveAlertsTuning(stateRepo).catch(() => LIVE_ALERTS_DEFAULTS);

        try {
            const liveStreams = await twitchClient.getStreamStatus(uniqueStreamers);
            const liveUsernames = liveStreams.map((s: any) => s.user_login);

            // Recap candidates for this cycle, plus the shared announcement text
            // (assembled once, used by the recap + chat). Two lists:
            //  - liveFriendsCandidates: every live non-24/7 streamer (the
            //    CHANNEL-owned friends digest — inclusion is unconditional, only
            //    live + notify_enabled, no first-ping gate);
            //  - live247Candidates: every live 24/7 streamer (the daily recap).
            // Both are dispatched every cycle and the notifiers gate their own
            // cadence per target via recap_state, so this stays cheap.
            const liveFriendsCandidates: any[] = [];
            const live247Candidates: any[] = [];
            const assembled = await AnnouncementAssembler.assemble(await stateRepo.getAnnouncements(), liveUsernames.length);

            // Per-target first-ping routing is done per candidate below
            // (which active targets still owe "now LIVE!") — no platform-global
            // record set is loaded here anymore. The notifiers expose their
            // active Twitch targets and the repo answers "already announced
            // where?" only for the handful of in-grace candidates.

            for (const entity of entities) {
                const username = entity.username;
                const currentlyLive = liveUsernames.includes(username);
                const previouslyLive = await stateManager.isLive(username);
                const streamData = liveStreams.find((s: any) => s.user_login === username);
                const justWentLive = currentlyLive && !previouslyLive;
                // Offline-blip debounce: Twitch can report a live stream offline
                // for a cycle or two (crash/network blip) before it resumes. We
                // only treat the stream as ENDED once it has been continuously
                // offline for OFFLINE_CONFIRM_MS — a blip never fires a false
                // "went offline" + a duplicate "now LIVE!" when the stream
                // returns on the next cycle.
                let justWentOffline = false;
                if (currentlyLive) {
                    await stateManager.clearOfflineObserved(username);
                } else if (previouslyLive) {
                    await stateManager.markOfflineObserved(username);
                    justWentOffline = await stateManager.confirmOffline(username, WashodoWardApp.OFFLINE_CONFIRM_MS);
                }

                // Feed events (go-live / go-offline). Non-critical: a feed failure
                // must never break the status check or the notification pipeline.
                if (justWentLive && streamData) {
                    await Promise.resolve(feedRepo?.recordEvent?.({
                        type: 'twitch_live',
                        actor: username,
                        payload: {
                            title: streamData.title,
                            game: streamData.game_name,
                            thumbnail: streamData.thumbnail_url,
                            viewer_count: streamData.viewer_count,
                            started_at: streamData.started_at,
                            profile_image_url: streamData.profile_image_url || '',
                            display_name: streamData.displayName || streamData.user_login,
                            category: entity.category,
                        },
                        occurredAt: streamData.started_at || new Date().toISOString(),
                        dedupKey: String(streamData.id || streamData.started_at || ''),
                    })).catch((err: any) => Logger.warn('FEED', `Twitch live feed event failed for ${username}. | Context: ${err?.message}`));

                    // Fan out live alerts to the users who follow this streamer.
                    // Isolated: a dispatch failure never breaks the poll loop.
                    Promise.resolve(notificationDispatch?.dispatch({
                        type: 'twitch_live',
                        streamerUsername: username,
                        eventKey: String(streamData.id || streamData.started_at || ''),
                        channelName: String(streamData.displayName || streamData.user_login || username),
                        title: String(streamData.title || ''),
                        url: `https://www.twitch.tv/${username}`,
                    })).catch((err: any) => Logger.warn('NOTIFY_USERS', `Twitch live fan-out failed for ${username} | Context: ${err?.message}`));

                    // Platform announcements (Discord/Mattermost) go through the
                    // collab batcher when enabled; per-user alerts above stay instant.
                    // The per-streamer "notify" toggle gates the enqueue: the flush
                    // pings every platform for whoever is in the batch, so a streamer
                    // with notifications disabled must never join it.
                    if (liveBatch && tuning.batchingEnabled && entity.notify_enabled) {
                        const batchEvent: import('./services/live.batch.service').BatchGoLive = {
                            username,
                            displayName: String(streamData.displayName || streamData.user_login || username),
                            title: String(streamData.title || ''),
                            thumbnailUrl: String(streamData.thumbnail_url || ''),
                            profileImageUrl: String(streamData.profile_image_url || ''),
                            category: entity.category,
                        };
                        if (streamData.user_id) batchEvent.broadcasterId = String(streamData.user_id);
                        await Promise.resolve(liveBatch.enqueue(batchEvent)).catch((err: any) => Logger.warn('LIVE_BATCH', `Batch enqueue failed for ${username} | Context: ${err?.message}`));
                    } else if (liveBatch && tuning.batchingEnabled && process.env.DEBUG === 'true') {
                        Logger.debug('LIVE_BATCH', `Skipping batch enqueue for ${username} — notifications are disabled.`);
                    }
                } else if (justWentOffline) {
                    Logger.info('STREAMER_CHECK', `Streamer ${username} went offline (confirmed after the debounce window).`);
                    // Duration is derived from the recorded go-live event (the feed
                    // is the source of truth for stream start times).
                    const liveEvent = feedRepo ? await feedRepo.getLatestEvent(username, 'twitch_live').catch(() => null) : null;
                    if (liveEvent) {
                        const startedAt = new Date(liveEvent.occurredAt).getTime();
                        const durationSeconds = Number.isFinite(startedAt) ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : 0;
                        await Promise.resolve(feedRepo?.recordEvent?.({
                            type: 'twitch_offline',
                            actor: username,
                            payload: {
                                live_since: liveEvent.occurredAt,
                                duration_seconds: durationSeconds,
                                display_name: liveEvent.payload?.display_name || username,
                            },
                            occurredAt: new Date().toISOString(),
                            dedupKey: liveEvent.occurredAt,
                        })).catch((err: any) => Logger.warn('FEED', `Twitch offline feed event failed for ${username}. | Context: ${err?.message}`));
                    }
                }

                // Self-tracked streaming analytics: open a session on the first
                // observation of a live stream (covers restarts where
                // streamer_status.is_live survived the reboot — Twitch's own
                // started_at is authoritative), sample peak/concurrent viewers
                // every cycle, and close on the offline transition. Local SQLite
                // writes only; a transient failure never breaks the poll loop.
                if (streamStatsRepo) {
                    try {
                        if (justWentOffline) {
                            await streamStatsRepo.endSession(username, new Date().toISOString());
                        } else if (currentlyLive && streamData) {
                            const viewers = Number(streamData.viewer_count) || 0;
                            const open = await streamStatsRepo.getLiveSession(username);
                            if (open) {
                                await streamStatsRepo.sampleLive(username, viewers);
                            } else {
                                await streamStatsRepo.startSession(username, streamData.started_at || new Date().toISOString(), viewers);
                            }
                        }
                    } catch (err: any) {
                        Logger.warn('STREAM_STATS', `Session tracking failed for ${username}. | Context: ${err?.message}`);
                    }
                }

                if (currentlyLive && entity.notify_enabled) {
                    // Recap candidates for every live, notify-enabled streamer:
                    // 24/7 (always-on) streams join the DAILY recap; everyone
                    // else joins the CHANNEL-owned friends digest. Inclusion is
                    // unconditional (live + notify_enabled only), so a stream
                    // that never obtained a platform record can't be missing.
                    const isAlwaysOn = String(entity.category || '').toLowerCase() === ALWAYS_ON_CATEGORY;
                    // While a streamer awaits its batch flush, suppress the
                    // per-server live pings AND keep it out of the recaps for
                    // this cycle (the combined roundup is the ping). Otherwise:
                    // a streamer whose FIRST ping is still owed — a fresh go-
                    // live, or one with no notification record yet on a
                    // platform (e.g. a batch-flush send that failed before
                    // recording) — gets a proper "is now LIVE!" ping right now.
                    // The first-ping window is bounded (FIRST_PING_GRACE_MS):
                    // a live streamer that still has no record once the window
                    // passes stops looping solo pings — the recap write self-
                    // heals the missing record.
                    const batchPending = Boolean(liveBatch && tuning.batchingEnabled && liveBatch.isPending(username));
                    if (!batchPending) {
                        const recapCandidate = {
                            user_name: String(streamData?.displayName || streamData?.user_login || username),
                            user_login: username,
                            title: String(streamData?.title || ''),
                            url: `https://twitch.tv/${username}`,
                            category: entity.category || null,
                            // News snapshot + duration for the change-driven
                            // friends digest (title/game changes are "news").
                            game: String(streamData?.game_name || ''),
                            started_at: String(streamData?.started_at || ''),
                        };
                        if (isAlwaysOn) {
                            live247Candidates.push(recapCandidate);
                        } else {
                            liveFriendsCandidates.push(recapCandidate);
                        }

                        // First-ping routing is PER-TARGET. A fresh go-live is
                        // announced on every active target (notify fans out, the
                        // internal per-target cooldowns pace it); a live streamer
                        // still within the first-ping grace gets its "now LIVE!"
                        // only on the active targets with NO record yet — so a
                        // server/channel added mid-stream still receives the
                        // ping, instead of being starved by a platform-global
                        // "already notified somewhere" check. The window is
                        // bounded (FIRST_PING_GRACE_MS): past it, only the
                        // change-driven digest covers the streamer (the recap
                        // write self-heals any missing record).
                        const streamStarted = streamData?.started_at ? new Date(String(streamData.started_at)).getTime() : Date.now();
                        const withinFirstPingGrace = !Number.isFinite(streamStarted) || (Date.now() - streamStarted) < WashodoWardApp.FIRST_PING_GRACE_MS;
                        if (Boolean(streamData) && (justWentLive || withinFirstPingGrace)) {
                            const missingTargets = async (platform: 'discord' | 'mattermost'): Promise<{ send: boolean; targets?: Set<string> }> => {
                                const active: string[] = platform === 'discord'
                                    ? await discordNotifier.getActiveTwitchTargetIds().catch(() => [])
                                    : await mattermostNotifier.getActiveLiveTargetIds().catch(() => []);
                                if (!active.length) return { send: false };
                                if (justWentLive) return { send: true }; // fresh go-live → every active target
                                const announced = new Set(await stateRepo.getAnnouncedTargets?.(platform, username).catch(() => []));
                                const missing = active.filter((t) => !announced.has(String(t)));
                                return missing.length ? { send: true, targets: new Set(missing) } : { send: false };
                            };
                            const disc = await missingTargets('discord');
                            const mm = await missingTargets('mattermost');
                            if (disc.send || mm.send) {
                                const firstPings: Array<Promise<unknown>> = [];
                                if (disc.send) firstPings.push(discordNotifier.notify(streamData, false, assembled?.discord || '', 'TWITCH_LIVE', entity.category || null, 0, disc.targets));
                                if (mm.send) firstPings.push(mattermostNotifier.notify(streamData, false, assembled?.mattermost || '', 'TWITCH_LIVE', entity.category || null, 0, mm.targets));
                                await Promise.allSettled(firstPings);
                                Logger.info('STREAMER_CHECK', `First-ping "now LIVE!" sent for ${username} | Context: { justWentLive: ${justWentLive}, inFirstPingGrace: ${withinFirstPingGrace}, discordTargets: ${disc.send ? (disc.targets ? disc.targets.size : 'all') : 0}, mattermostTargets: ${mm.send ? (mm.targets ? mm.targets.size : 'all') : 0} }`);
                            }
                        }
                        // Say hello in the streamer's chat ONCE when their
                        // stream starts. Broadly-applied announcement text used
                        // to ride along here and got re-sent every check cycle —
                        // scheduled broadcasts now go out on their own cron jobs
                        // (executeBroadcast), so the greeting stays plain.
                        if (justWentLive) {
                            await Promise.resolve(twitchChatClient.sendMessage(
                                username,
                                `🔴 ${String(streamData?.displayName || streamData?.user_login || username)} is live — come hang out!`,
                            )).catch(() => { /* non-critical */ });
                        }
                    } else if (process.env.DEBUG === 'true') {
                        Logger.debug('LIVE_BATCH', `${username} pending in the live batch — deferring per-server ping.`);
                    }

                } else if (currentlyLive && !entity.notify_enabled) {
                    if (process.env.DEBUG === 'true') {
                        Logger.debug('STREAMER_CHECK', `Streamer ${username} is live, but notifications are disabled.`);
                    }
                }

                // The live-state flip: on → on; OFF only once the offline
                // transition is CONFIRMED. Flipping to false on the first
                // (possibly blip) observation would untrack the debounce arm
                // and the stream would never be marked ended.
                if (currentlyLive || justWentOffline) {
                    await stateManager.setLive(username, justWentOffline ? false : true);
                }
            }

            // Channel-owned recaps. Each notifier checks the per-target window
            // itself via recap_state (friends digest → friendsDigestMinutes;
            // 24/7 daily → alwaysOnMinutes), so dispatching every cycle is
            // cheap and unaffected targets just skip — no in-memory flush
            // timer to keep, nothing to lose across restarts:
            //  - friends digest: ONE message listing EVERY live non-24/7
            //    streamer (★ N = all live now) per its cadence — no more
            //    per-streamer-cooldown "★ 1" drips;
            //  - 24/7 daily recap: EVERY live always-on streamer, once per day.
            if (liveFriendsCandidates.length) {
                await Promise.allSettled([
                    mattermostNotifier.remindFriendsDigest(liveFriendsCandidates, assembled?.mattermost || '', tuning),
                    discordNotifier.remindFriendsDigest(liveFriendsCandidates, assembled?.discord || '', tuning),
                ]);
            }
            if (live247Candidates.length) {
                await Promise.allSettled([
                    mattermostNotifier.remind247(live247Candidates, assembled?.mattermost || '', tuning),
                    discordNotifier.remind247(live247Candidates, assembled?.discord || '', tuning),
                ]);
            }
        } catch (error) {
            Logger.error('STREAMER_CHECK', 'Error during check cycle', error);
        }
    }

    async bootstrap() {
        try {
            Logger.info('BOOT', 'Bootstrapping Washodo Ward...');
            // Initialize State Repository first
            const stateRepo = new StreamerStateRepository();
            await stateRepo.init();
            this.stateRepo = stateRepo;

            // Initialize YouTube State Repository
            const ytRepo = new YouTubeStateRepository();
            await ytRepo.init();

            // Initialize the activity Feed repository
            const feedRepo = new FeedRepository();
            await feedRepo.init();
            (this as any).feedRepo = feedRepo;

            // Initialize self-tracked streaming stats (hours streamed, viewers).
            const streamStatsRepo = new StreamStatsRepository();
            await streamStatsRepo.init();
            (this as any).streamStatsRepo = streamStatsRepo;

            // User accounts: repository + auth service (sessions, verify, reset).
            const userRepo = new UserRepository();
            await userRepo.init();
            const authService = new AuthService(userRepo);
            (this as any).userRepo = userRepo;
            (this as any).authService = authService;

            // Streamer Tools ownership: who is the confirmed owner of which
            // tracked page (claims + verifications). Drives /tools access.
            const streamerAccessRepo = new StreamerAccessRepository();
            await streamerAccessRepo.init();
            (this as any).streamerAccessRepo = streamerAccessRepo;

            // Community posts + tier limits.
            const postRepo = new PostRepository();
            await postRepo.init();
            (this as any).postRepo = postRepo;

            // Free-tier interactions around posts (reactions + comment threads).
            const interactionsRepo = new InteractionsRepository();
            await interactionsRepo.init();
            (this as any).interactionsRepo = interactionsRepo;

            // Member digest (community posts → next-day feed section + email).
            const memberDigestService = new MemberDigestService(postRepo, userRepo);
            (this as any).memberDigestService = memberDigestService;

            // Tier grants: Ko-fi / channel points / manual / Stripe → tier_grants.
            const grantRepo = new GrantRepository();
            await grantRepo.init();
            const grantService = new GrantService(grantRepo, userRepo);
            const stripeService = new StripeService();
            (this as any).grantRepo = grantRepo;
            (this as any).grantService = grantService;
            (this as any).stripeService = stripeService;

            // Umami analytics: dynamic config in SQLite (Warden → Umami), secret
            // (UMAMI_API_KEY) stays in .env. Loaded once at boot; the panel
            // refreshes the cached runtime config on every save.
            const umamiSettingsRepo = new UmamiSettingsRepository();
            await umamiSettingsRepo.init();
            const umamiSettingsService = new UmamiSettingsService(umamiSettingsRepo);
            umamiSettingsService.load();
            const umamiAdminClient = new UmamiAdminClient(() => umamiSettingsService.getBaseUrl());
            (this as any).umamiSettingsRepo = umamiSettingsRepo;
            (this as any).umamiSettingsService = umamiSettingsService;
            (this as any).umamiAdminClient = umamiAdminClient;

            // Email send log: per-send rows feeding the Warden "Email budget"
            // card (Resend free-tier monitoring). email.service logs into this
            // table lazily on first send; this instance serves the admin reads.
            const emailLogRepo = new EmailLogRepository();
            await emailLogRepo.init();
            (this as any).emailLogRepo = emailLogRepo;

            // Panel-managed SMTP settings (host/port/user/from/cap in SQLite;
            // SMTP_PASS stays a .env secret). email.service builds its
            // transporter lazily from the live config pushed by this service.
            const mailSettingsRepo = new MailSettingsRepository();
            await mailSettingsRepo.init();
            const mailSettingsService = new MailSettingsService(mailSettingsRepo);
            mailSettingsService.load();
            (this as any).mailSettingsRepo = mailSettingsRepo;
            (this as any).mailSettingsService = mailSettingsService;

            // Panel-managed Ko-fi support contact (help users link payments
            // made with a different email). Pure DB config — no env side.
            const kofiSettingsRepo = new KoFiSettingsRepository();
            await kofiSettingsRepo.init();
            const kofiSettingsService = new KoFiSettingsService(kofiSettingsRepo);
            kofiSettingsService.load();
            (this as any).kofiSettingsRepo = kofiSettingsRepo;
            (this as any).kofiSettingsService = kofiSettingsService;

            // Web Push (VAPID) + fan-out of live alerts to followers.
            const pushService = new PushService((endpoint) => {
                userRepo.removePushSubscription(endpoint);
            });
            const notificationDispatch = new NotificationDispatch(userRepo, pushService);
            (this as any).pushService = pushService;
            (this as any).notificationDispatch = notificationDispatch;

            // Initialize Logger
            Logger.init();
            await Logger.info('BOOT', 'Application bootstrapping started...');
    

            // Initialize TwitchClient for use in both polling and interactive receiver
            const twitchClient = new TwitchClient({ 
                clientId: process.env.TWITCH_CLIENT_ID || '', 
                clientSecret: process.env.TWITCH_CLIENT_SECRET || '' 
            });

            // Initialize Notifiers
            const mattermostNotifier = new MattermostNotifier(stateRepo);
            await mattermostNotifier.initializeServers().catch(err => Logger.error('BOOT', `Mattermost initialization failed: ${err}`, err));
            const discordNotifier = new DiscordNotifier(stateRepo, twitchClient);
            const twitchChatClient = new TwitchChatClient(stateRepo, twitchClient);
            
            // Initialize YouTube Notification Service
            const ytNotificationService = new YouTubeNotificationService(ytRepo, discordNotifier, mattermostNotifier, twitchChatClient, feedRepo, notificationDispatch);

            // Store them for the API server/forced broadcast
            (this as any).mattermostNotifier = mattermostNotifier;
            (this as any).discordNotifier = discordNotifier;
            (this as any).twitchChatClient = twitchChatClient;
            (this as any).ytRepo = ytRepo;
            (this as any).ytNotificationService = ytNotificationService;
            (this as any).twitchClient = twitchClient;

            // Metrics collector for aggregate reach analytics
            const metricsCollector = new MetricsCollector(stateRepo, twitchClient, discordNotifier, ytRepo, new YouTubeClient(), feedRepo);
            (this as any).metricsCollector = metricsCollector;

            // Start Discord in the background so it doesn't block Mattermost/Twitch bootstrap
            discordNotifier.start().catch(err => {
                Logger.error('BOOT', `Discord startup encountered a critical error: ${err.message}`, err);
                Logger.info('BOOT', 'Continuing bootstrap for other services...');
            });

            const stateManager = new StateManager();
            await stateManager.load();

            // Collab-aware live-alert batching (window, crew check, shared-chat
            // detection). Wired to the Mattermost receiver so crew replies work.
            const liveBatch = new LiveBatchService({
                getTuning: () => loadLiveAlertsTuning(stateRepo).catch(() => LIVE_ALERTS_DEFAULTS),
                getSharedChatSessions: (ids) => twitchClient.getSharedChatSessions(ids),
                askCrew: async (content) => {
                    // Action-centric: the batch question posts to the 'crew'
                    // action row (one channel), with the legacy tuning value as a
                    // fallback — it is its own channel, never part of a fan-out.
                    const crewRows = await stateRepo.getActionChannels?.('crew').catch(() => []) || [];
                    if (crewRows.length) {
                        const row = crewRows[0];
                        return mattermostNotifier.postToChannelByServer(String(row?.server_url || ''), String(row?.channel_id || ''), content.message, content.attachments).catch(() => false);
                    }
                    const t = await loadLiveAlertsTuning(stateRepo).catch(() => LIVE_ALERTS_DEFAULTS);
                    const channel = t.crewChannel || (await mattermostNotifier.getFirstActiveChannelId?.().catch(() => null) || '');
                    if (!channel) return false;
                    return mattermostNotifier.postToChannel(channel, content.message, content.attachments).catch(() => false);
                },
                onFlush: async (batch, reason) => {
                    // Re-verify the per-streamer "notify" toggle at flush time: a
                    // toggle can be flipped while the batch window is open, and the
                    // enqueue event does not carry the flag — so "notify off" is
                    // enforced authoritatively here, before either platform sends.
                    const notifyEnabled = new Set(
                        (await stateRepo.getStreamers().catch(() => []))
                            .filter((e: any) => Number(e?.notify_enabled) === 1)
                            .map((e: any) => String(e?.username || '')),
                    );
                    const list = filterNotifyEnabled(batch, notifyEnabled).map((ev) => ({
                        user_name: ev.displayName,
                        user_login: ev.username,
                        title: ev.title,
                        thumbnail_url: ev.thumbnailUrl || '',
                        url: `https://twitch.tv/${ev.username}`,
                        category: ev.category || null,
                    }));
                    try {
                        if (list.length === 0) {
                            Logger.info('LIVE_BATCH', `Flush (${reason}) skipped — every queued streamer has notifications disabled.`);
                            return;
                        }
                        if (list.length === 1) {
                            const solo = list[0];
                            if (solo) {
                                await Promise.allSettled([
                                    mattermostNotifier.notify(solo, false, '', 'TWITCH_LIVE', solo.category || null, 0),
                                    discordNotifier.notify(solo, false, '', 'TWITCH_LIVE', solo.category || null, 0),
                                ]);
                            }
                        } else {
                            await Promise.allSettled([
                                mattermostNotifier.liveBatch(list),
                                discordNotifier.liveBatch(list),
                            ]);
                        }
                        Logger.info('LIVE_BATCH', `Flushed batch (${list.length}, reason=${reason}).`);
                    } catch (err: any) {
                        Logger.error('LIVE_BATCH', `Flush dispatch failed | Context: ${err?.message || err}`, err);
                    }
                },
                // Restart safety: the open batch (queue + window + crew bookkeeping)
                // is persisted on every change, so a reboot neither drops a pending
                // roundup NOR re-flushes one whose window already closed.
                persistBatchState: (json: string | null) => stateRepo.saveLiveBatchState(json).catch((err: any) => Logger.debug('LIVE_BATCH', `Persist failed | Context: ${err?.message || err}`)),
                loadBatchState: () => stateRepo.getLiveBatchState().catch(() => null),
            });
            (this as any).liveBatch = liveBatch;

            // Resume a batch left open by the previous process (before the first
            // runCheck cycle and before the receiver/API server accept crew
            // replies). An overdue window flushes immediately.
            await liveBatch.restore().catch((err: any) => Logger.warn('LIVE_BATCH', `Restore failed | Context: ${err?.message || err}`));

            const llmRepo = new LlmRepository();
            await llmRepo.init().catch(err => Logger.error('BOOT', `LlmRepository init failed: ${err}`));
            // Boot-time DB audit: log chat-data counts + checkpoint the WAL, so
            // every restart self-documents whether chat data survived.
            try {
                const audit = llmRepo.bootAudit();
                if (audit) Logger.info('BOOT', `DB audit | Context: ${JSON.stringify(audit)}`);
                else Logger.warn('BOOT', 'DB audit unavailable — could not read chat tables.');
            } catch { /* non-fatal */ }
            const llmClient = new LlmClient(llmRepo);
            const chatIntelligence = new ChatIntelligenceService(stateRepo, llmRepo, llmClient, mattermostNotifier, twitchClient);
            const errorReporter = ErrorReporter.init(mattermostNotifier);
            errorReporter.installProcessHooks();
            (this as any).llmRepo = llmRepo;
            (this as any).llmClient = llmClient;
            (this as any).chatIntelligence = chatIntelligence;
            (this as any).errorReporter = errorReporter;
            // Resume any pending clip-transcription replies that outlived the
            // restart (fire-and-forget — a transcript may have landed while the
            // app was down; never blocks boot).
            chatIntelligence.reconcilePendingTranscripts().catch(err => Logger.warn('BOOT', `Pending-transcript reconcile failed | Context: ${err?.message || err}`));

            const receiver = new InteractiveReceiver(twitchClient, stateRepo, liveBatch, chatIntelligence);
            // Exposed for admin endpoints (e.g. the crew-test button arms a
            // simulated crew check through the same process).
            (this as any).interactiveReceiver = receiver;

            // Start the API Server for the website and integrate the receiver's routes
            const apiServer = new ApiServer(stateRepo, receiver, this);
            apiServer.start();

            // Set up the cron job with the initialized services
            const intervalStr = process.env.CHECK_INTERVAL || '*/5 * * * *';
            cron.schedule(intervalStr, () => this.runCheck(twitchClient, mattermostNotifier, discordNotifier, twitchChatClient, stateManager, stateRepo, feedRepo, streamStatsRepo, notificationDispatch, liveBatch));
            
            // Schedule YouTube check (env-configurable interval, default every 30 min)
            const ytCheckInterval = process.env.YOUTUBE_CHECK_INTERVAL || '*/30 * * * *';
            cron.schedule(ytCheckInterval, () => ytNotificationService.checkAllChannels());

            // Collect reach metrics on startup (background so it doesn't block boot), then on an interval
            const metricsInterval = process.env.METRICS_COLLECT_INTERVAL || '0 * * * *';
            metricsCollector.collectAll().catch(err => Logger.error('MetricsCollector', `Startup collection failed: ${err.message}`, err));
            cron.schedule(metricsInterval, () => {
                metricsCollector.collectAll().catch(err => Logger.error('MetricsCollector', `Scheduled collection failed: ${err.message}`, err));
            });

            // Chat intelligence: LLM analysis (recaps + flags → moderation MM
            // channel), deterministic daily stats, and the clips crawl. Every
            // job short-circuits cleanly when no LLM endpoint is configured.
            const chatAnalysisInterval = process.env.CHAT_ANALYSIS_INTERVAL || '*/30 * * * *';
            cron.schedule(chatAnalysisInterval, () => {
                chatIntelligence.runAnalysis()
                    .then((r) => Logger.info('ChatIntelligence', `Analysis run done | Context: ${JSON.stringify(r)}`))
                    .catch((err: any) => Logger.error('ChatIntelligence', `Analysis run failed | Context: ${err?.message || err}`));
            });
            // Spam-batch flush on its own cadence (the analysis run already
            // flushes at the end, this catches raids landing between runs).
            const flagBatchInterval = process.env.FLAG_BATCH_INTERVAL || '*/30 * * * *';
            cron.schedule(flagBatchInterval, () => {
                chatIntelligence.flushFlagBatches()
                    .then((n) => { if (n > 0) Logger.info('ChatIntelligence', `Scheduled spam-batch flush posted ${n} card(s).`); })
                    .catch((err: any) => Logger.error('ChatIntelligence', `Scheduled spam-batch flush failed | Context: ${err?.message || err}`));
            });
            cron.schedule('10 0 * * *', () => {
                chatIntelligence.runDailyStats()
                    .catch((err: any) => Logger.error('ChatIntelligence', `Daily stats failed | Context: ${err?.message || err}`));
            });
            cron.schedule('30 3 * * *', () => {
                chatIntelligence.startClipCrawlJob({ perChannel: 25, captions: true, source: 'cron' })
                    .catch((err: any) => Logger.error('ChatIntelligence', `Clip crawl failed | Context: ${err?.message || err}`));
            });
            // Scribe canary: nightly probe that performs one real 10s VOD cut
            // (upload:false, then delete) so a Twitch/yt-dlp breakage lights the
            // health pill within 24h; alerts only on toolchain-class failures.
            cron.schedule('45 3 * * *', () => {
                runScribeCanary({ twitch: twitchClient, stateRepo, llmRepo, notifier: mattermostNotifier })
                    .then((r: any) => Logger.info('SCRIBE_CANARY', `Canary result | Context: ${r?.detail}`))
                    .catch((err: any) => Logger.error('SCRIBE_CANARY', `Canary run failed | Context: ${err?.message || err}`));
            });

            // Schedule broadcasts once on bootstrap
            await this.scheduleBroadcasts(mattermostNotifier, discordNotifier, twitchChatClient);

            // Schedule the daily YouTube digest (DB-configured cron, stored in UTC)
            await this.scheduleYoutubeDigest();

            // Schedule the daily member digest (community posts → feed + email).
            await this.scheduleMemberDigest();

            // Account housekeeping: expired sessions + one-time tokens + stale
            // push subscriptions, daily and once at boot (whatever the state,
            // it never blocks bootstrap).
            const authCleanup = () => {
                Promise.all([
                    userRepo.deleteExpiredSessions(),
                    userRepo.deleteExpiredTokens(),
                    userRepo.pruneInactivePushSubscriptions(180),
                    grantService.revokeExpired(),
                ]).catch((err: any) => Logger.error('AUTH', `Cleanup job failed | Context: ${err?.message || err}`));
            };
            cron.schedule('17 3 * * *', authCleanup);
            authCleanup();

            // Channel-point redemptions → grants; runs often so a live reward
            // grants within a couple of minutes (idempotent + bounded).
            cron.schedule('*/2 * * * *', () => {
                grantService.processChannelPointRedemptions().catch(() => { /* never throws */ });
            });
            grantService.processChannelPointRedemptions().catch(() => { /* never throws */ });

            await this.runCheck(twitchClient, mattermostNotifier, discordNotifier, twitchChatClient, stateManager, stateRepo, feedRepo, streamStatsRepo, notificationDispatch, liveBatch);
            
            // Initial YouTube check on startup
            await ytNotificationService.checkAllChannels();

            Logger.info('BOOT', `Twitch Notifier started. Polling every ${intervalStr}`);
        } catch (error) {
            Logger.error('BOOT', 'Failed to bootstrap application', error);
            process.exit(1);
        }
    }
}

async function startApp() {
    const app = new WashodoWardApp();
    await app.bootstrap();
}

// Boot only when this file is the entrypoint (node dist/index.js / ts-node
// src/index.ts). Guarding on require.main keeps the module importable by tests
// and other modules without accidentally bootstrapping the whole app a second
// time.
if (require.main === module) {
    startApp();
}
