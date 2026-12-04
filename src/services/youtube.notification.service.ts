import { YouTubeClient } from '../clients/youtube.client';
import { YouTubeStateRepository } from '../youtubeStateRepository';
import { DiscordNotifier } from './discord.notifier';
import { MattermostNotifier } from './mattermost.notifier';
import { Logger } from './logger.service';

/**
 * YouTube delivery policy:
 *  - **Lives** alert IMMEDIATELY (like Twitch go-live), deduped per channel via
 *    `last_notified_video_id`, gated by the channel's `notification_type`.
 *  - **Everything else** (regular videos + shorts) is QUEUED into
 *    `youtube_pending` and delivered as ONE daily digest per streamer by
 *    `sendDigest()` — at most one YouTube notification per streamer per day.
 */
export class YouTubeNotificationService {
    private ytClient: YouTubeClient;
    private ytRepo: YouTubeStateRepository;
    private discordNotifier: DiscordNotifier;
    private mattermostNotifier: MattermostNotifier;
    private twitchChatClient: any;

    constructor(
        ytRepo: YouTubeStateRepository,
        discordNotifier: DiscordNotifier,
        mattermostNotifier: MattermostNotifier,
        twitchChatClient?: any
    ) {
        this.ytRepo = ytRepo;
        this.discordNotifier = discordNotifier;
        this.mattermostNotifier = mattermostNotifier;
        this.twitchChatClient = twitchChatClient;
        this.ytClient = new YouTubeClient();
    }

    async checkAllChannels() {
        if (!this.ytClient['apiKey']) {
            if (process.env.DEBUG === 'true') {
                Logger.debug('YOUTUBE', 'Skipping scan because YOUTUBE_API_KEY is missing.');
            }
            return;
        }

        Logger.info('YOUTUBE', 'Starting scan of enabled YouTube channels...');
        const channels = await this.ytRepo.getEnabledChannels();

        for (const channel of channels) {
            try {
                await this.checkChannel(channel);
            } catch (err: any) {
                Logger.error('YOUTUBE', `Error checking channel ${channel.channel_name}: ${err.message}`, err);
            }
        }

        // Retention: keep the queue bounded even if the digest is disabled.
        await Promise.resolve(this.ytRepo.prunePending?.(7)).catch(() => {});
    }

    /**
     * Scan a single channel:
     *  - newest upload is a LIVE stream  -> immediate notification (if the
     *    channel's notification_type allows it) + advance the dedup pointer
     *  - newest upload is a video/short  -> queue it (and recent shorts) into
     *    the daily digest; never notifies immediately, never advances
     *    `last_notified_video_id` (that stays a live-only dedup marker)
     */
    async checkChannel(channel: any): Promise<{ status: string, queued?: number }> {
        const details = await this.ytClient.fetchChannelDetails(channel.channel_id);
        const { newest, shorts } = await this.ytClient.getLatestVideoAndShorts(details.uploadsPlaylistId, channel.url);
        if (!newest) {
            Logger.info('YOUTUBE', `No detectable uploads for ${channel.channel_name}; skipping.`);
            return { status: 'no-content' };
        }

        if (newest.isLive) {
            if (newest.videoId === channel.last_notified_video_id) {
                return { status: 'already-notified' };
            }
            if (channel.notification_type === 'live') {
                // Default: live streams alert immediately (like Twitch go-live),
                // then the dedup pointer advances so the scan stops re-detecting.
                Logger.info('YOUTUBE', `New LIVE detected for ${channel.channel_name}: ${newest.title}`);
                await this.notifyNewVideo(channel, newest);
                await this.ytRepo.updateChannelVideoId(channel.id, newest.videoId);
                return { status: 'notified-live' };
            }
            // notification_type === 'all': even lives wait for the daily digest,
            // so queue the live alongside videos/shorts (UNIQUE(channel_id,
            // video_id) keeps repeated scans idempotent).
            await this.ytRepo.queuePendingVideo({
                streamer_id: channel.streamer_id,
                channel_id: channel.channel_id,
                channel_name: channel.channel_name,
                video_id: newest.videoId,
                title: newest.title,
                url: newest.url,
                thumbnail: newest.thumbnail || null,
                published_at: newest.publishedAt || null,
            });
            Logger.info('YOUTUBE', `Queued LIVE for ${channel.channel_name} into the daily digest (notification_type "all").`);
            return { status: 'queued-live' };
        }

        // Non-live upload (video or short) -> daily digest queue.
        let queued = 0;
        for (const v of [newest, ...(shorts || [])]) {
            if (!v || !v.videoId || v.isLive) continue;
            await this.ytRepo.queuePendingVideo({
                streamer_id: channel.streamer_id,
                channel_id: channel.channel_id,
                channel_name: channel.channel_name,
                video_id: v.videoId,
                title: v.title,
                url: v.url,
                thumbnail: v.thumbnail || null,
                published_at: v.publishedAt || null,
            });
            queued++;
        }
        if (queued > 0) {
            Logger.info('YOUTUBE', `Queued ${queued} new upload(s) for ${channel.channel_name} into the daily YouTube digest.`);
        }
        return { status: 'queued', queued };
    }

    /**
     * Deliver the daily YouTube digest: one message per streamer that has
     * pending (non-live, not-yet-consumed) uploads, across all their channels.
     * Streamers with nothing pending get no message — guaranteeing the "at most
     * one notification per streamer per day" contract (the scheduler fires this
     * once per day and consumption removes what was sent).
     */
    async sendDigest(): Promise<{ sent: number, totalItems: number }> {
        const grouped = await this.ytRepo.getPendingGroupedByStreamer();
        const streamers = Object.keys(grouped);
        if (!streamers.length) {
            Logger.info('YOUTUBE_DIGEST', 'No pending YouTube uploads; skipping digest.');
            await Promise.resolve(this.ytRepo.setDigestLastRun?.()).catch(() => {});
            return { sent: 0, totalItems: 0 };
        }

        let sent = 0;
        let totalItems = 0;
        for (const streamer of streamers) {
            const items = grouped[streamer] || [];
            if (!items.length) continue;
            totalItems += items.length;

            // Cap the message so a long backlog doesn't blow up the embed; older
            // queued items beyond the cap simply roll into the next digest.
            const limited = items.slice(0, 24);
            Logger.info('YOUTUBE_DIGEST', `Sending digest for ${streamer} (${items.length} pending upload(s), sending ${limited.length}).`);

            await Promise.allSettled([
                this.discordNotifier.sendYoutubeDigest?.(streamer, limited),
                this.mattermostNotifier.sendYoutubeDigest?.(streamer, limited),
            ]);

            await this.ytRepo.consumePendingForStreamer(streamer, limited.map((i) => i.video_id));
            sent++;
        }

        await Promise.resolve(this.ytRepo.setDigestLastRun?.()).catch(() => {});
        await Promise.resolve(this.ytRepo.prunePending?.(7)).catch(() => {});
        Logger.info('YOUTUBE_DIGEST', `Digest complete: sent ${sent} digest(s) covering ${totalItems} upload(s).`);
        return { sent, totalItems };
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

        await Promise.allSettled(tasks);
    }
}
