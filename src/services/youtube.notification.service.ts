import { YouTubeClient } from '../clients/youtube.client';
import { YouTubeStateRepository } from '../youtubeStateRepository';
import { DiscordNotifier } from './discord.notifier';
import { MattermostNotifier } from './mattermost.notifier';
import { Logger } from './logger.service';

/**
 * YouTube delivery policy:
 *  - **Lives** on `live` channels alert IMMEDIATELY (like Twitch go-live),
 *    deduped per channel via `last_notified_video_id`.
 *  - **Everything else** becomes a digest *candidate*: at most ONE row per
 *    channel holding its NEWEST upload that has not yet been included in a
 *    digest (`youtube_pending`, deduped against `last_digest_video_id`).
 *  - The digest delivers ONE message per integration target (each Discord /
 *    Mattermost server with YouTube enabled) containing at most one video per
 *    channel, sorted by channel name. If no channel has a new video, nothing
 *    is sent that day.
 */
export class YouTubeNotificationService {
    private ytClient: YouTubeClient;
    private ytRepo: YouTubeStateRepository;
    private discordNotifier: DiscordNotifier;
    private mattermostNotifier: MattermostNotifier;
    private twitchChatClient: any;
    private feedRepo: any;
    private notificationDispatch: any;

    /** Safety cap: if more channels have news than this, the rest roll over to the next digest. */
    private static DIGEST_ITEM_CAP = 60;

    /**
     * Failure gate (anti-Google-spam). When a scan run fails for a MAJORITY of
     * channels (i.e. the key/API is broken, not one bad channel), we pause
     * subsequent runs for an exponential window (15m → 30m → … → 4h). Bumped
     * per run, not per channel, so one broken channel never silences the scan.
     */
    private consecutiveFailedRuns = 0;
    private backoffUntil = 0;
    private static readonly BACKOFF_MIN = 15 * 60 * 1000;
    private static readonly BACKOFF_MAX = 4 * 3600 * 1000;

    constructor(
        ytRepo: YouTubeStateRepository,
        discordNotifier: DiscordNotifier,
        mattermostNotifier: MattermostNotifier,
        twitchChatClient?: any,
        feedRepo?: any,
        notificationDispatch?: any
    ) {
        this.ytRepo = ytRepo;
        this.discordNotifier = discordNotifier;
        this.mattermostNotifier = mattermostNotifier;
        this.twitchChatClient = twitchChatClient;
        this.feedRepo = feedRepo;
        this.notificationDispatch = notificationDispatch;
        this.ytClient = new YouTubeClient();
    }

    async checkAllChannels() {
        if (!this.ytClient.isConfigured()) {
            Logger.debug('YOUTUBE', 'Skipping scan — YOUTUBE_API_KEY is missing or still a placeholder (no API calls made).');
            return;
        }
        if (Date.now() < this.backoffUntil) {
            Logger.debug('YOUTUBE', `Skipping scan — in failure backoff for another ${Math.ceil((this.backoffUntil - Date.now()) / 1000)}s.`);
            return;
        }

        Logger.info('YOUTUBE', 'Starting scan of enabled YouTube channels...');
        const channels = await this.ytRepo.getEnabledChannels();

        let failures = 0;
        for (const channel of channels) {
            try {
                await this.checkChannel(channel);
            } catch (err: any) {
                failures += 1;
                Logger.error('YOUTUBE', `Error checking channel ${channel.channel_name}: ${err.message}`);
            }
        }

        // API-level failure? EVERY channel in the run failed = the shared
        // key/API is broken (a single broken channel never pauses the rest,
        // and never trips this even on a one-channel run it retries later).
        const apiLevelFailure = failures > 0 && channels.length > 0 && failures >= channels.length;
        if (apiLevelFailure) {
            this.consecutiveFailedRuns += 1;
            const shift = Math.max(0, this.consecutiveFailedRuns - 1);
            const backoffMs = Math.min(YouTubeNotificationService.BACKOFF_MIN * Math.pow(2, shift), YouTubeNotificationService.BACKOFF_MAX);
            this.backoffUntil = Date.now() + backoffMs;
            Logger.warn('YOUTUBE', `Pausing YouTube scans for ${Math.round(backoffMs / 60000)}m after run #${this.consecutiveFailedRuns} failed on ${failures}/${channels.length} channel(s) — protecting the Google API quota.`);
        } else {
            this.consecutiveFailedRuns = 0;
        }
    }

    /**
     * Scan a single channel:
     *  - newest upload is a LIVE on a `live` channel -> immediate notification
     *    + advance the live dedup pointer
     *  - otherwise (video/short, or a live on an `all` channel) -> the newest
     *    upload becomes this channel's digest candidate IF we haven't already
     *    shown it in a digest (`last_digest_video_id`).
     */
    async checkChannel(channel: any): Promise<{ status: string, queued?: boolean }> {
        const details = await this.ytClient.fetchChannelDetails(channel.channel_id);
        const { newest } = await this.ytClient.getLatestVideoAndShorts(details.uploadsPlaylistId, channel.url);
        if (!newest) {
            Logger.info('YOUTUBE', `No detectable uploads for ${channel.channel_name}; skipping.`);
            return { status: 'no-content' };
        }

        // Feed event: ONE record per genuinely new upload/live (deduped by the
        // video id, so re-scans are no-ops). This covers both the immediate-live
        // path and the digest-candidate path. Non-critical: a feed failure must
        // never block the scan/notification pipeline, so it is isolated.
        await this.recordFeedEvent(channel, newest);

        // Lives alert immediately on `live` channels.
        if (newest.isLive && channel.notification_type === 'live') {
            if (newest.videoId === channel.last_notified_video_id) {
                return { status: 'already-notified' };
            }
            Logger.info('YOUTUBE', `New LIVE detected for ${channel.channel_name}: ${newest.title}`);
            await this.notifyNewVideo(channel, newest);
            await this.ytRepo.updateChannelVideoId(channel.id, newest.videoId);
            return { status: 'notified-live' };
        }

        // Digest candidate: the newest upload, only if we have not shown it.
        if (newest.videoId === channel.last_digest_video_id) {
            // Clean any stale candidate so the badge/preview stay accurate.
            await Promise.resolve(this.ytRepo.clearPendingForChannel(channel.channel_id)).catch(() => {});
            return { status: 'already-digested' };
        }
        await this.ytRepo.upsertPendingVideo({
            streamer_id: channel.streamer_id,
            channel_id: channel.channel_id,
            channel_name: channel.channel_name,
            video_id: newest.videoId,
            title: newest.title,
            url: newest.url,
            thumbnail: newest.thumbnail || null,
            published_at: newest.publishedAt || null,
        });
        Logger.info('YOUTUBE', `Candidate for ${channel.channel_name}: ${newest.title} (${newest.videoId})`);
        return { status: 'queued', queued: true };
    }

    /**
     * Exactly what the NEXT digest would contain — one item per channel, sorted
     * by channel name, capped. Used by both the admin preview and sendDigest so
     * the preview always matches the sent message. Never mutates state.
     */
    async buildDigestPayload(limit = YouTubeNotificationService.DIGEST_ITEM_CAP): Promise<any[]> {
        const items = await this.ytRepo.getPendingItems();
        return (items || [])
            .sort((a, b) => String(a.channel_name || a.channel_id).localeCompare(String(b.channel_name || b.channel_id)))
            .slice(0, Math.max(1, limit));
    }

    /**
     * Send ONE daily digest message per integration target. Bundles up to one
     * (newest, not-yet-shown) video per channel; skips entirely when no channel
     * has a new video. Only the items actually included in the message get
     * their `last_digest_video_id` advanced — a capped-out channel simply rolls
     * into the next digest.
     */
    async sendDigest(): Promise<{ sent: number, totalItems: number }> {
        const raw = await this.buildDigestPayload();
        if (!raw.length) {
            Logger.info('YOUTUBE_DIGEST', 'No new videos to digest; skipping.');
            await Promise.resolve(this.ytRepo.setDigestLastRun?.()).catch(() => {});
            return { sent: 0, totalItems: 0 };
        }

        // Enrich with video stats/thumbnails/duration so the recorded digest
        // history is rich and self-contained (the /digest page renders it with
        // no extra API calls). Non-critical: a failure sends unenriched.
        let items = raw;
        try {
            const details = await this.ytClient.getVideoDetails(raw.map((i: any) => i.video_id));
            items = YouTubeNotificationService.mergeVideoDetails(raw, details);
        } catch (error: any) {
            Logger.warn('YOUTUBE_DIGEST', `Digest enrichment failed; sending unenriched. | Context: ${error?.message}`);
        }

        Logger.info('YOUTUBE_DIGEST', `Sending digest with ${items.length} channel(s).`);
        await Promise.allSettled([
            this.discordNotifier.sendYoutubeDigest?.(items),
            this.mattermostNotifier.sendYoutubeDigest?.(items),
        ]);

        // Persist the sent digest so chat (`!digest`) and admin can replay the
        // most recent one exactly as it was delivered. Non-critical: a history
        // write failure must never fail the digest itself.
        await Promise.resolve(this.ytRepo.recordDigest?.(items)).catch((err: any) =>
            Logger.warn('YOUTUBE_DIGEST', `Failed to record digest history. | Context: ${err?.message}`));

        for (const item of items) {
            await this.ytRepo.clearPendingForChannel(item.channel_id);
            await this.ytRepo.updateChannelLastDigestVideoByChannelId(item.channel_id, item.video_id);
        }
        await Promise.resolve(this.ytRepo.setDigestLastRun?.()).catch(() => {});
        Logger.info('YOUTUBE_DIGEST', `Digest complete: ${items.length} channel(s) included.`);
        return { sent: 1, totalItems: items.length };
    }

    /**
     * Merge YouTube Data API video details into digest payload items (pure,
     * exported for tests). `details` is the Map from `getVideoDetails`. Any
     * item without a match is returned unchanged.
     */
    static mergeVideoDetails(items: any[], details: Map<string, any>): any[] {
        return (items || []).map((it: any) => {
            const d = details && details.get(String(it.video_id || ''));
            if (!d) return it;
            return {
                ...it,
                thumbnail: d.thumbnail || it.thumbnail || null,
                duration_seconds: d.durationSeconds,
                is_short: d.isShort || it.is_short || false,
                published_at: d.publishedAt || it.published_at || null,
                view_count: d.viewCount,
                like_count: d.likeCount,
                comment_count: d.commentCount,
            };
        });
    }

    /**
     * Record a feed event for a new upload or live. Lives -> `youtube_live`,
     * everything else -> `youtube_upload`. Fire-and-forget semantics: wrapped
     * so a feed write failure is logged but never fails the channel scan.
     */
    private async recordFeedEvent(channel: any, video: any) {
        if (!this.feedRepo?.recordEvent) return;
        try {
            await this.feedRepo.recordEvent({
                type: video.isLive ? 'youtube_live' : 'youtube_upload',
                actor: channel.streamer_id,
                payload: {
                    video_id: video.videoId,
                    title: video.title || '',
                    url: video.url || '',
                    thumbnail: video.thumbnail || null,
                    is_live: !!video.isLive,
                    is_short: !!video.isShort,
                    view_count: Number(video.viewCount) || 0,
                    channel_name: channel.channel_name || '',
                },
                occurredAt: video.publishedAt || undefined,
                dedupKey: video.videoId,
            });
        } catch (err: any) {
            Logger.warn('YOUTUBE', `Feed event failed for ${channel.channel_name}. | Context: ${err?.message}`);
        }
    }

    private async notifyNewVideo(channel: any, video: any) {
        const streamerData = {
            user_name: channel.channel_name,
            user_login: channel.streamer_id,
            title: video.title,
            url: video.url,
            thumbnail_url: video.thumbnail
        };

        const tasks: any[] = [
            this.discordNotifier.notify(streamerData, false, '', 'YOUTUBE_VIDEO'),
            this.mattermostNotifier.notify(streamerData, false, '', 'YOUTUBE_VIDEO')
        ];

        // Echo YouTube lives to the streamer's Twitch chat (if connected).
        if (video.isLive && this.twitchChatClient?.sendMessage) {
            tasks.push(this.twitchChatClient.sendMessage(channel.streamer_id, `🔴 ${video.title} — ${video.url}`));
        }

        // Fan out live alerts to the users who follow this channel. Isolated:
        // a subscriber failure must never fail the YouTube scan.
        if (video.isLive && this.notificationDispatch?.dispatch) {
            tasks.push(Promise.resolve(this.notificationDispatch.dispatch({
                type: 'youtube_live',
                streamerUsername: String(channel.streamer_id || '').toLowerCase(),
                eventKey: String(video.videoId || ''),
                channelName: String(channel.channel_name || channel.streamer_id || 'channel'),
                title: String(video.title || ''),
                url: String(video.url || ''),
            })).catch((err: any) => Logger.warn('NOTIFY_USERS', `YouTube live fan-out failed | Context: ${err?.message}`)));
        }

        await Promise.allSettled(tasks);
    }
}

/**
 * Enrich ONE stored digest row: fetch stats for any items missing `view_count`,
 * persist the merged items, and return them (or null when nothing needed
 * enriching). Used by the /digest render path (lazy refresh-on-view, cached by
 * persistence) and the one-off backfill. Module-level so the route & scripts
 * share it.
 */
export async function enrichDigestRow(ytRepo: YouTubeStateRepository, ytClient: YouTubeClient, row: { id: number, items: any[] }): Promise<any[] | null> {
    const items = (row.items || []) as any[];
    const missing = items.filter((i: any) => i.view_count == null && i.video_id);
    if (!missing.length) return null;
    const details = await ytClient.getVideoDetails(missing.map((i: any) => i.video_id));
    if (!missing.some((i: any) => details.has(String(i.video_id)))) return null;
    const merged = YouTubeNotificationService.mergeVideoDetails(items, details);
    await ytRepo.updateDigestItems(row.id, merged);
    return merged;
}

/**
 * One-off backfill across ALL stored digests (idempotent). The /digest render
 * path already refreshes the rows it shows; this whole-history sweep is for
 * ops/scripts. Safe to re-run.
 */
export async function backfillDigestStatsInRepo(ytRepo: YouTubeStateRepository, ytClient: YouTubeClient): Promise<{ rows: number, items: number }> {
    let rows = 0;
    let enriched = 0;
    let before: number | null = null;
    for (;;) {
        const page = await ytRepo.getDigests({ limit: 100, beforeId: before });
        if (!page.length) break;
        for (const row of page) {
            const merged = await enrichDigestRow(ytRepo, ytClient, row);
            if (!merged) continue;
            rows += 1;
            enriched += (row.items || []).filter((i: any) => i.view_count == null && i.video_id).length;
        }
        if (page.length < 100) break;
        const oldest = page[page.length - 1];
        if (oldest) before = oldest.id;
    }
    return { rows, items: enriched };
}
