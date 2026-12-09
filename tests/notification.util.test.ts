import { resolveCooldownMinutes, ALWAYS_ON_CATEGORY, DEFAULT_ALWAYS_ON_NOTIFY_MINUTES, DEFAULT_RECURRING_NOTIFY_MINUTES } from '../src/utils/notification';

describe('resolveCooldownMinutes (notification cooldown policy)', () => {
    it('gives no cooldown for the first ping of a regular streamer', () => {
        expect(resolveCooldownMinutes(undefined, false)).toBe(0);
        expect(resolveCooldownMinutes('member', false)).toBe(0);
        expect(resolveCooldownMinutes('friend', false)).toBe(0);
    });

    it('uses the DB default 240 for recurring reminders (no env var)', () => {
        expect(resolveCooldownMinutes(undefined, true)).toBe(DEFAULT_RECURRING_NOTIFY_MINUTES);
        expect(resolveCooldownMinutes('member', true)).toBe(240);
        expect(process.env.RECURRING_NOTIFICATION_MINUTES).toBeUndefined();
    });

    it('honors a tuned recurring interval passed in', () => {
        expect(resolveCooldownMinutes('member', true, { recurringMinutes: 120, alwaysOnMinutes: 1440 })).toBe(120);
    });

    it('caps 24/7 streamers at once per day even for the first ping', () => {
        expect(resolveCooldownMinutes(ALWAYS_ON_CATEGORY, false)).toBe(DEFAULT_ALWAYS_ON_NOTIFY_MINUTES);
        expect(resolveCooldownMinutes(ALWAYS_ON_CATEGORY, true)).toBe(DEFAULT_ALWAYS_ON_NOTIFY_MINUTES);
    });

    it('honors a tuned 24/7 cap passed in', () => {
        expect(resolveCooldownMinutes(ALWAYS_ON_CATEGORY, true, { recurringMinutes: 240, alwaysOnMinutes: 720 })).toBe(720);
        expect(resolveCooldownMinutes(ALWAYS_ON_CATEGORY, false, { recurringMinutes: 240, alwaysOnMinutes: 720 })).toBe(720);
    });

    it('treats unknown categories like regular streamers', () => {
        expect(resolveCooldownMinutes('other', false)).toBe(0);
        expect(resolveCooldownMinutes('other', true)).toBe(240);
    });
});
