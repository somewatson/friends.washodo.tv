import { YouTubeClient } from '../clients/youtube.client';
import { YouTubeStateRepository } from '../youtubeStateRepository';
import { DiscordNotifier } from './discord.notifier';
import { MattermostNotifier } from './mattermost.notifier';
import { Logger } from './logger.service';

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
                // 1. Get the uploads playlist ID for the channel
                const details = await this.ytClient.fetchChannelDetails(channel.channel_id);
                const latestVideo = await this.ytClient.getLatestVideo(details.uploadsPlaylistId);

                if (!latestVideo) continue;

                // 2. Check if this is a new video
                if (latestVideo.videoId !== channel.last_notified_video_id) {
                    // 3. Check if the video matches the desired notification type
                    const isLive = latestVideo.isLive;
                    const shouldNotify = channel.notification_type === 'all' || (channel.notification_type === 'live' && isLive);

                    if (shouldNotify) {
                        Logger.info('YOUTUBE', `New ${isLive ? 'LIVE' : 'VIDEO'} detected for ${channel.channel_name}: ${latestVideo.title}`);
                        
                        // Notify
                        await this.notifyNewVideo(channel, latestVideo);
                        
                        // Update last notified ID so we don't notify for the same video again
                        await this.ytRepo.updateChannelVideoId(channel.id, latestVideo.videoId);
                    } else {
                        Logger.debug('YOUTUBE', `New video detected for ${channel.channel_name}, but skipped because type is ${latestVideo.isLive ? 'video' : 'live'} and config is ${channel.notification_type}`);
                        
                        // We still update the ID so we don't keep "detecting" it as new every cycle, 
                        // even if we decided not to notify.
                        await this.ytRepo.updateChannelVideoId(channel.id, latestVideo.videoId);
                    }
                }
            } catch (err: any) {
                Logger.error('YOUTUBE', `Error checking channel ${channel.channel_name}: ${err.message}`, err);
            }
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

        await Promise.allSettled(tasks);
    }
}
