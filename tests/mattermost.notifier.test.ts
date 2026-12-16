import axios from 'axios';
import { MattermostNotifier } from '../src/services/mattermost.notifier';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

const flushAsync = () => new Promise(resolve => setImmediate(resolve));

function buildStateRepo(rows: any[], actionRows?: any[]) {
    return {
        getMattermostConfigs: jest.fn().mockResolvedValue(rows),
        getActionChannels: jest.fn().mockResolvedValue(actionRows || []),
    };
}

describe('MattermostNotifier.broadcast', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockedAxios.post.mockResolvedValue({ data: {} });
    });

    it('only sends broadcasts to the explicitly chosen channels (no fan-out)', async () => {
        const stateRepo = buildStateRepo([
            { id: 1, server_url: 'https://a.example', channel_id: 'on', bot_token: 'b1', webhook_token: 'w1', is_active: 1, label: 'A' },
            { id: 2, server_url: 'https://b.example', channel_id: 'off', bot_token: 'b2', webhook_token: 'w2', is_active: 1, label: 'B' },
        ]);
        const notifier = new MattermostNotifier(stateRepo);

        await notifier.broadcast('Scheduled announcement', [{ server_url: 'https://a.example', channel_id: 'on' }]);

        const posts = mockedAxios.post.mock.calls.filter((c) => String(c[0]).includes('/api/v4/posts'));
        expect(posts).toHaveLength(1);
        expect(String(posts[0][0])).toContain('https://a.example');
    });

    it('formats the broadcast as a Mattermost attachment', async () => {
        const stateRepo = buildStateRepo([
            { id: 1, server_url: 'https://a.example', channel_id: 'on', bot_token: 'b1', webhook_token: 'w1', is_active: 1, label: 'A' },
        ]);
        const notifier = new MattermostNotifier(stateRepo);

        await notifier.broadcast('Scheduled announcement', [{ server_url: 'https://a.example', channel_id: 'on' }]);

        const posts = mockedAxios.post.mock.calls.filter((c) => String(c[0]).includes('/api/v4/posts'));
        expect(posts).toHaveLength(1);
        const payload = posts[0]![1] as any;
        expect(payload.channel_id).toBe('on');
        expect(Array.isArray(payload.props?.attachments)).toBe(true);
        expect(payload.props.attachments[0]).toMatchObject({ title: 'Community Announcement', color: '#a970ff' });
    });

    it('posts a threaded reply under the main post (root_id = created post id)', async () => {
        const stateRepo = buildStateRepo(
            [
                { id: 1, server_url: 'https://a.example', channel_id: 'on', bot_token: 'b1', webhook_token: 'w1', is_active: 1, label: 'A' },
            ],
            [{ action: 'clips', server_url: 'https://a.example', channel_id: 'on' }],
        );
        const notifier = new MattermostNotifier(stateRepo);
        // Main post returns an id; the reply returns one too.
        mockedAxios.post
            .mockResolvedValueOnce({ data: { id: 'main-post-1' } })
            .mockResolvedValueOnce({ data: { id: 'reply-post-1' } });

        const out = await notifier.postToActionThreaded(
            'clips',
            '✂️ main',
            [{ title: 'Caption', text: 'hi' }],
            'reply',
            [{ title: 'Prompt', text: 'system…' }],
        );

        expect(out).toEqual({
            sent: 1,
            replies: 1,
            roots: [{ server_url: 'https://a.example', channel_id: 'on', post_id: 'main-post-1' }],
            uploads: { attempted: 0, ok: 0 }, // no files were given
        });
        const calls = mockedAxios.post.mock.calls.filter((c) => String(c[0]).includes('/api/v4/posts'));
        expect(calls).toHaveLength(2);
        expect((calls[0]![1] as any).root_id).toBeUndefined();       // main post
        expect((calls[1]![1] as any).root_id).toBe('main-post-1');   // threaded reply
        expect(Array.isArray((calls[1]![1] as any).props?.attachments)).toBe(true);
    });

    it('postToActionThreaded aggregates file-upload results (success + failure)', async () => {
        const stateRepo = buildStateRepo(
            [
                { id: 1, server_url: 'https://a.example', channel_id: 'on', bot_token: 'b1', webhook_token: 'w1', is_active: 1, label: 'A' },
            ],
            [{ action: 'clips', server_url: 'https://a.example', channel_id: 'on' }],
        );
        const files = [
            { name: 'frame-1.png', buffer: Buffer.from('png1'), contentType: 'image/png' },
            { name: 'frame-2.png', buffer: Buffer.from('png2'), contentType: 'image/png' },
            { name: 'frame-3.png', buffer: Buffer.from('png3'), contentType: 'image/png' },
        ];
        const notifier = new MattermostNotifier(stateRepo);

        // Success: upload → [f1,f2], then main + reply posts.
        mockedAxios.post
            .mockResolvedValueOnce({ data: { file_infos: [{ id: 'f1' }, { id: 'f2' }] } })
            .mockResolvedValueOnce({ data: { id: 'main-post-1' } })
            .mockResolvedValueOnce({ data: { id: 'reply-post-1' } });
        const ok = await notifier.postToActionThreaded('clips', '✂️ main', [{ title: 'T' }], 'reply', [], { kind: 'clip' }, files);
        expect(ok.uploads).toEqual({ attempted: 3, ok: 2, error: undefined });

        // Failure: upload rejects with 403, expect attempted>0, ok 0, error set.
        mockedAxios.post
            .mockRejectedValueOnce(Object.assign(new Error('request failed'), { response: { status: 403, data: { message: 'You do not have the appropriate permissions.' } } }))
            .mockResolvedValueOnce({ data: { id: 'main-post-2' } })
            .mockResolvedValueOnce({ data: { id: 'reply-post-2' } });
        const bad = await notifier.postToActionThreaded('clips', '✂️ main', [{ title: 'T' }], 'reply', [], undefined, files);
        expect(bad.uploads.attempted).toBe(3);
        expect(bad.uploads.ok).toBe(0);
        expect(bad.uploads.error).toContain('403');
        expect(bad.uploads.error).toContain('permissions');
    });

    it('sends to no one when no channels are selected for the announcement', async () => {
        const stateRepo = buildStateRepo([
            { id: 1, server_url: 'https://c.example', channel_id: 'c1', bot_token: 'b1', webhook_token: 'w1', is_active: 1, label: 'C' },
        ]);
        const notifier = new MattermostNotifier(stateRepo);

        await notifier.broadcast('Scheduled announcement', []);

        const posts = mockedAxios.post.mock.calls.filter((c) => String(c[0]).includes('/api/v4/posts'));
        expect(posts).toHaveLength(0);
    });

    it('never fans out to every config when no targets are passed', async () => {
        const stateRepo = buildStateRepo([
            { id: 1, server_url: 'https://d.example', channel_id: 'd1', bot_token: 'b1', webhook_token: 'w1', is_active: 1, label: 'D' },
        ]);
        const notifier = new MattermostNotifier(stateRepo);

        await notifier.broadcast('Scheduled announcement');

        const posts = mockedAxios.post.mock.calls.filter((c) => String(c[0]).includes('/api/v4/posts'));
        expect(posts).toHaveLength(0);
    });
});

describe('MattermostNotifier.sendYoutubeDigest', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockedAxios.post.mockResolvedValue({ data: {} });
    });

    it('only sends the digest to the channels assigned to the youtube action', async () => {
        const stateRepo = buildStateRepo(
            [
                { id: 1, server_url: 'https://a.example', channel_id: 'x', bot_token: 'b1', webhook_token: 'w1', is_active: 1, label: 'A' },
                { id: 2, server_url: 'https://b.example', channel_id: 'y', bot_token: 'b2', webhook_token: 'w2', is_active: 1, label: 'B' },
            ],
            [{ action: 'youtube', server_url: 'https://a.example', channel_id: 'digest-1' }],
        );
        const notifier = new MattermostNotifier(stateRepo);

        await notifier.sendYoutubeDigest([
            { channel_id: 'UC1', channel_name: 'Chan', video_id: 'v1', title: 'One', url: 'https://www.youtube.com/watch?v=v1' },
        ]);

        const posts = mockedAxios.post.mock.calls.filter((c) => String(c[0]).includes('/api/v4/posts'));
        expect(posts).toHaveLength(1);
        expect(String(posts[0][0])).toContain('https://a.example');
        expect(posts[0][1]).toHaveProperty('channel_id', 'digest-1');
    });

    it('sends nothing when no channel is assigned to the youtube action', async () => {
        const stateRepo = buildStateRepo(
            [{ id: 1, server_url: 'https://a.example', channel_id: 'x', bot_token: 'b1', webhook_token: 'w1', is_active: 1, label: 'A' }],
            [],
        );
        const notifier = new MattermostNotifier(stateRepo);

        await notifier.sendYoutubeDigest([
            { channel_id: 'UC1', channel_name: 'Chan', video_id: 'v1', title: 'One', url: 'https://www.youtube.com/watch?v=v1' },
        ]);

        const posts = mockedAxios.post.mock.calls.filter((c) => String(c[0]).includes('/api/v4/posts'));
        expect(posts).toHaveLength(0);
    });
});

describe('MattermostNotifier config loading', () => {
    it('defaults notifyBroadcasts to enabled when the DB field is missing', async () => {
        const stateRepo = buildStateRepo([
            { id: 1, server_url: 'https://a.example', channel_id: 'c1', bot_token: 'b1', webhook_token: 'w1', is_active: 1, notify_twitch: 1, notify_youtube: 0, label: 'Legacy' },
        ]);
        const notifier = new MattermostNotifier(stateRepo);
        await notifier.initializeServers();
        const servers = (notifier as any).servers;
        expect(servers).toHaveLength(1);
        expect(servers[0].notifyBroadcasts).toBe(true);
        flushAsync();
    });
});

describe('MattermostNotifier.remindFriendsDigest — channel-owned friends digest', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockedAxios.post.mockResolvedValue({ data: {} });
    });

    function repoFor(rows: any[], actionRows?: any[]) {
        return {
            getMattermostConfigs: jest.fn().mockResolvedValue(rows),
            getActionChannels: jest.fn().mockResolvedValue(actionRows || []),
            getRecapLastSent: jest.fn().mockResolvedValue(null),
            setRecapLastSent: jest.fn(),
            getRecapState: jest.fn().mockResolvedValue({ lastSentAt: null, lastSnapshot: null }),
            saveRecap: jest.fn().mockResolvedValue(undefined),
            getGoLivePing: jest.fn().mockResolvedValue(null),
            recordGoLivePing: jest.fn().mockResolvedValue(undefined),
            recordNotification: jest.fn(),
            bumpNotificationVolume: jest.fn(),
        };
    }

    it('posts one grouped digest to every assigned live channel, recorded per streamer', async () => {
        const stateRepo = repoFor(
            [
                { id: 1, server_url: 'https://a.example', channel_id: 'live-1', bot_token: 'b1', webhook_token: 'w1', is_active: 1, label: 'A' },
                { id: 2, server_url: 'https://b.example', channel_id: 'live-1', bot_token: 'b2', webhook_token: 'w2', is_active: 1, label: 'B' },
            ],
            [
                { action: 'live', server_url: 'https://a.example', channel_id: 'on' },
                { action: 'live', server_url: 'https://b.example', channel_id: 'digest-1' },
            ],
        );
        const notifier = new MattermostNotifier(stateRepo);

        await notifier.remindFriendsDigest(
            [
                { user_name: 'Alice', user_login: 'alice', title: 'A' },
                { user_name: 'Bob', user_login: 'bob', title: 'B' },
            ],
            '',
            { recurringMinutes: 240, alwaysOnMinutes: 1440, friendsDigestMinutes: 60, friendsDigestHeartbeatMinutes: 1440, friendsDigestQuietMinutes: 60 },
        );

        const posts = mockedAxios.post.mock.calls.filter((c) => String(c[0]).includes('/api/v4/posts'));
        expect(posts).toHaveLength(2);
        expect(String(posts[0][0])).toContain('https://a.example');
        expect(posts[0][1]).toHaveProperty('channel_id', 'on');
        expect((posts[0][1] as any).message).toContain('Friends live ★★ 2');
        expect(stateRepo.recordNotification).toHaveBeenCalledTimes(4); // 2 streamers × 2 channels
        expect(stateRepo.saveRecap).toHaveBeenCalledWith('mattermost', 'on', 'friends', expect.any(String));
        expect(stateRepo.saveRecap).toHaveBeenCalledWith('mattermost', 'digest-1', 'friends', expect.any(String));
        expect(stateRepo.setRecapLastSent).not.toHaveBeenCalled(); // 247-only now
    });

    it('skips a channel with an unchanged set sent recently (no news, under heartbeat)', async () => {
        const stateRepo = repoFor(
            [{ id: 1, server_url: 'https://a.example', channel_id: 'live-1', bot_token: 'b1', webhook_token: 'w1', is_active: 1, label: 'A' }],
            [{ action: 'live', server_url: 'https://a.example', channel_id: 'on' }],
        );
        stateRepo.getRecapState.mockResolvedValue({
            lastSentAt: new Date().toISOString(),
            lastSnapshot: JSON.stringify({ alice: { title: 'A', game: '', startedAt: '' } }),
        });
        const notifier = new MattermostNotifier(stateRepo);

        await notifier.remindFriendsDigest(
            [{ user_name: 'Alice', user_login: 'alice', title: 'A' }],
            '',
            { recurringMinutes: 240, alwaysOnMinutes: 1440, friendsDigestMinutes: 60, friendsDigestHeartbeatMinutes: 1440, friendsDigestQuietMinutes: 60 },
        );

        const posts = mockedAxios.post.mock.calls.filter((c) => String(c[0]).includes('/api/v4/posts'));
        expect(posts).toHaveLength(0);
        expect(stateRepo.recordNotification).not.toHaveBeenCalled();
        expect(stateRepo.saveRecap).not.toHaveBeenCalled();
    });
});
