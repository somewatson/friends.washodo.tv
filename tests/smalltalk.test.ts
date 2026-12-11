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

    it('answers pleasantries when enabled', () => {
        expect(smalltalkReply('thanks')).toBeTruthy();
        expect(smalltalkReply('bye')).toBeTruthy();
        expect(smalltalkReply('how are you')).toBeTruthy();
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
        expect(classifyReply(smalltalkReply('how are you'))).toBe('wellbeing');
        expect(classifyReply(null)).toBeNull();
        expect(classifyReply('not a known reply')).toBeNull();
    });

    it('allows GIFs per mode', () => {
        const off = { ...DEFAULT_CHAT_CONFIG, gifMode: 'off' as const };
        const greetings = { ...DEFAULT_CHAT_CONFIG, gifMode: 'greetings' as const };
        const all = { ...DEFAULT_CHAT_CONFIG, gifMode: 'all' as const };
        expect(gifAllowed(off, 'greeting')).toBe(false);
        expect(gifAllowed(greetings, 'greeting')).toBe(true);
        expect(gifAllowed(greetings, 'thanks')).toBe(false);
        expect(gifAllowed(all, 'greeting')).toBe(true);
        expect(gifAllowed(all, 'thanks')).toBe(true);
        expect(gifAllowed(all, 'bye')).toBe(true);
        expect(gifAllowed(all, 'wellbeing')).toBe(true);
    });

    it('resolves a URL only when the mode allows and a path exists', () => {
        const prev = process.env.BASE_URL;
        process.env.BASE_URL = 'https://ward.test';
        try {
            const full = {
                ...DEFAULT_CHAT_CONFIG, gifMode: 'all' as const,
                gifs: { ...DEFAULT_CHAT_CONFIG.gifs, thanks: ['/images/thanks-x.gif'] },
            };
            expect(gifUrlFor(full, 'thanks')).toBe('https://ward.test/images/thanks-x.gif');
            expect(gifUrlFor(full, 'bye')).toBeNull(); // no uploaded path yet
            const greetings = { ...DEFAULT_CHAT_CONFIG, gifMode: 'greetings' as const };
            expect(gifUrlFor(greetings, 'greeting')).toBe('https://ward.test/images/hey-hey-heyyy.gif');
            expect(gifUrlFor(greetings, 'thanks')).toBeNull(); // mode excludes it
            const off = { ...DEFAULT_CHAT_CONFIG, gifMode: 'off' as const };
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
                ...DEFAULT_CHAT_CONFIG, gifMode: 'all' as const,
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

    it('migrates the legacy single toggle to greetings-only mode', async () => {
        resetChatConfigCache();
        const repo = { getBotSetting: async (key: string) => key === 'smalltalk_gif' ? { value: '1' } : null };
        const cfg = await loadChatConfig(repo as any);
        expect(cfg.gifMode).toBe('greetings');
        expect(cfg.gifs.greeting).toEqual(['/images/hey-hey-heyyy.gif']);
    });

    it('defaults to text-only when nothing is configured', async () => {
        resetChatConfigCache();
        const repo = { getBotSetting: async () => null };
        const cfg = await loadChatConfig(repo as any);
        expect(cfg.gifMode).toBe('off');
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
