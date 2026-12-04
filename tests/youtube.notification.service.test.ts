import { YouTubeNotificationService } from '../src/services/youtube.notification.service';

function makeService(opts: { apiKey?: string } = {}) {
    if (opts.apiKey !== undefined) {
        process.env.YOUTUBE_API_KEY = opts.apiKey;
    } else {
        delete process.env.YOUTUBE_API_KEY;
    }
    process.env.DEBUG = 'false';

    const discordNotifier = { notify: jest.fn() } as any;
    const mattermostNotifier = { notify: jest.fn() } as any;
    const ytRepo = {
        getEnabledChannels: jest.fn(),
        updateChannelVideoId: jest.fn()
    } as any;

    const service = new YouTubeNotificationService(ytRepo, discordNotifier, mattermostNotifier);
    return { service, ytRepo, discordNotifier, mattermostNotifier };
}

function stubClient(service: any, latestVideo: { videoId: string; isLive: boolean; title?: string; url?: string; thumbnail?: string }) {
    service.ytClient.fetchChannelDetails = jest.fn().mockResolvedValue({ uploadsPlaylistId: 'PL_UPLOADS' });
    service.ytClient.getLatestVideo = jest.fn().mockResolvedValue({
        videoId: latestVideo.videoId,
        isLive: latestVideo.isLive,
        title: latestVideo.title || 'A video',
        url: `https://www.youtube.com/watch?v=${latestVideo.videoId}`,
        thumbnail: 'http://thumb.example/x.jpg'
    });
}

describe('YouTubeNotificationService', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('does not scan when the API key is missing', async () => {
        const { service, ytRepo, discordNotifier } = makeService({ apiKey: undefined });
        await service.checkAllChannels();

        expect(ytRepo.getEnabledChannels).not.toHaveBeenCalled();
        expect(discordNotifier.notify).not.toHaveBeenCalled();
    });

    it('does not notify for a "live-only" channel when the newest item is a normal video, but still advances the pointer', async () => {
        const { service, ytRepo, discordNotifier, mattermostNotifier } = makeService({ apiKey: 'key' });
        stubClient(service, { videoId: 'v1', isLive: false });
        ytRepo.getEnabledChannels.mockResolvedValue([
            { id: 1, streamer_id: 'chan', channel_name: 'Chan', notification_type: 'live', last_notified_video_id: null }
        ]);

        await service.checkAllChannels();

        expect(discordNotifier.notify).not.toHaveBeenCalled();
        expect(mattermostNotifier.notify).not.toHaveBeenCalled();
        expect(ytRepo.updateChannelVideoId).toHaveBeenCalledWith(1, 'v1');
    });

    it('notifies for a "all uploads" channel when a new video is detected', async () => {
        const { service, ytRepo, discordNotifier, mattermostNotifier } = makeService({ apiKey: 'key' });
        stubClient(service, { videoId: 'v1', isLive: false });
        ytRepo.getEnabledChannels.mockResolvedValue([
            { id: 1, streamer_id: 'chan', channel_name: 'Chan', notification_type: 'all', last_notified_video_id: null }
        ]);

        await service.checkAllChannels();

        expect(discordNotifier.notify).toHaveBeenCalledTimes(1);
        expect(mattermostNotifier.notify).toHaveBeenCalledTimes(1);
    });

    it('notifies for a "live-only" channel when the newest item is a live stream', async () => {
        const { service, ytRepo, discordNotifier } = makeService({ apiKey: 'key' });
        stubClient(service, { videoId: 'v2', isLive: true });
        ytRepo.getEnabledChannels.mockResolvedValue([
            { id: 2, streamer_id: 'chan', channel_name: 'Chan', notification_type: 'live', last_notified_video_id: null }
        ]);

        await service.checkAllChannels();

        expect(discordNotifier.notify).toHaveBeenCalledTimes(1);
        expect(ytRepo.updateChannelVideoId).toHaveBeenCalledWith(2, 'v2');
    });

    it('skips a channel whose latest video matches the last notified id', async () => {
        const { service, ytRepo, discordNotifier } = makeService({ apiKey: 'key' });
        stubClient(service, { videoId: 'v1', isLive: false });
        ytRepo.getEnabledChannels.mockResolvedValue([
            { id: 1, streamer_id: 'chan', channel_name: 'Chan', notification_type: 'all', last_notified_video_id: 'v1' }
        ]);

        await service.checkAllChannels();

        expect(discordNotifier.notify).not.toHaveBeenCalled();
        expect(ytRepo.updateChannelVideoId).not.toHaveBeenCalled();
    });

    it('isolates a failing channel from the rest of the scan', async () => {
        const { service, ytRepo, discordNotifier } = makeService({ apiKey: 'key' });
        service.ytClient.fetchChannelDetails = jest.fn()
            .mockRejectedValueOnce(new Error('boom'))
            .mockResolvedValueOnce({ uploadsPlaylistId: 'PL_2' });
        service.ytClient.getLatestVideo = jest.fn().mockResolvedValue({ videoId: 'v3', isLive: false });
        ytRepo.getEnabledChannels.mockResolvedValue([
            { id: 1, streamer_id: 'a', channel_name: 'A', notification_type: 'all', last_notified_video_id: null },
            { id: 2, streamer_id: 'b', channel_name: 'B', notification_type: 'all', last_notified_video_id: null }
        ]);

        await service.checkAllChannels();

        // one channel failed, but the other still notified
        expect(discordNotifier.notify).toHaveBeenCalledTimes(1);
    });
});
