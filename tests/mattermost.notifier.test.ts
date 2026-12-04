import axios from 'axios';
import { MattermostNotifier } from '../src/services/mattermost.notifier';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

const flushAsync = () => new Promise(resolve => setImmediate(resolve));

function buildStateRepo(rows: any[]) {
    return {
        getMattermostConfigs: jest.fn().mockResolvedValue(rows),
    };
}

describe('MattermostNotifier.broadcast', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        process.env.MATTERMOST_BOTS = '';
        mockedAxios.post.mockResolvedValue({ data: {} });
    });

    it('only sends broadcasts to servers with broadcasts enabled', async () => {
        const stateRepo = buildStateRepo([
            { id: 1, server_url: 'https://a.example', channel_id: 'on', bot_token: 'b1', webhook_token: 'w1', is_active: 1, notify_twitch: 1, notify_youtube: 0, notify_broadcasts: 1, label: 'A' },
            { id: 2, server_url: 'https://b.example', channel_id: 'off', bot_token: 'b2', webhook_token: 'w2', is_active: 1, notify_twitch: 1, notify_youtube: 0, notify_broadcasts: 0, label: 'B' },
        ]);
        const notifier = new MattermostNotifier(stateRepo);

        await notifier.broadcast('Scheduled announcement');

        const posts = mockedAxios.post.mock.calls.filter((c) => String(c[0]).includes('/api/v4/posts'));
        expect(posts).toHaveLength(1);
        expect(String(posts[0][0])).toContain('https://a.example');
    });

    it('sends to no one when every server has broadcasts disabled', async () => {
        const stateRepo = buildStateRepo([
            { id: 1, server_url: 'https://c.example', channel_id: 'c1', bot_token: 'b1', webhook_token: 'w1', is_active: 1, notify_twitch: 1, notify_youtube: 1, notify_broadcasts: 0, label: 'C' },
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
        process.env.MATTERMOST_BOTS = '';
        mockedAxios.post.mockResolvedValue({ data: {} });
    });

    it('only sends the digest to servers with YouTube notifications enabled', async () => {
        const stateRepo = buildStateRepo([
            { id: 1, server_url: 'https://a.example', channel_id: 'on', bot_token: 'b1', webhook_token: 'w1', is_active: 1, notify_twitch: 1, notify_youtube: 1, notify_broadcasts: 1, label: 'A' },
            { id: 2, server_url: 'https://b.example', channel_id: 'off', bot_token: 'b2', webhook_token: 'w2', is_active: 1, notify_twitch: 1, notify_youtube: 0, notify_broadcasts: 0, label: 'B' },
        ]);
        const notifier = new MattermostNotifier(stateRepo);

        await notifier.sendYoutubeDigest([
            { channel_id: 'UC1', channel_name: 'Chan', video_id: 'v1', title: 'One', url: 'https://www.youtube.com/watch?v=v1' },
        ]);

        const posts = mockedAxios.post.mock.calls.filter((c) => String(c[0]).includes('/api/v4/posts'));
        expect(posts).toHaveLength(1);
        expect(String(posts[0][0])).toContain('https://a.example');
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
