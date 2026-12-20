import {
    Smalltalk, smalltalkReply, isGreetingReply, classifyReply,
    gifAllowed, gifUrlFor, loadChatConfig, resetChatConfigCache, DEFAULT_CHAT_CONFIG,
} from '../src/utils/smalltalk';

describe('smalltalkReply (pure rule matcher)', () => {
    it('greets hello/hi/hey', () => {
        expect(smalltalkReply('hello')).toBeTruthy();
        expect(smalltalkReply('Hey there')).toBeTruthy();
        expect(smalltalkReply('yo')).toBeTruthy();
    });

    it('greets the yo-family (extra o’s and mashed yo-blocks)', () => {
        for (const msg of ['yoo', 'yooo', 'yooooo', 'yooooo!', 'yoyo', 'yoyoyo', 'yoyoyoyo', 'yoyoo', 'yooyo', 'eyo', 'eyoo', 'eyooo']) {
            expect(smalltalkReply(msg)).toBeTruthy();
        }
        // Whole-word anchored — near-misses stay unmatched.
        for (const msg of ['yolo', 'yellow', 'yours', 'y', 'yoink']) {
            expect(smalltalkReply(msg)).toBeNull();
        }
    });

    it('answers pleasantries when enabled', () => {
        expect(smalltalkReply('thanks')).toBeTruthy();
        expect(smalltalkReply('bye')).toBeTruthy();
        expect(smalltalkReply('gn')).toBeTruthy();
        expect(smalltalkReply('how are you')).toBeTruthy();
    });

    it('ignores a leading @mention so first-word rules still match (Mattermost @wardbot …)', () => {
        // Thank-you already worked (it scans any word); the bug was that
        // greeting/bye/wellbeing only check the FIRST word, which became
        // '@wardbot' and never matched.
        expect(smalltalkReply('@wardbot ty')).toBeTruthy();
        expect(smalltalkReply('@wardbot cya')).toBeTruthy();
        expect(smalltalkReply('@wardbot how are you')).toBeTruthy();
        expect(smalltalkReply('@wardbot hello')).toBeTruthy();
        expect(classifyReply(smalltalkReply('@wardbot cya'))).toBe('bye');
        // A mention anywhere (not just at the start) must be stripped too.
        expect(smalltalkReply('hello @wardbot')).toBeTruthy();
    });

    it('ignores pleasantries when they are turned off, keeping greetings', () => {
        expect(smalltalkReply('hello', false)).toBeTruthy();
        expect(smalltalkReply('thanks', false)).toBeNull();
        expect(smalltalkReply('how are you', false)).toBeNull();
    });

    it('ignores long/paragraph messages', () => {
        const paragraph = 'hello everyone I just wanted to ask about the stream schedule for this weekend, thanks!';
        expect(smalltalkReply(paragraph)).toBeNull();
    });

    it('ignores unrelated text', () => {
        expect(smalltalkReply('the stream starts soon')).toBeNull();
        expect(smalltalkReply('lol')).toBeNull();
        // Whole-word anchored — 'gn' near-misses stay unmatched.
        expect(smalltalkReply('gnat')).toBeNull();
        expect(smalltalkReply('gnome')).toBeNull();
    });
});

describe('greeting GIF helpers', () => {
    it('flags only replies from the greeting pool', () => {
        expect(isGreetingReply(smalltalkReply('hey'))).toBe(true);
        expect(isGreetingReply(smalltalkReply('hello there'))).toBe(true);
        expect(isGreetingReply(smalltalkReply('thanks'))).toBe(false);
        expect(isGreetingReply(smalltalkReply('bye'))).toBe(false);
        expect(isGreetingReply(null)).toBe(false);
        expect(isGreetingReply('not a known reply')).toBe(false);
    });
});

describe('per-type reply GIF helpers', () => {
    it('classifies replies into their reply pool', () => {
        expect(classifyReply(smalltalkReply('hey'))).toBe('greeting');
        expect(classifyReply(smalltalkReply('thanks'))).toBe('thanks');
        expect(classifyReply(smalltalkReply('bye'))).toBe('bye');
        expect(classifyReply(smalltalkReply('gn'))).toBe('bye');
        expect(classifyReply(smalltalkReply('how are you'))).toBe('wellbeing');
        expect(classifyReply(null)).toBeNull();
        expect(classifyReply('not a known reply')).toBeNull();
    });

    it('allows GIFs when enabled', () => {
        expect(gifAllowed({ ...DEFAULT_CHAT_CONFIG, gifOn: false })).toBe(false);
        expect(gifAllowed({ ...DEFAULT_CHAT_CONFIG, gifOn: true })).toBe(true);
    });

    it('resolves a URL only when enabled and a path exists', () => {
        const prev = process.env.BASE_URL;
        process.env.BASE_URL = 'https://ward.test';
        try {
            const full = {
                ...DEFAULT_CHAT_CONFIG, gifOn: true,
                gifs: { ...DEFAULT_CHAT_CONFIG.gifs, thanks: ['/images/thanks-x.gif'] },
            };
            expect(gifUrlFor(full, 'thanks')).toBe('https://ward.test/images/thanks-x.gif');
            expect(gifUrlFor(full, 'bye')).toBeNull(); // no uploaded path yet
            expect(gifUrlFor(full, 'greeting')).toBe('https://ward.test/images/hey-hey-heyyy.gif');
            const off = { ...DEFAULT_CHAT_CONFIG, gifOn: false };
            expect(gifUrlFor(off, 'greeting')).toBeNull();
        } finally {
            process.env.BASE_URL = prev;
        }
    });

    it('picks one of several uploaded GIFs at random', () => {
        const prev = process.env.BASE_URL;
        process.env.BASE_URL = 'https://ward.test';
        const rand = jest.spyOn(Math, 'random');
        try {
            const full = {
                ...DEFAULT_CHAT_CONFIG, gifOn: true,
                gifs: { ...DEFAULT_CHAT_CONFIG.gifs, thanks: ['/images/a.gif', '/images/b.gif'] },
            };
            rand.mockReturnValue(0);
            expect(gifUrlFor(full, 'thanks')).toBe('https://ward.test/images/a.gif');
            rand.mockReturnValue(0.99);
            expect(gifUrlFor(full, 'thanks')).toBe('https://ward.test/images/b.gif');
        } finally {
            rand.mockRestore();
            process.env.BASE_URL = prev;
        }
    });

    it('migrates the legacy single toggle to GIFs-on', async () => {
        resetChatConfigCache();
        const repo = { getBotSetting: async (key: string) => key === 'smalltalk_gif' ? { value: '1' } : null };
        const cfg = await loadChatConfig(repo as any);
        expect(cfg.gifOn).toBe(true);
        expect(cfg.gifs.greeting).toEqual(['/images/hey-hey-heyyy.gif']);
    });

    it('defaults to text-only when nothing is configured', async () => {
        resetChatConfigCache();
        const repo = { getBotSetting: async () => null };
        const cfg = await loadChatConfig(repo as any);
        expect(cfg.gifOn).toBe(false);
        expect(cfg.gifs.thanks).toEqual([]);
    });

    it('loads per-type GIF lists (JSON arrays + legacy single paths)', async () => {
        resetChatConfigCache();
        const repo = {
            getBotSetting: async (key: string) => {
                if (key === 'smalltalk_gif_thanks') return { value: JSON.stringify(['/images/chat-gifs/thanks-1.gif', '/images/chat-gifs/thanks-2.gif']) };
                if (key === 'smalltalk_gif_bye') return { value: '/images/chat-gifs/bye-1.gif' };
                if (key === 'smalltalk_gif_wellbeing') return { value: '0' };
                return null;
            },
        };
        const cfg = await loadChatConfig(repo as any);
        expect(cfg.gifs.thanks).toEqual(['/images/chat-gifs/thanks-1.gif', '/images/chat-gifs/thanks-2.gif']);
        expect(cfg.gifs.bye).toEqual(['/images/chat-gifs/bye-1.gif']);
        expect(cfg.gifs.wellbeing).toEqual([]);
    });

    it('maps the legacy "mentioned" scope to channels-off + mentioned-on', async () => {
        resetChatConfigCache();
        const repo = { getBotSetting: async (key: string) => key === 'smalltalk_scope' ? { value: 'mentioned' } : null };
        const cfg = await loadChatConfig(repo as any);
        expect(cfg.channels).toBe(false);
        expect(cfg.mentioned).toBe(true);
    });

    it('the two independent knobs win over any legacy scope row', async () => {
        resetChatConfigCache();
        const repo = {
            getBotSetting: async (key: string) =>
                key === 'smalltalk_scope' ? { value: 'any' }
                : key === 'smalltalk_channels' ? { value: '0' }
                : key === 'smalltalk_mentioned' ? { value: '1' }
                : null,
        };
        const cfg = await loadChatConfig(repo as any);
        expect(cfg.channels).toBe(false);
        expect(cfg.mentioned).toBe(true);
    });

    it('defaults both knobs on when nothing is configured', async () => {
        resetChatConfigCache();
        const repo = { getBotSetting: async () => null };
        const cfg = await loadChatConfig(repo as any);
        expect(cfg.channels).toBe(true);
        expect(cfg.mentioned).toBe(true);
        expect(cfg.discordChannels).toBeUndefined();
    });

    it('layers a Discord server override over the global default', async () => {
        resetChatConfigCache();
        const repo = {
            getBotSetting: async () => null,
            getDiscordIntegration: async () => ({
                chat_enabled: 1,
                chat_channels: JSON.stringify(['111', '222']),
                chat_mentioned: 0,
                chat_pleasantries: 1,
                chat_cooldown: 90,
            }),
        };
        const globalCfg = await loadChatConfig(repo as any);
        expect(globalCfg.discordChannels).toBeUndefined();
        const guildCfg = await loadChatConfig(repo as any, { guildId: 'g1' });
        expect(guildCfg.enabled).toBe(true);
        expect(guildCfg.discordChannels).toEqual(['111', '222']);
        expect(guildCfg.mentioned).toBe(false);
        expect(guildCfg.pleasantries).toBe(true);
        expect(guildCfg.cooldownSeconds).toBe(90);
        expect(guildCfg.channels).toBe(true); // unset → global default
    });

    it('"none" per-server channels disable unprompted chat-back in that server', async () => {
        resetChatConfigCache();
        const repo = {
            getBotSetting: async () => null,
            getDiscordIntegration: async () => ({ chat_channels: 'none' }),
        };
        const cfg = await loadChatConfig(repo as any, { guildId: 'g1' });
        expect(cfg.discordChannels).toBe('none');
        expect(cfg.channels).toBe(true);
    });

    it('a server with no overrides inherits the global config', async () => {
        resetChatConfigCache();
        const repo = {
            getBotSetting: async () => null,
            getDiscordIntegration: async () => ({}),
        };
        const cfg = await loadChatConfig(repo as any, { guildId: 'g1' });
        expect(cfg.discordChannels).toBeUndefined();
        expect(cfg.enabled).toBe(true);
        expect(cfg.channels).toBe(true);
        expect(cfg.mentioned).toBe(true);
    });
});

describe('Smalltalk (cooldown + settings)', () => {
    beforeEach(() => { jest.useFakeTimers(); });
    afterEach(() => { jest.useRealTimers(); });

    it('replies once per channel within the cooldown window', () => {
        const s = new Smalltalk(60);
        expect(s.maybeReply('hello', 'c1')).toBeTruthy();
        expect(s.maybeReply('hello', 'c1')).toBeNull(); // suppressed by cooldown
        expect(s.maybeReply('hi', 'c2')).toBeTruthy();  // different channel allowed
    });

    it('replies again after the cooldown elapses', () => {
        const s = new Smalltalk(60);
        expect(s.maybeReply('hello', 'c1')).toBeTruthy();
        jest.advanceTimersByTime(61_000);
        expect(s.maybeReply('hey', 'c1')).toBeTruthy();
    });

    it('does nothing when disabled', () => {
        const s = new Smalltalk(60);
        s.configure({ enabled: false, cooldownSeconds: 60 });
        expect(s.maybeReply('hello', 'c1')).toBeNull();
    });

    it('honours the pleasantries toggle', () => {
        const s = new Smalltalk(60);
        s.configure({ pleasantries: false, cooldownSeconds: 60 });
        expect(s.maybeReply('hello', 'c1')).toBeTruthy();
        expect(s.maybeReply('thanks', 'c2')).toBeNull();
    });
});
