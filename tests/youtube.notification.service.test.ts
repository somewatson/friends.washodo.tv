import { YouTubeNotificationService } from '../src/services/youtube.notification.service';

function makeService(opts: { apiKey?: string, feedRepo?: any } = {}) {
    if (opts.apiKey !== undefined) {
        process.env.YOUTUBE_API_KEY = opts.apiKey;
    } else {
        delete process.env.YOUTUBE_API_KEY;
    }
    process.env.DEBUG = 'false';

    const discordNotifier = { notify: jest.fn(), sendYoutubeDigest: jest.fn().mockResolvedValue(undefined) } as any;
    const mattermostNotifier = { notify: jest.fn(), sendYoutubeDigest: jest.fn().mockResolvedValue(undefined) } as any;
    const ytRepo = {
        getEnabledChannels: jest.fn(),
        updateChannelVideoId: jest.fn(),
        upsertPendingVideo: jest.fn(),
        clearPendingForChannel: jest.fn(),
        updateChannelLastDigestVideoByChannelId: jest.fn(),
        getPendingItems: jest.fn(),
        setDigestLastRun: jest.fn(),
        recordDigest: jest.fn(),
    } as any;

    const service = new YouTubeNotificationService(ytRepo, discordNotifier, mattermostNotifier, undefined, opts.feedRepo);
    return { service, ytRepo, discordNotifier, mattermostNotifier, feedRepo: opts.feedRepo };
}

function stubClient(service: any, newest: { videoId: string; isLive: boolean; title?: string; url?: string; thumbnail?: string; isShort?: boolean }, shorts: any[] = []) {
    service.ytClient.fetchChannelDetails = jest.fn().mockResolvedValue({ uploadsPlaylistId: 'PL_UPLOADS' });
    service.ytClient.getLatestVideoAndShorts = jest.fn().mockResolvedValue({
        newest: {
            videoId: newest.videoId,
            isLive: newest.isLive,
            title: newest.title || 'A video',
            url: `https://www.youtube.com/watch?v=${newest.videoId}`,
            thumbnail: 'http://thumb.example/x.jpg',
        },
        shorts,
        latest: null,
    });
}

const baseChannel = (over: any) => ({
    id: 1,
    streamer_id: 'chan',
    channel_id: 'UCc',
    channel_name: 'Chan',
    notification_type: 'live',
    last_notified_video_id: null,
    last_digest_video_id: null,
    ...over,
});

describe('YouTubeNotificationService — scanning', () => {
    beforeEach(() => { jest.clearAllMocks(); });

    it('does not scan when the API key is missing', async () => {
        const { service, ytRepo, discordNotifier } = makeService({ apiKey: undefined });
        await service.checkAllChannels();
        expect(ytRepo.getEnabledChannels).not.toHaveBeenCalled();
        expect(discordNotifier.notify).not.toHaveBeenCalled();
    });

    it('makes the newest video this channel\'s digest candidate', async () => {
        const { service, ytRepo, discordNotifier, mattermostNotifier } = makeService({ apiKey: 'key' });
        stubClient(service, { videoId: 'v1', isLive: false });
        ytRepo.getEnabledChannels.mockResolvedValue([baseChannel({})]);

        await service.checkAllChannels();

        expect(ytRepo.upsertPendingVideo).toHaveBeenCalledWith(expect.objectContaining({ channel_id: 'UCc', video_id: 'v1' }));
        expect(discordNotifier.notify).not.toHaveBeenCalled();
        expect(mattermostNotifier.notify).not.toHaveBeenCalled();
        expect(ytRepo.updateChannelVideoId).not.toHaveBeenCalled();
    });

    it('does not re-offer a video that was already shown in a digest', async () => {
        const { service, ytRepo } = makeService({ apiKey: 'key' });
        stubClient(service, { videoId: 'v1', isLive: false });
        ytRepo.getEnabledChannels.mockResolvedValue([baseChannel({ last_digest_video_id: 'v1' })]);

        await service.checkAllChannels();

        expect(ytRepo.upsertPendingVideo).not.toHaveBeenCalled();
        expect(ytRepo.clearPendingForChannel).toHaveBeenCalledWith('UCc');
    });

    it('frames a live on an "all" channel as the digest candidate (no immediate alert)', async () => {
        const { service, ytRepo, discordNotifier, mattermostNotifier } = makeService({ apiKey: 'key' });
        stubClient(service, { videoId: 'v9', isLive: true });
        ytRepo.getEnabledChannels.mockResolvedValue([baseChannel({ notification_type: 'all' })]);

        await service.checkAllChannels();

        expect(ytRepo.upsertPendingVideo).toHaveBeenCalledWith(expect.objectContaining({ video_id: 'v9' }));
        expect(discordNotifier.notify).not.toHaveBeenCalled();
        expect(mattermostNotifier.notify).not.toHaveBeenCalled();
    });

    it('notifies immediately for a live on a "live" channel and advances the pointer', async () => {
        const { service, ytRepo, discordNotifier } = makeService({ apiKey: 'key' });
        stubClient(service, { videoId: 'v2', isLive: true });
        ytRepo.getEnabledChannels.mockResolvedValue([baseChannel({})]);

        await service.checkAllChannels();

        expect(discordNotifier.notify).toHaveBeenCalledTimes(1);
        expect(ytRepo.updateChannelVideoId).toHaveBeenCalledWith(1, 'v2');
        expect(ytRepo.upsertPendingVideo).not.toHaveBeenCalled();
    });

    it('isolates a failing channel from the rest of the scan', async () => {
        const { service, ytRepo, discordNotifier } = makeService({ apiKey: 'key' });
        service.ytClient.fetchChannelDetails = jest.fn()
            .mockRejectedValueOnce(new Error('boom'))
            .mockResolvedValueOnce({ uploadsPlaylistId: 'PL_2' });
        service.ytClient.getLatestVideoAndShorts = jest.fn().mockResolvedValue({
            newest: { videoId: 'v3', isLive: false }, shorts: [], latest: null,
        });
        ytRepo.getEnabledChannels.mockResolvedValue([
            { ...baseChannel({ id: 1, channel_id: 'UCa', channel_name: 'A' }) },
            { ...baseChannel({ id: 2, channel_id: 'UCb', channel_name: 'B' }) },
        ]);

        await service.checkAllChannels();

        // one channel failed, but the other still produced a candidate
        expect(ytRepo.upsertPendingVideo).toHaveBeenCalledTimes(1);
    });

    it('does not touch the API when the key is still the placeholder', async () => {
        const { service, ytRepo } = makeService({ apiKey: 'your_youtube_api_key_here' });
        const svc: any = service;
        await svc.checkAllChannels();
        expect(ytRepo.getEnabledChannels).not.toHaveBeenCalled();
        expect(svc.ytClient.isConfigured()).toBe(false);
    });

    it('pauses all scans after a run where EVERY channel fails (broken key — no Google spam)', async () => {
        const { service, ytRepo } = makeService({ apiKey: 'key' });
        const svc: any = service;
        // Like a rejected key: every channel call throws.
        svc.ytClient.fetchChannelDetails = jest.fn().mockRejectedValue(new Error('Request failed with status code 400'));
        svc.ytClient.getLatestVideoAndShorts = jest.fn();
        ytRepo.getEnabledChannels.mockResolvedValue([
            { ...baseChannel({ id: 1, channel_id: 'UCa', channel_name: 'A' }) },
            { ...baseChannel({ id: 2, channel_id: 'UCb', channel_name: 'B' }) },
        ]);

        await svc.checkAllChannels(); // run 1 — both fail → backoff armed
        expect(svc.backoffUntil).toBeGreaterThan(Date.now());
        expect(ytRepo.getEnabledChannels).toHaveBeenCalledTimes(1);

        await svc.checkAllChannels(); // run 2 — skipped during backoff
        expect(ytRepo.getEnabledChannels).toHaveBeenCalledTimes(1);
    });

    it('a fully successful run resets the failure counter', async () => {
        const { service, ytRepo } = makeService({ apiKey: 'key' });
        const svc: any = service;
        svc.ytClient.fetchChannelDetails = jest.fn().mockRejectedValue(new Error('nope'));
        svc.ytClient.getLatestVideoAndShorts = jest.fn();
        ytRepo.getEnabledChannels.mockResolvedValue([baseChannel({})]);

        await svc.checkAllChannels(); // single channel fails → api-level (all failed)
        expect(svc.backoffUntil).toBeGreaterThan(Date.now());

        // Next run succeeds → counter resets (and future runs are not skipped).
        svc.ytClient.fetchChannelDetails = jest.fn().mockResolvedValue({ uploadsPlaylistId: 'PL_OK' });
        svc.ytClient.getLatestVideoAndShorts = jest.fn().mockResolvedValue({
            newest: { videoId: 'ok', isLive: false }, shorts: [], latest: null,
        });
        // Manually clear the armed backoff to simulate the window passing.
        svc.backoffUntil = 0;

        await svc.checkAllChannels();
        expect(svc.consecutiveFailedRuns).toBe(0);
        expect(ytRepo.upsertPendingVideo).toHaveBeenCalled();
    });
});

describe('YouTubeNotificationService — feed events', () => {
    beforeEach(() => { jest.clearAllMocks(); });

    it('records a youtube_upload feed event for a new non-live upload', async () => {
        const feedRepo = { recordEvent: jest.fn().mockResolvedValue(true) } as any;
        const { service, ytRepo, feedRepo: repo } = makeService({ apiKey: 'key', feedRepo });
        stubClient(service, { videoId: 'v1', isLive: false });
        ytRepo.getEnabledChannels.mockResolvedValue([baseChannel({})]);

        await service.checkAllChannels();

        expect(repo.recordEvent).toHaveBeenCalledTimes(1);
        expect(repo.recordEvent).toHaveBeenCalledWith(expect.objectContaining({
            type: 'youtube_upload',
            actor: 'chan',
            dedupKey: 'v1',
        }));
        expect(repo.recordEvent.mock.calls[0][0].payload).toEqual(expect.objectContaining({
            video_id: 'v1',
            title: 'A video',
            is_live: false,
        }));
    });

    it('records a youtube_live feed event for a new live on a "live" channel', async () => {
        const feedRepo = { recordEvent: jest.fn().mockResolvedValue(true) } as any;
        const { service, ytRepo, feedRepo: repo } = makeService({ apiKey: 'key', feedRepo });
        stubClient(service, { videoId: 'v2', isLive: true });
        ytRepo.getEnabledChannels.mockResolvedValue([baseChannel({})]);

        await service.checkAllChannels();

        expect(repo.recordEvent).toHaveBeenCalledWith(expect.objectContaining({
            type: 'youtube_live',
            dedupKey: 'v2',
        }));
    });

    it('records a youtube_live event even when the live becomes a digest candidate ("all" channel)', async () => {
        const feedRepo = { recordEvent: jest.fn().mockResolvedValue(true) } as any;
        const { service, ytRepo, feedRepo: repo } = makeService({ apiKey: 'key', feedRepo });
        stubClient(service, { videoId: 'v9', isLive: true });
        ytRepo.getEnabledChannels.mockResolvedValue([baseChannel({ notification_type: 'all' })]);

        await service.checkAllChannels();

        expect(repo.recordEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'youtube_live', dedupKey: 'v9' }));
    });

    it('does not record feed events when no feed repo is wired', async () => {
        const { service, ytRepo, feedRepo } = makeService({ apiKey: 'key' });
        stubClient(service, { videoId: 'v1', isLive: false });
        ytRepo.getEnabledChannels.mockResolvedValue([baseChannel({})]);

        await service.checkAllChannels();

        expect(feedRepo).toBeUndefined();
        // The existing notification behavior still runs.
        expect(ytRepo.upsertPendingVideo).toHaveBeenCalledTimes(1);
    });
});

describe('YouTubeNotificationService — digest', () => {
    beforeEach(() => { jest.clearAllMocks(); });

    const pendingItem = (channelId: string, name: string, videoId: string) => ({
        id: channelId, streamer_id: 'chan', channel_id: channelId, channel_name: name,
        video_id: videoId, title: `Vid ${videoId}`, url: `https://www.youtube.com/watch?v=${videoId}`,
        thumbnail: null, published_at: null, detected_at: '2026-12-04T00:00:00.000Z',
    });

    it('sends ONE digest message per notifier with one item per channel, then advances pointers', async () => {
        const { service, ytRepo, discordNotifier, mattermostNotifier } = makeService({ apiKey: 'key' });
        ytRepo.getPendingItems.mockResolvedValue([pendingItem('UCa', 'Alpha', 'v1'), pendingItem('UCb', 'Beta', 'v2')]);

        const result = await service.sendDigest();

        expect(result).toEqual({ sent: 1, totalItems: 2 });
        expect(discordNotifier.sendYoutubeDigest).toHaveBeenCalledTimes(1);
        expect(discordNotifier.sendYoutubeDigest).toHaveBeenCalledWith(expect.arrayContaining([
            expect.objectContaining({ channel_id: 'UCa', video_id: 'v1' }),
            expect.objectContaining({ channel_id: 'UCb', video_id: 'v2' }),
        ]));
        expect(mattermostNotifier.sendYoutubeDigest).toHaveBeenCalledTimes(1);
        // The sent digest is recorded so chat (`!digest`) can replay it.
        expect(ytRepo.recordDigest).toHaveBeenCalledTimes(1);
        expect(ytRepo.recordDigest).toHaveBeenCalledWith(expect.arrayContaining([
            expect.objectContaining({ channel_id: 'UCa', video_id: 'v1' }),
            expect.objectContaining({ channel_id: 'UCb', video_id: 'v2' }),
        ]));
        // Included channels get their pointer advanced + candidate cleared.
        expect(ytRepo.clearPendingForChannel).toHaveBeenCalledWith('UCa');
        expect(ytRepo.clearPendingForChannel).toHaveBeenCalledWith('UCb');
        expect(ytRepo.updateChannelLastDigestVideoByChannelId).toHaveBeenCalledWith('UCa', 'v1');
        expect(ytRepo.updateChannelLastDigestVideoByChannelId).toHaveBeenCalledWith('UCb', 'v2');
        expect(ytRepo.setDigestLastRun).toHaveBeenCalled();
    });

    it('sends nothing when no channel has a new video', async () => {
        const { service, ytRepo, discordNotifier, mattermostNotifier } = makeService({ apiKey: 'key' });
        ytRepo.getPendingItems.mockResolvedValue([]);

        const result = await service.sendDigest();

        expect(result).toEqual({ sent: 0, totalItems: 0 });
        expect(discordNotifier.sendYoutubeDigest).not.toHaveBeenCalled();
        expect(mattermostNotifier.sendYoutubeDigest).not.toHaveBeenCalled();
        // An empty run must NOT overwrite the last recorded digest.
        expect(ytRepo.recordDigest).not.toHaveBeenCalled();
        expect(ytRepo.setDigestLastRun).toHaveBeenCalled();
    });

    it('buildDigestPayload sorts by channel name and applies the cap', async () => {
        const { service, ytRepo } = makeService({ apiKey: 'key' });
        const items = [
            pendingItem('UCz', 'Zed', 'vz'),
            pendingItem('UCa', 'Alpha', 'va'),
            pendingItem('UCm', 'Mike', 'vm'),
        ];
        ytRepo.getPendingItems.mockResolvedValue(items);

        const payload = await service.buildDigestPayload(2);

        expect(payload.map((i: any) => i.channel_name)).toEqual(['Alpha', 'Mike']);
    });
});
