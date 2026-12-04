import { YouTubeNotificationService } from '../src/services/youtube.notification.service';

function makeService(opts: { apiKey?: string } = {}) {
    if (opts.apiKey !== undefined) {
        process.env.YOUTUBE_API_KEY = opts.apiKey;
    } else {
        delete process.env.YOUTUBE_API_KEY;
    }
    process.env.DEBUG = 'false';

    const discordNotifier = { notify: jest.fn(), sendYoutubeDigest: jest.fn() } as any;
    const mattermostNotifier = { notify: jest.fn(), sendYoutubeDigest: jest.fn() } as any;
    const ytRepo = {
        getEnabledChannels: jest.fn(),
        updateChannelVideoId: jest.fn(),
        queuePendingVideo: jest.fn(),
        prunePending: jest.fn().mockResolvedValue(undefined)
    } as any;

    const service = new YouTubeNotificationService(ytRepo, discordNotifier, mattermostNotifier);
    return { service, ytRepo, discordNotifier, mattermostNotifier };
}

function stubClient(service: any, newest: { videoId: string; isLive: boolean; title?: string; url?: string; thumbnail?: string; isShort?: boolean }, shorts: any[] = []) {
    service.ytClient.fetchChannelDetails = jest.fn().mockResolvedValue({ uploadsPlaylistId: 'PL_UPLOADS' });
    service.ytClient.getLatestVideoAndShorts = jest.fn().mockResolvedValue({
        newest: {
            videoId: newest.videoId,
            isLive: newest.isLive,
            title: newest.title || 'A video',
            url: `https://www.youtube.com/watch?v=${newest.videoId}`,
            thumbnail: 'http://thumb.example/x.jpg'
        },
        shorts,
        latest: null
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

    it('queues a non-live video for the digest instead of notifying (live-only channel)', async () => {
        const { service, ytRepo, discordNotifier, mattermostNotifier } = makeService({ apiKey: 'key' });
        stubClient(service, { videoId: 'v1', isLive: false });
        ytRepo.getEnabledChannels.mockResolvedValue([
            { id: 1, streamer_id: 'chan', channel_name: 'Chan', notification_type: 'live', last_notified_video_id: null }
        ]);

        await service.checkAllChannels();

        expect(discordNotifier.notify).not.toHaveBeenCalled();
        expect(mattermostNotifier.notify).not.toHaveBeenCalled();
        expect(ytRepo.queuePendingVideo).toHaveBeenCalled();
        // Non-live content never advances the live-dedup pointer.
        expect(ytRepo.updateChannelVideoId).not.toHaveBeenCalled();
    });

    it('queues a non-live video even on an "all uploads" channel (no immediate notify)', async () => {
        const { service, ytRepo, discordNotifier, mattermostNotifier } = makeService({ apiKey: 'key' });
        stubClient(service, { videoId: 'v1', isLive: false });
        ytRepo.getEnabledChannels.mockResolvedValue([
            { id: 1, streamer_id: 'chan', channel_name: 'Chan', notification_type: 'all', last_notified_video_id: null }
        ]);

        await service.checkAllChannels();

        expect(discordNotifier.notify).not.toHaveBeenCalled();
        expect(mattermostNotifier.notify).not.toHaveBeenCalled();
        expect(ytRepo.queuePendingVideo).toHaveBeenCalledWith(expect.objectContaining({ video_id: 'v1' }));
    });

    it('notifies immediately for a live and advances the dedup pointer', async () => {
        const { service, ytRepo, discordNotifier } = makeService({ apiKey: 'key' });
        stubClient(service, { videoId: 'v2', isLive: true });
        ytRepo.getEnabledChannels.mockResolvedValue([
            { id: 2, streamer_id: 'chan', channel_name: 'Chan', notification_type: 'live', last_notified_video_id: null }
        ]);

        await service.checkAllChannels();

        expect(discordNotifier.notify).toHaveBeenCalledTimes(1);
        expect(ytRepo.updateChannelVideoId).toHaveBeenCalledWith(2, 'v2');
    });

    it('queues a live for the digest on an "all uploads" channel (no immediate alert)', async () => {
        const { service, ytRepo, discordNotifier, mattermostNotifier } = makeService({ apiKey: 'key' });
        stubClient(service, { videoId: 'v9', isLive: true });
        ytRepo.getEnabledChannels.mockResolvedValue([
            { id: 9, streamer_id: 'chan', channel_name: 'Chan', notification_type: 'all', last_notified_video_id: null }
        ]);

        await service.checkAllChannels();

        expect(discordNotifier.notify).not.toHaveBeenCalled();
        expect(mattermostNotifier.notify).not.toHaveBeenCalled();
        expect(ytRepo.queuePendingVideo).toHaveBeenCalledWith(expect.objectContaining({ video_id: 'v9' }));
        expect(ytRepo.updateChannelVideoId).not.toHaveBeenCalled();
    });

    it('skips a live whose id already matches last_notified_video_id', async () => {
        const { service, ytRepo, discordNotifier } = makeService({ apiKey: 'key' });
        stubClient(service, { videoId: 'v2', isLive: true });
        ytRepo.getEnabledChannels.mockResolvedValue([
            { id: 2, streamer_id: 'chan', channel_name: 'Chan', notification_type: 'live', last_notified_video_id: 'v2' }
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
        service.ytClient.getLatestVideoAndShorts = jest.fn().mockResolvedValue({
            newest: { videoId: 'v3', isLive: true, title: 'Live 3' },
            shorts: [],
            latest: null
        });
        ytRepo.getEnabledChannels.mockResolvedValue([
            { id: 1, streamer_id: 'a', channel_name: 'A', notification_type: 'live', last_notified_video_id: null },
            { id: 2, streamer_id: 'b', channel_name: 'B', notification_type: 'live', last_notified_video_id: null }
        ]);

        await service.checkAllChannels();

        // one channel failed, but the other still dispatched its live alert
        expect(discordNotifier.notify).toHaveBeenCalledTimes(1);
    });

    it('bundles a streamer backlog into a single digest and consumes it', async () => {
        const { service, ytRepo, discordNotifier, mattermostNotifier } = makeService({ apiKey: 'key' });
        ytRepo.getPendingGroupedByStreamer = jest.fn().mockResolvedValue({
            chan: [
                { streamer_id: 'chan', video_id: 'v1', title: 'One', url: 'u1', channel_name: 'Chan' },
                { streamer_id: 'chan', video_id: 'v2', title: 'Two', url: 'u2', channel_name: 'Chan' }
            ]
        });
        ytRepo.consumePendingForStreamer = jest.fn();
        ytRepo.setDigestLastRun = jest.fn();

        const result = await service.sendDigest();

        expect(result.sent).toBe(1);
        expect(result.totalItems).toBe(2);
        expect(discordNotifier.sendYoutubeDigest).toHaveBeenCalledWith('chan', expect.any(Array));
        expect(mattermostNotifier.sendYoutubeDigest).toHaveBeenCalledWith('chan', expect.any(Array));
        expect(ytRepo.consumePendingForStreamer).toHaveBeenCalledWith('chan', ['v1', 'v2']);
        expect(ytRepo.setDigestLastRun).toHaveBeenCalled();
    });

    it('skips the digest entirely when nothing is pending', async () => {
        const { service, ytRepo, discordNotifier } = makeService({ apiKey: 'key' });
        ytRepo.getPendingGroupedByStreamer = jest.fn().mockResolvedValue({});
        ytRepo.setDigestLastRun = jest.fn();

        const result = await service.sendDigest();

        expect(result.sent).toBe(0);
        expect(discordNotifier.sendYoutubeDigest).not.toHaveBeenCalled();
        expect(ytRepo.setDigestLastRun).toHaveBeenCalled();
    });
});
