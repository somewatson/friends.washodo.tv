import { YouTubeClient } from '../clients/youtube.client';
import { YouTubeStateRepository } from '../youtubeStateRepository';
import { DiscordNotifier } from './discord.notifier';
import { MattermostNotifier } from './mattermost.notifier';

export class YouTubeNotificationService {
    private ytClient: YouTubeClient;
    private ytRepo: YouTubeStateRepository;
    private discordNotifier: DiscordNotifier;
    private mattermostNotifier: MattermostNotifier;

    constructor(
        ytRepo: YouTubeStateRepository,
        discordNotifier: DiscordNotifier,
        mattermostNotifier: MattermostNotifier
    ) {
        this.ytRepo = ytRepo;
        this.discordNotifier = discordNotifier;
        this.mattermostNotifier = mattermostNotifier;
        this.ytClient = new YouTubeClient();
    }

    async checkAllChannels() {
        if (!this.ytClient['apiKey']) {
            if (process.env.DEBUG === 'true') {
                console.log('[YouTubeNotificationService] Skipping scan because YOUTUBE_API_KEY is missing.');
            }
            return;
        }

        console.log('[YouTubeNotificationService] Starting scan of enabled YouTube channels...');
        const channels = await this.ytRepo.getEnabledChannels();
        
        for (const channel of channels) {
            try {
                // 1. Get the uploads playlist ID for the channel
                // Since we don't store the playlist ID, we fetch it using the channel ID
                const details = await this.ytClient.fetchChannelDetails(channel.channel_id);
                const latestVideo = await this.ytClient.getLatestVideo(details.uploadsPlaylistId);

                if (!latestVideo) continue;

                // 2. Check if this is a new video
                if (latestVideo.videoId !== channel.last_notified_video_id) {
                    console.log(`[YouTubeNotificationService] New video detected for ${channel.channel_name}: ${latestVideo.title}`);
                    
                    // 3. Notify
                    await this.notifyNewVideo(channel, latestVideo);
                    
                    // 4. Update last notified ID
                    await this.ytRepo.updateChannelVideoId(channel.id, latestVideo.videoId);
                }
            } catch (err: any) {
                console.error(`[YouTubeNotificationService] Error checking channel ${channel.channel_name}: ${err.message}`);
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

        await Promise.allSettled([
            this.discordNotifier.notify(streamerData, false, '', 'YOUTUBE_VIDEO'),
            this.mattermostNotifier.notify(streamerData, false, '', 'YOUTUBE_VIDEO')
        ]);
    }
}
