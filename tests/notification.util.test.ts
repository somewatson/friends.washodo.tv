import { resolveCooldownMinutes, ALWAYS_ON_CATEGORY, DEFAULT_ALWAYS_ON_NOTIFY_MINUTES } from '../src/utils/notification';

describe('resolveCooldownMinutes (notification cooldown policy)', () => {
    const ORIGINAL_RECURRING = process.env.RECURRING_NOTIFICATION_MINUTES;
    const ORIGINAL_ALWAYS_ON = process.env.ALWAYS_ON_NOTIFY_MINUTES;

    afterEach(() => {
        if (ORIGINAL_RECURRING === undefined) delete process.env.RECURRING_NOTIFICATION_MINUTES;
        else process.env.RECURRING_NOTIFICATION_MINUTES = ORIGINAL_RECURRING;
        if (ORIGINAL_ALWAYS_ON === undefined) delete process.env.ALWAYS_ON_NOTIFY_MINUTES;
        else process.env.ALWAYS_ON_NOTIFY_MINUTES = ORIGINAL_ALWAYS_ON;
    });

    it('gives no cooldown for the first ping of a regular streamer', () => {
        expect(resolveCooldownMinutes(undefined, false)).toBe(0);
        expect(resolveCooldownMinutes('member', false)).toBe(0);
        expect(resolveCooldownMinutes('friend', false)).toBe(0);
    });

    it('uses RECURRING_NOTIFICATION_MINUTES (default 180) for recurring reminders', () => {
        expect(resolveCooldownMinutes(undefined, true)).toBe(180);
        expect(resolveCooldownMinutes('member', true)).toBe(180);
    });

    it('honors a custom RECURRING_NOTIFICATION_MINUTES', () => {
        process.env.RECURRING_NOTIFICATION_MINUTES = '240';
        expect(resolveCooldownMinutes('member', true)).toBe(240);
    });

    it('caps 24/7 streamers at once per day even for the first ping', () => {
        expect(resolveCooldownMinutes(ALWAYS_ON_CATEGORY, false)).toBe(DEFAULT_ALWAYS_ON_NOTIFY_MINUTES);
        expect(resolveCooldownMinutes(ALWAYS_ON_CATEGORY, true)).toBe(DEFAULT_ALWAYS_ON_NOTIFY_MINUTES);
    });

    it('honors a custom ALWAYS_ON_NOTIFY_MINUTES', () => {
        process.env.ALWAYS_ON_NOTIFY_MINUTES = '720';
        expect(resolveCooldownMinutes(ALWAYS_ON_CATEGORY, true)).toBe(720);
        expect(resolveCooldownMinutes(ALWAYS_ON_CATEGORY, false)).toBe(720);
    });

    it('treats unknown categories like regular streamers', () => {
        expect(resolveCooldownMinutes('other', false)).toBe(0);
        expect(resolveCooldownMinutes('other', true)).toBe(180);
    });
});
