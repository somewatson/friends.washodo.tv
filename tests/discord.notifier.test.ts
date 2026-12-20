import { DiscordNotifier } from '../src/services/discord.notifier';
import { DiscordCommandHandler } from '../src/services/discord/command.handler';
import { resetChatConfigCache } from '../src/utils/smalltalk';
import axios from 'axios';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

// flush the notifier's async initializeConfigs() (it awaits the DB mock at least once)
const flushAsync = () => new Promise(resolve => setImmediate(resolve));

function buildMockMessage(content: string, mentioned = false) {
    return {
        content,
        author: { bot: false, tag: 'Tester#0001' },
        guild: { name: 'Test Guild', id: 'guild-1' },
        channel: { name: 'general' },
        client: { user: { id: 'bot-123' } },
        mentions: { users: { has: jest.fn(() => mentioned) } },
        reply: jest.fn().mockResolvedValue(undefined),
    };
}

function buildMockStateRepo(overrides: Record<string, any> = {}) {
    return {
        getDiscordIntegrations: jest.fn().mockResolvedValue([]),
        getGlobalState: jest.fn().mockResolvedValue(null),
        shouldNotify: jest.fn(),
        recordNotification: jest.fn(),
        markDiscordIntegrationInactive: jest.fn(),
        saveDiscordLog: jest.fn().mockResolvedValue(undefined),
        getStreamerUsernamesByCategory: jest.fn().mockResolvedValue([]),
        getBotSetting: jest.fn((key: string) => Promise.resolve(key === 'schedule_text' ? { value: 'My schedule' } : null)),
        ...overrides,
    };
}

describe('DiscordNotifier', () => {
    let notifier: DiscordNotifier;
    let mockStateRepo: any;
    let mockTwitchClient: any;

    beforeEach(() => {
        jest.clearAllMocks();
        mockStateRepo = buildMockStateRepo({
            getDiscordIntegrations: jest.fn().mockResolvedValue([
                { guild_id: 'g1', channel_id: 'channel1', bot_token: 'token1', is_active: 1, notify_twitch: 1, notify_youtube: 0, notify_broadcasts: 1 },
                { guild_id: 'g2', channel_id: 'channel2', bot_token: 'token2', is_active: 1, notify_twitch: 1, notify_youtube: 0, notify_broadcasts: 1 },
            ]),
        });
        mockTwitchClient = {};

        notifier = new DiscordNotifier(mockStateRepo, mockTwitchClient);
    });

    it('should correctly parse Discord integrations from the database', async () => {
        await flushAsync();
        const configs = (notifier as any).configs;
        expect(configs).toHaveLength(2);
        expect(configs[0]).toEqual({ token: 'token1', guildId: 'g1', channelId: 'channel1', announcementsChannelId: null, isActive: true, notifyTwitch: true, notifyYoutube: false, notifyBroadcasts: true });
        expect(configs[1]).toEqual({ token: 'token2', guildId: 'g2', channelId: 'channel2', announcementsChannelId: null, isActive: true, notifyTwitch: true, notifyYoutube: false, notifyBroadcasts: true });
    });

    it('should ignore integrations without a token or channel', async () => {
        mockStateRepo.getDiscordIntegrations.mockResolvedValue([
            { guild_id: 'g1', channel_id: 'channel1', bot_token: 'token1', is_active: 1, notify_twitch: 1, notify_youtube: 0, notify_broadcasts: 1 },
            { guild_id: 'g2', channel_id: 'channel2', bot_token: '', is_active: 1, notify_twitch: 1, notify_youtube: 0, notify_broadcasts: 1 },
            { guild_id: 'g3', channel_id: '', bot_token: 'token3', is_active: 1, notify_twitch: 1, notify_youtube: 0, notify_broadcasts: 1 },
        ]);
        const newNotifier = new DiscordNotifier(mockStateRepo, mockTwitchClient);
        await flushAsync();
        const configs = (newNotifier as any).configs;
        expect(configs).toHaveLength(1);
        expect(configs[0].token).toBe('token1');
    });

    describe('channel lock + message proxies (→ bot-runner)', () => {
        it('applyChannelLock posts to /lock-channels with guild + role ids', async () => {
            mockedAxios.post.mockResolvedValueOnce({ data: { liveChannelId: 'l1', announcementsChannelId: 'd1', lockApplied: true } });
            const out = await notifier.applyChannelLock('g1', 'mod-1, mod-2', 'tok');
            expect(mockedAxios.post).toHaveBeenCalledWith(
                expect.stringContaining('/lock-channels'),
                { guildId: 'g1', roleIds: 'mod-1, mod-2', token: 'tok' },
                expect.objectContaining({ timeout: 15000 }),
            );
            expect(out).toEqual({ liveChannelId: 'l1', announcementsChannelId: 'd1', lockApplied: true });
        });

        it('removeChannelLock posts to /unlock-channels', async () => {
            mockedAxios.post.mockResolvedValueOnce({ data: { liveChannelId: 'l1', announcementsChannelId: 'd1', locked: false } });
            const out = await notifier.removeChannelLock('g1', '', null);
            expect(mockedAxios.post).toHaveBeenCalledWith(
                expect.stringContaining('/unlock-channels'),
                { guildId: 'g1', roleIds: undefined, token: undefined },
                expect.objectContaining({ timeout: 15000 }),
            );
            expect(out.locked).toBe(false);
        });

        it('getChannelMessages GETs the bounded listing', async () => {
            mockedAxios.get.mockResolvedValueOnce({ data: { channelName: '📯-ward-live', messages: [{ id: 'm1', content: 'hi' }] } });
            const out = await notifier.getChannelMessages('c1', 25);
            expect(mockedAxios.get).toHaveBeenCalledWith(
                expect.stringContaining('/channel/c1/messages'),
                expect.objectContaining({ params: { limit: 25 }, timeout: 10000 }),
            );
            expect(out.messages[0].id).toBe('m1');
        });

        it('deleteChannelMessage posts the delete for one message', async () => {
            mockedAxios.post.mockResolvedValueOnce({ data: { ok: true } });
            const out = await notifier.deleteChannelMessage('c1', 'm1');
            expect(mockedAxios.post).toHaveBeenCalledWith(
                expect.stringContaining('/channel/c1/messages/m1/delete'),
                {},
                expect.objectContaining({ timeout: 10000 }),
            );
            expect(out.ok).toBe(true);
        });
    });
});

describe('DiscordCommandHandler (runs in the Bot Runner process)', () => {
    let handler: DiscordCommandHandler;
    let mockStateRepo: any;

    beforeEach(() => {
        jest.clearAllMocks();
        resetChatConfigCache();
        mockStateRepo = buildMockStateRepo();
        handler = new DiscordCommandHandler(mockStateRepo, { getStreamStatus: jest.fn().mockResolvedValue([]) });
    });

    it('should identify commands correctly', async () => {
        const mockMessage = buildMockMessage('!help');
        await handler.handleCommand(mockMessage);
        expect(mockMessage.reply).toHaveBeenCalledWith(expect.stringContaining('Bot Help Menu'));
    });

    it('should not reply for an unknown command unless the bot is mentioned', async () => {
        const mockMessage = buildMockMessage('!unknownCommand', false);
        await handler.handleCommand(mockMessage);
        expect(mockMessage.reply).not.toHaveBeenCalled();
    });

    it('should reply with a generic message when an unknown command is used with a mention', async () => {
        const mockMessage = buildMockMessage('!unknownCommand', true);
        await handler.handleCommand(mockMessage);
        expect(mockMessage.reply).toHaveBeenCalledWith(expect.stringContaining('don\'t recognize a command'));
    });

    it('should ignore messages from bots', async () => {
        const mockMessage = buildMockMessage('!help');
        mockMessage.author.bot = true;
        await handler.handleCommand(mockMessage);
        expect(mockMessage.reply).not.toHaveBeenCalled();
    });

    it('should not reply to a message with no trigger and no greeting', async () => {
        const mockMessage = buildMockMessage('the stream is starting soon');
        await handler.handleCommand(mockMessage);
        expect(mockMessage.reply).not.toHaveBeenCalled();
        expect(mockStateRepo.saveDiscordLog).not.toHaveBeenCalled();
    });

    it('chats back to a short greeting and records it in the log', async () => {
        const mockMessage = buildMockMessage('hello!', false);
        await handler.handleCommand(mockMessage);
        expect(mockMessage.reply).toHaveBeenCalledWith(
            expect.stringMatching(/(Hey|Hello|Heyo|How's it going|Oh, hi there|Wave hello|welcome|👋)/i)
        );
        expect(mockStateRepo.saveDiscordLog).toHaveBeenCalledWith(
            expect.objectContaining({ content: 'hello!', command: 'greeting' })
        );
    });

    it('does not log or answer general conversation that is not a greeting', async () => {
        const mockMessage = buildMockMessage('who wants to squad up tonight?', false);
        await handler.handleCommand(mockMessage);
        expect(mockStateRepo.saveDiscordLog).not.toHaveBeenCalled();
        expect(mockMessage.reply).not.toHaveBeenCalled();
    });

    it('logs commands that address the bot', async () => {
        const mockMessage = buildMockMessage('!help', false);
        await handler.handleCommand(mockMessage);
        expect(mockStateRepo.saveDiscordLog).toHaveBeenCalledWith(
            expect.objectContaining({ content: '!help', command: '!help' })
        );
    });

    it('logs a mention-addressed message even without a command, but does not reply', async () => {
        const mockMessage = buildMockMessage('hey everyone <@1234567890> up for checking the stream?', true);
        await handler.handleCommand(mockMessage);
        expect(mockStateRepo.saveDiscordLog).toHaveBeenCalledWith(
            expect.objectContaining({ command: 'mention', content: 'hey everyone <@1234567890> up for checking the stream?' })
        );
        expect(mockMessage.reply).not.toHaveBeenCalled();
    });

    it('runs and logs a command after a leading bot mention', async () => {
        const mockMessage = buildMockMessage('<@1569610235470151700> !help', true);
        await handler.handleCommand(mockMessage);
        expect(mockStateRepo.saveDiscordLog).toHaveBeenCalledWith(
            expect.objectContaining({ content: '<@1569610235470151700> !help', command: '!help' })
        );
        expect(mockMessage.reply).toHaveBeenCalledWith(expect.stringContaining('Bot Help Menu'));
    });

    it('saves a bare command without any mention', async () => {
        const mockMessage = buildMockMessage('!streamers', false);
        await handler.handleCommand(mockMessage);
        expect(mockStateRepo.saveDiscordLog).toHaveBeenCalledTimes(1);
        expect(mockStateRepo.saveDiscordLog).toHaveBeenCalledWith(
            expect.objectContaining({ content: '!streamers', command: '!streamers' })
        );
    });

    it.each([
        ['@everyone !streamers', false],
        ['@here anything', false],
        ['<@999999999999999999> hello there', false],
    ])('ignores broad/other-user mentions that do not address the bot: %s', async (content, mentioned) => {
        const mockMessage = buildMockMessage(content, mentioned);
        await handler.handleCommand(mockMessage);
        expect(mockStateRepo.saveDiscordLog).not.toHaveBeenCalled();
        expect(mockMessage.reply).not.toHaveBeenCalled();
    });

    it('respects the per-server channel allowlist for unprompted chat-back', async () => {
        mockStateRepo.getDiscordIntegration = jest.fn(async () => ({
            chat_enabled: 1, chat_channels: JSON.stringify(['off-topic-9']), chat_mentioned: 1, chat_pleasantries: 1, chat_cooldown: 60,
        }));
        const mockMessage = buildMockMessage('hello!', false);
        mockMessage.channelId = 'general-1';
        mockMessage.channel = { id: 'general-1', name: 'general' };
        await handler.handleCommand(mockMessage);
        expect(mockMessage.reply).not.toHaveBeenCalled(); // 'general' isn't in the server's allowlist
        expect(mockStateRepo.saveDiscordLog).not.toHaveBeenCalled();
    });

    it('answers a direct mention even when the server disables unprompted chat-back', async () => {
        mockStateRepo.getDiscordIntegration = jest.fn(async () => ({
            chat_enabled: 1, chat_channels: 'none', chat_mentioned: 1, chat_pleasantries: 1, chat_cooldown: 60,
        }));
        const mockMessage = buildMockMessage('<@1569610235470151700> hello', true);
        await handler.handleCommand(mockMessage);
        expect(mockMessage.reply).toHaveBeenCalledWith(
            expect.stringMatching(/(Hey|Hello|Heyo|How's it going|Oh, hi there|Wave hello|welcome|👋)/i)
        );
    });

    it('does not chat back on a greeting when the server turns the mentioned knob off (generic hint instead)', async () => {
        mockStateRepo.getDiscordIntegration = jest.fn(async () => ({
            chat_enabled: 1, chat_channels: 'none', chat_mentioned: 0, chat_pleasantries: 1, chat_cooldown: 60,
        }));
        const mockMessage = buildMockMessage('<@1569610235470151700> hi there', true);
        await handler.handleCommand(mockMessage);
        // Not a chat-back greeting, but the pre-existing "mentioned without a
        // command" hint still answers the address.
        expect(mockMessage.reply).toHaveBeenCalledWith(expect.stringContaining("don't recognize a command"));
        expect(mockMessage.reply).not.toHaveBeenCalledWith(
            expect.stringMatching(/(Hey|Hello|Heyo|How's it going|Oh, hi there|Wave hello|welcome|👋)/i)
        );
    });
});

describe('DiscordNotifier.notify (posts to the Bot Runner)', () => {
    let notifier: DiscordNotifier;
    let mockStateRepo: any;

    beforeEach(() => {
        jest.clearAllMocks();
        mockStateRepo = buildMockStateRepo({
            getDiscordIntegrations: jest.fn().mockResolvedValue([
                { guild_id: 'g1', channel_id: 'channel1', bot_token: 'token1', is_active: 1, notify_twitch: 1, notify_youtube: 0, notify_broadcasts: 1 },
            ]),
        });
        notifier = new DiscordNotifier(mockStateRepo, {});
        return flushAsync();
    });

    it('should send notification only when stateRepo.shouldNotify is true', async () => {
        mockedAxios.post.mockResolvedValue({ data: {} });

        const streamer = {
            user_name: 'Test Streamer',
            user_login: 'testuser',
            title: 'Test Title',
            thumbnail_url: 'http://test.com/thumb_{width}x{height}.jpg'
        };

        // Case 1: shouldNotify returns false
        mockStateRepo.shouldNotify.mockResolvedValue(false);
        await notifier.notify(streamer);
        expect(mockedAxios.post).not.toHaveBeenCalledWith(
            'http://localhost:3001/send',
            expect.objectContaining({ channelId: 'channel1' }),
        );

        // Case 2: shouldNotify returns true
        mockStateRepo.shouldNotify.mockResolvedValue(true);
        await notifier.notify(streamer);

        expect(mockedAxios.post).toHaveBeenCalledWith(
            'http://localhost:3001/send',
            expect.objectContaining({
                token: 'token1',
                channelId: 'channel1',
                embed: expect.objectContaining({
                    title: expect.stringContaining('Test Streamer is now LIVE!'),
                }),
            }),
        );
        expect(mockStateRepo.recordNotification).toHaveBeenCalledWith('testuser', 'discord', 'channel1');
    });

    it('should skip a channel while a global Discord rate limit is active', async () => {
        mockedAxios.post.mockResolvedValue({ data: {} });
        mockStateRepo.shouldNotify.mockResolvedValue(true);
        mockStateRepo.getGlobalState.mockImplementation(async (key: string) =>
            key === 'discord_rate_limit_until' ? String(Date.now() + 60000) : null
        );

        await notifier.notify({ user_name: 'Test Streamer', user_login: 'testuser', title: 'T', thumbnail_url: '' });

        expect(mockedAxios.post).not.toHaveBeenCalled();
        expect(mockStateRepo.recordNotification).not.toHaveBeenCalled();
    });

    it('picks up integrations added to the DB after construction (no restart needed)', async () => {
        // Simulate production: the app booted with 2 guilds, then a 3rd was
        // added via !setup/OAuth/admin while the process was still running.
        mockStateRepo.getDiscordIntegrations
            .mockResolvedValueOnce([
                { guild_id: 'g1', channel_id: 'ch1', bot_token: 't1', is_active: 1, notify_twitch: 1, notify_youtube: 0, notify_broadcasts: 1 },
                { guild_id: 'g2', channel_id: 'ch2', bot_token: 't2', is_active: 1, notify_twitch: 1, notify_youtube: 0, notify_broadcasts: 1 },
            ])
            .mockResolvedValueOnce([
                { guild_id: 'g1', channel_id: 'ch1', bot_token: 't1', is_active: 1, notify_twitch: 1, notify_youtube: 0, notify_broadcasts: 1 },
                { guild_id: 'g2', channel_id: 'ch2', bot_token: 't2', is_active: 1, notify_twitch: 1, notify_youtube: 0, notify_broadcasts: 1 },
                { guild_id: 'g3', channel_id: 'ch3', bot_token: 't3', is_active: 1, notify_twitch: 1, notify_youtube: 0, notify_broadcasts: 1 },
            ]);
        const freshNotifier = new DiscordNotifier(mockStateRepo, {});
        await flushAsync();
        mockStateRepo.shouldNotify.mockResolvedValue(true);
        mockedAxios.post.mockResolvedValue({ data: {} });

        await freshNotifier.notify({ user_name: 'Test Streamer', user_login: 'testuser', title: 'T', thumbnail_url: '' });

        const sends = mockedAxios.post.mock.calls.filter((c) => String(c[0]) === 'http://localhost:3001/send');
        expect(sends).toHaveLength(3);
        expect(sends.map((s) => (s[1] as any).channelId).sort()).toEqual(['ch1', 'ch2', 'ch3']);
        expect(mockStateRepo.recordNotification).toHaveBeenCalledWith('testuser', 'discord', 'ch3');
    });

    it('logs a skip reason when a config has notifyTwitch disabled', async () => {
        mockStateRepo.getDiscordIntegrations.mockResolvedValue([
            { guild_id: 'g1', channel_id: 'ch1', bot_token: 't1', is_active: 1, notify_twitch: 1, notify_youtube: 0, notify_broadcasts: 1 },
            { guild_id: 'g2', channel_id: 'ch2', bot_token: 't2', is_active: 1, notify_twitch: 0, notify_youtube: 0, notify_broadcasts: 1 },
        ]);
        const freshNotifier = new DiscordNotifier(mockStateRepo, {});
        await flushAsync();
        mockStateRepo.shouldNotify.mockResolvedValue(true);
        mockedAxios.post.mockResolvedValue({ data: {} });

        await freshNotifier.notify({ user_name: 'Test Streamer', user_login: 'testuser', title: 'T', thumbnail_url: '' }, false, '', 'TWITCH_LIVE');

        const sends = mockedAxios.post.mock.calls.filter((c) => String(c[0]) === 'http://localhost:3001/send');
        expect(sends).toHaveLength(1);
        expect((sends[0][1] as any).channelId).toBe('ch1');
        expect(mockStateRepo.recordNotification).not.toHaveBeenCalledWith('testuser', 'discord', 'ch2');
    });
});

describe('DiscordNotifier.broadcast', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockedAxios.post.mockResolvedValue({ data: {} });
    });

    it('only sends broadcasts to servers with broadcasts enabled', async () => {
        const stateRepo = buildMockStateRepo();
        stateRepo.getDiscordIntegrations = jest.fn().mockResolvedValue([
            { guild_id: 'g1', channel_id: 'on', bot_token: 't1', is_active: 1, notify_twitch: 1, notify_youtube: 0, notify_broadcasts: 1 },
            { guild_id: 'g2', channel_id: 'off', bot_token: 't2', is_active: 1, notify_twitch: 1, notify_youtube: 0, notify_broadcasts: 0 },
        ]);
        const notifier = new DiscordNotifier(stateRepo, {});
        await flushAsync();

        await notifier.broadcast('Scheduled announcement');

        const sends = mockedAxios.post.mock.calls.filter((c) => String(c[0]) === 'http://localhost:3001/send');
        expect(sends).toHaveLength(1);
        expect(sends[0][1]).toEqual(expect.objectContaining({ channelId: 'on' }));
    });
});

describe('DiscordNotifier.setupGuildChannels', () => {
    it('passes the integration bot token through to the runner', async () => {
        mockedAxios.post.mockResolvedValueOnce({ data: { liveChannelId: 'live-1', announcementsChannelId: 'digest-1' } });
        const notifier = new DiscordNotifier(buildMockStateRepo(), {});
        const result = await notifier.setupGuildChannels('guild-9', 'stored-live', 'token-9');
        expect(result).toEqual({ liveChannelId: 'live-1', announcementsChannelId: 'digest-1' });
        expect(mockedAxios.post).toHaveBeenCalledWith(
            'http://localhost:3001/setup-channels',
            { guildId: 'guild-9', storedLiveId: 'stored-live', token: 'token-9' },
            expect.objectContaining({ timeout: 15000 }),
        );
    });

    it('surfaces the runner error body instead of the generic axios message', async () => {
        mockedAxios.post.mockRejectedValueOnce({
            response: { data: { error: 'No bots online' } },
            message: 'Request failed with status code 500',
        });
        const notifier = new DiscordNotifier(buildMockStateRepo(), {});
        await expect(notifier.setupGuildChannels('guild-9')).rejects.toThrow('No bots online');
    });

    it('falls back to the axios message when the runner gives no detail', async () => {
        mockedAxios.post.mockRejectedValueOnce(new Error('network down'));
        const notifier = new DiscordNotifier(buildMockStateRepo(), {});
        await expect(notifier.setupGuildChannels('guild-9')).rejects.toThrow('network down');
    });
});
