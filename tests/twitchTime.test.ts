import { parseTwitchDuration, formatClock } from '../src/utils/twitchTime';

describe('parseTwitchDuration', () => {
    it('parses Helix "NhMmSs" forms', () => {
        expect(parseTwitchDuration('3h51m30s')).toBe(13890);
        expect(parseTwitchDuration('51m30s')).toBe(3090);
        expect(parseTwitchDuration('30s')).toBe(30);
        expect(parseTwitchDuration('1h')).toBe(3600);
        expect(parseTwitchDuration('')).toBe(0);
    });

    it('parses colon (HH:MM:SS / MM:SS) forms', () => {
        expect(parseTwitchDuration('1:02:03')).toBe(3723);
        expect(parseTwitchDuration('02:03')).toBe(123);
        expect(parseTwitchDuration('1:02:03.5')).toBe(3723);
    });

    it('parses bare seconds and tolerates garbage', () => {
        expect(parseTwitchDuration('4512')).toBe(4512);
        expect(parseTwitchDuration(90)).toBe(90);
        expect(parseTwitchDuration(null)).toBe(0);
        expect(parseTwitchDuration('banana')).toBe(0);
    });
});

describe('formatClock', () => {
    it('formats h:mm:ss / mm:ss', () => {
        expect(formatClock(3723)).toBe('1:02:03');
        expect(formatClock(123)).toBe('02:03');
        expect(formatClock(0)).toBe('00:00');
        expect(formatClock(-5)).toBe('00:00');
    });
});
