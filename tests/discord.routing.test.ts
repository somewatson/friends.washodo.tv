import { DiscordNotifier } from '../src/services/discord.notifier';
import axios from 'axios';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

const flush = () => new Promise((resolve) => setImmediate(resolve));

function buildRepo(integration: any) {
    return {
        getDiscordIntegrations: jest.fn().mockResolvedValue([integration]),
        getGlobalState: jest.fn().mockResolvedValue(null),
        shouldNotify: jest.fn().mockResolvedValue(true),
        recordNotification: jest.fn(),
        markDiscordIntegrationInactive: jest.fn(),
        saveDiscordLog: jest.fn(),
        getStreamerUsernamesByCategory: jest.fn().mockResolvedValue([]),
        getBotSetting: jest.fn().mockResolvedValue(null),
    };
}

const integration = {
    guild_id: 'g1',
    channel_id: 'live-1',
    announcements_channel_id: 'digest-1',
    is_active: 1,
    notify_twitch: 1,
    notify_youtube: 1,
    notify_broadcasts: 1,
    bot_token: 'token',
    owner_id: 'me',
};

function sentToSendChannel(): string | null {
    const call = mockedAxios.post.mock.calls.find((c) => String(c[0]).endsWith('/send'));
    return call ? String((call[1] as any)?.channelId || '') : null;
}

describe('DiscordNotifier two-channel routing', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        delete process.env.DISCORD_BOTS;
        process.env.DISCORD_BOT_TOKEN = 'token';
        mockedAxios.post.mockResolvedValue({ data: { success: true } });
        mockedAxios.get.mockResolvedValue({ data: {} });
    });

    it('routes live alerts to the live channel', async () => {
        const notifier = new DiscordNotifier(buildRepo(integration));
        await flush();
        mockedAxios.post.mockClear();
        await notifier.notify({ user_name: 'alice', user_login: 'alice', title: 't', thumbnail_url: '' }, false, '', 'TWITCH_LIVE');
        expect(sentToSendChannel()).toBe('live-1');
    });

    it('routes broadcasts to the announcements channel when it is set', async () => {
        const notifier = new DiscordNotifier(buildRepo(integration));
        await flush();
        mockedAxios.post.mockClear();
        await notifier.broadcast('hello everyone');
        expect(sentToSendChannel()).toBe('digest-1');
    });

    it('routes the YouTube digest to the announcements channel', async () => {
        const notifier = new DiscordNotifier(buildRepo(integration));
        await flush();
        mockedAxios.post.mockClear();
        await notifier.sendYoutubeDigest([{ title: 'Vid', url: 'https://x.test/v', channel_name: 'c' }]);
        expect(sentToSendChannel()).toBe('digest-1');
    });

    it('falls back to the live channel when announcements is NULL', async () => {
        const notifier = new DiscordNotifier(buildRepo({ ...integration, announcements_channel_id: null }));
        await flush();
        mockedAxios.post.mockClear();
        await notifier.broadcast('no digest channel yet');
        expect(sentToSendChannel()).toBe('live-1');
    });

    it('setupGuildChannels asks the runner for both ids', async () => {
        mockedAxios.post.mockResolvedValueOnce({ data: { guildId: 'g1', liveChannelId: 'l', announcementsChannelId: 'd' } });
        const notifier = new DiscordNotifier(buildRepo(integration));
        const result = await notifier.setupGuildChannels('g1', 'live-1');
        expect(mockedAxios.post).toHaveBeenCalledWith(
            expect.stringContaining('/setup-channels'),
            { guildId: 'g1', storedLiveId: 'live-1' },
            expect.any(Object),
        );
        expect(result).toEqual({ guildId: 'g1', liveChannelId: 'l', announcementsChannelId: 'd' });
    });

    it('remindStillLive groups due streamers into one message per server', async () => {
        const repo = buildRepo(integration); // shouldNotify already resolves true
        const notifier = new DiscordNotifier(repo);
        await flush();
        mockedAxios.post.mockClear();
        await notifier.remindStillLive(
            [
                { user_name: 'Alice', user_login: 'alice', title: 'A' },
                { user_name: 'Bob', user_login: 'bob', title: 'B' },
            ],
            '',
            { recurringMinutes: 240 },
        );
        const sends = mockedAxios.post.mock.calls.filter((c) => String(c[0]).endsWith('/send'));
        expect(sends).toHaveLength(1); // one recap, not two per-streamer pings
        expect(String((sends[0][1] as any)?.embed?.title)).toContain('Still live (2)');
        expect(repo.recordNotification).toHaveBeenCalledTimes(2);
    });
});
