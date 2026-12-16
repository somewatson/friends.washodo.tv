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
        recordGoLivePing: jest.fn().mockResolvedValue(undefined),
        bumpNotificationVolume: jest.fn(),
        markDiscordIntegrationInactive: jest.fn(),
        saveDiscordLog: jest.fn(),
        getStreamerUsernamesByCategory: jest.fn().mockResolvedValue([]),
        getBotSetting: jest.fn().mockResolvedValue(null),
        getRecapLastSent: jest.fn().mockResolvedValue(null),
        setRecapLastSent: jest.fn(),
        getRecapState: jest.fn().mockResolvedValue({ lastSentAt: null, lastSnapshot: null }),
        saveRecap: jest.fn().mockResolvedValue(undefined),
        getGoLivePing: jest.fn().mockResolvedValue(null),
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
            { recurringMinutes: 240, alwaysOnMinutes: 1440 },
        );
        const sends = mockedAxios.post.mock.calls.filter((c) => String(c[0]).endsWith('/send'));
        expect(sends).toHaveLength(1); // one recap, not two per-streamer pings
        expect(String((sends[0][1] as any)?.embed?.title)).toContain('Still live ★★ 2');
        expect(repo.recordNotification).toHaveBeenCalledTimes(2);
    });

    it('remindStillLive renders one star for a single due streamer', async () => {
        const notifier = new DiscordNotifier(buildRepo(integration));
        await flush();
        mockedAxios.post.mockClear();
        await notifier.remindStillLive(
            [{ user_name: 'Solo', user_login: 'solo', title: 'S' }],
            '',
            { recurringMinutes: 240, alwaysOnMinutes: 1440 },
        );
        const sends = mockedAxios.post.mock.calls.filter((c) => String(c[0]).endsWith('/send'));
        expect(sends).toHaveLength(1);
        expect(String((sends[0][1] as any)?.embed?.title)).toContain('Still live ★ 1');
    });

    it('remindStillLive applies the 24/7 cooldown (alwaysOnMinutes) to 247 streamers', async () => {
        const notifier = new DiscordNotifier(buildRepo(integration));
        await flush();
        mockedAxios.post.mockClear();
        await notifier.remindStillLive(
            [
                { user_name: 'Always', user_login: 'always', title: 'A', category: '247' },
                { user_name: 'Normal', user_login: 'normal', title: 'N', category: 'member' },
            ],
            '',
            { recurringMinutes: 240, alwaysOnMinutes: 1440 },
        );
        const repo = (notifier as any).stateRepo;
        const alwaysArgs = repo.shouldNotify.mock.calls.find((c: any[]) => c[0] === 'always');
        const normalArgs = repo.shouldNotify.mock.calls.find((c: any[]) => c[0] === 'normal');
        expect(alwaysArgs[3]).toBe(1440); // capped to once per 24h
        expect(normalArgs[3]).toBe(240);  // recurring interval
    });

    it('liveBatch renders the star count in the go-live roundup title', async () => {
        const notifier = new DiscordNotifier(buildRepo(integration));
        await flush();
        mockedAxios.post.mockClear();
        await notifier.liveBatch([
            { user_name: 'Alice', user_login: 'alice', title: 'A' },
            { user_name: 'Bob', user_login: 'bob', title: 'B' },
            { user_name: 'Carol', user_login: 'carol', title: 'C' },
        ]);
        const sends = mockedAxios.post.mock.calls.filter((c) => String(c[0]).endsWith('/send'));
        expect(sends).toHaveLength(1);
        expect(String((sends[0][1] as any)?.embed?.title)).toContain('★★★ 3 streamers just went live');
    });
});

describe('DiscordNotifier.remind247 — daily all-24/7 recap', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        process.env.DISCORD_BOT_TOKEN = 'token';
        mockedAxios.post.mockResolvedValue({ data: { success: true } });
        mockedAxios.get.mockResolvedValue({ data: {} });
    });

    const TUNING = { recurringMinutes: 240, alwaysOnMinutes: 1440 };

    it('never sent before → one grouped recap listing EVERY live 24/7 streamer, recorded', async () => {
        const repo = buildRepo(integration); // getRecapLastSent → null (due now)
        const notifier = new DiscordNotifier(repo);
        await flush();
        mockedAxios.post.mockClear();
        await notifier.remind247(
            [
                { user_name: 'Drops', user_login: 'dropscollectors', title: '24/7 drops' },
                { user_name: 'Washodo', user_login: 'washodo', title: 'VOD loop' },
            ],
            '',
            TUNING,
        );
        const sends = mockedAxios.post.mock.calls.filter((c) => String(c[0]).endsWith('/send'));
        expect(sends).toHaveLength(1); // one recap, never two per-streamer pings
        expect(String((sends[0][1] as any)?.embed?.title)).toContain('Still live ★★ 2');
        expect(String((sends[0][1] as any)?.embed?.description)).toContain('dropscollectors');
        expect(String((sends[0][1] as any)?.embed?.description)).toContain('washodo');
        expect(repo.recordNotification).toHaveBeenCalledTimes(2);
        expect(repo.setRecapLastSent).toHaveBeenCalledWith('discord', 'live-1', '247');
    });

    it('within the daily window → skipped, nothing recorded', async () => {
        const repo = buildRepo(integration);
        repo.getRecapLastSent.mockResolvedValue(new Date().toISOString()); // sent moments ago
        const notifier = new DiscordNotifier(repo);
        await flush();
        mockedAxios.post.mockClear();
        await notifier.remind247(
            [{ user_name: 'Drops', user_login: 'dropscollectors', title: '24/7 drops' }],
            '',
            TUNING,
        );
        const sends = mockedAxios.post.mock.calls.filter((c) => String(c[0]).endsWith('/send'));
        expect(sends).toHaveLength(0);
        expect(repo.recordNotification).not.toHaveBeenCalled();
        expect(repo.setRecapLastSent).not.toHaveBeenCalled();
    });

    it('window elapsed → sends again and rolls the recap_state forward', async () => {
        const repo = buildRepo(integration);
        repo.getRecapLastSent.mockResolvedValue(new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString());
        const notifier = new DiscordNotifier(repo);
        await flush();
        mockedAxios.post.mockClear();
        await notifier.remind247(
            [{ user_name: 'Washodo', user_login: 'washodo', title: 'VOD loop' }],
            '',
            TUNING,
        );
        const sends = mockedAxios.post.mock.calls.filter((c) => String(c[0]).endsWith('/send'));
        expect(sends).toHaveLength(1);
        expect(String((sends[0][1] as any)?.embed?.title)).toContain('Still live ★ 1');
        expect(repo.setRecapLastSent).toHaveBeenCalledWith('discord', 'live-1', '247');
    });
});

describe('DiscordNotifier.remindFriendsDigest — change-driven friends digest', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        process.env.DISCORD_BOT_TOKEN = 'token';
        mockedAxios.post.mockResolvedValue({ data: { success: true } });
        mockedAxios.get.mockResolvedValue({ data: {} });
    });

    const TUNING = { recurringMinutes: 240, alwaysOnMinutes: 1440, friendsDigestMinutes: 60, friendsDigestHeartbeatMinutes: 1440, friendsDigestQuietMinutes: 60 };
    const aliceSnap = { alice: { title: 'A', game: '', startedAt: '' } };

    it('never sent → one digest listing EVERY live friend, sectioned and recorded per streamer', async () => {
        const repo = buildRepo(integration); // getRecapState → never sent
        const notifier = new DiscordNotifier(repo);
        await flush();
        mockedAxios.post.mockClear();
        await notifier.remindFriendsDigest(
            [
                { user_name: 'Alice', user_login: 'alice', title: 'A' },
                { user_name: 'Bob', user_login: 'bob', title: 'B' },
            ],
            '',
            TUNING,
        );
        const sends = mockedAxios.post.mock.calls.filter((c) => String(c[0]).endsWith('/send'));
        expect(sends).toHaveLength(1); // one digest, never one per-streamer ping
        expect(String((sends[0][1] as any)?.embed?.title)).toContain('Friends live ★★ 2');
        const desc = String((sends[0][1] as any)?.embed?.description);
        expect(desc).toContain('🔥 NOW LIVE'); // never sent → everyone is new
        expect(desc).toContain('alice');
        expect(desc).toContain('bob');
        expect(repo.recordNotification).toHaveBeenCalledTimes(2);
        expect(repo.saveRecap).toHaveBeenCalledWith('discord', 'live-1', 'friends', expect.any(String));
        expect(repo.setRecapLastSent).not.toHaveBeenCalled(); // 247-only now
    });

    it('identical set + recently sent (no news, under heartbeat) → skipped, nothing recorded', async () => {
        const repo = buildRepo(integration);
        repo.getRecapState.mockResolvedValue({ lastSentAt: new Date().toISOString(), lastSnapshot: JSON.stringify(aliceSnap) });
        const notifier = new DiscordNotifier(repo);
        await flush();
        mockedAxios.post.mockClear();
        await notifier.remindFriendsDigest(
            [{ user_name: 'Alice', user_login: 'alice', title: 'A' }],
            '',
            TUNING,
        );
        const sends = mockedAxios.post.mock.calls.filter((c) => String(c[0]).endsWith('/send'));
        expect(sends).toHaveLength(0);
        expect(repo.recordNotification).not.toHaveBeenCalled();
        expect(repo.saveRecap).not.toHaveBeenCalled();
    });

    it('news within the floor → held (the roundup already announced it; digest waits)', async () => {
        const repo = buildRepo(integration);
        repo.getRecapState.mockResolvedValue({ lastSentAt: new Date().toISOString(), lastSnapshot: JSON.stringify(aliceSnap) }); // alice is news (not in snapshot)
        const notifier = new DiscordNotifier(repo);
        await flush();
        mockedAxios.post.mockClear();
        await notifier.remindFriendsDigest(
            [{ user_name: 'Alice', user_login: 'alice', title: 'A' }, { user_name: 'Carol', user_login: 'carol', title: 'C' }],
            '',
            TUNING,
        );
        const sends = mockedAxios.post.mock.calls.filter((c) => String(c[0]).endsWith('/send'));
        expect(sends).toHaveLength(0); // carol is news but the floor hasn't elapsed
        expect(repo.saveRecap).not.toHaveBeenCalled();
    });

    it('news + floor elapsed → sends with the streamer in NOW LIVE', async () => {
        const repo = buildRepo(integration);
        repo.getRecapState.mockResolvedValue({ lastSentAt: new Date(Date.now() - 90 * 60 * 1000).toISOString(), lastSnapshot: JSON.stringify(aliceSnap) }); // 90m ago (floor 60)
        const notifier = new DiscordNotifier(repo);
        await flush();
        mockedAxios.post.mockClear();
        await notifier.remindFriendsDigest(
            [{ user_name: 'Carol', user_login: 'carol', title: 'C' }],
            '',
            TUNING,
        );
        const sends = mockedAxios.post.mock.calls.filter((c) => String(c[0]).endsWith('/send'));
        expect(sends).toHaveLength(1);
        const desc = String((sends[0][1] as any)?.embed?.description);
        expect(desc).toContain('🔥 NOW LIVE');
        expect(desc).toContain('carol');
    });

    it('no news but heartbeat elapsed → heartbeat catch-up still sends', async () => {
        const repo = buildRepo(integration);
        repo.getRecapState.mockResolvedValue({ lastSentAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(), lastSnapshot: JSON.stringify(aliceSnap) }); // 3 days ago
        const notifier = new DiscordNotifier(repo);
        await flush();
        mockedAxios.post.mockClear();
        // Same live set as the snapshot (no news — "alice/A" unchanged), but
        // 3 days have passed: the heartbeat catch-up still sends.
        await notifier.remindFriendsDigest(
            [{ user_name: 'Alice', user_login: 'alice', title: 'A' }],
            '',
            TUNING,
        );
        const sends = mockedAxios.post.mock.calls.filter((c) => String(c[0]).endsWith('/send'));
        expect(sends).toHaveLength(1);
        expect(String((sends[0][1] as any)?.embed?.description)).toContain('⏳ STILL LIVE');
    });

    it('quiet window: a go-live this server just announced is not NEWS (lands in STILL LIVE)', async () => {
        const repo = buildRepo(integration);
        // alice announced 5 min ago → downgraded; bob never announced → still news
        repo.getGoLivePing.mockImplementation(async (username: string) =>
            username === 'alice' ? new Date(Date.now() - 5 * 60 * 1000).toISOString() : null,
        );
        const notifier = new DiscordNotifier(repo);
        await flush();
        mockedAxios.post.mockClear();
        await notifier.remindFriendsDigest(
            [
                { user_name: 'Alice', user_login: 'alice', title: 'A' },
                { user_name: 'Bob', user_login: 'bob', title: 'B' },
            ],
            '',
            TUNING,
        );
        const sends = mockedAxios.post.mock.calls.filter((c) => String(c[0]).endsWith('/send'));
        expect(sends).toHaveLength(1);
        const desc = String((sends[0][1] as any)?.embed?.description);
        expect(desc).toContain('🔥 NOW LIVE');
        expect(desc).toContain('⏳ STILL LIVE');
        expect(desc).toContain('★ **Bob**');   // still news
        expect(desc).not.toContain('★ **Alice**'); // downgraded to still-live
    });

    it('fallback floor (60) applies when tuning omits friendsDigestMinutes', async () => {
        const repo = buildRepo(integration);
        repo.getRecapState.mockResolvedValue({ lastSentAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(), lastSnapshot: null }); // 3h ago, no memory
        const notifier = new DiscordNotifier(repo);
        await flush();
        mockedAxios.post.mockClear();
        // No friendsDigestMinutes/heartbeat on the tuning object → floor 60 +
        // heartbeat 1440 defaults. A 3h-old recap with a new streamer is due.
        await notifier.remindFriendsDigest(
            [{ user_name: 'Alice', user_login: 'alice', title: 'A' }],
            '',
            { recurringMinutes: 240, alwaysOnMinutes: 1440 },
        );
        const sends = mockedAxios.post.mock.calls.filter((c) => String(c[0]).endsWith('/send'));
        expect(sends).toHaveLength(1);
    });
});
