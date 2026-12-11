import { Smalltalk, smalltalkReply, isGreetingReply } from '../src/utils/smalltalk';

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
