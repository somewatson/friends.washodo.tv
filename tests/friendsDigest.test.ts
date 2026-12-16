import { applyQuietWindow, buildSnapshot, classifyCandidates, formatDuration, parseSnapshot, renderFriendsDigest } from '../src/utils/friendsDigest';

describe('friendsDigest — buildSnapshot / parseSnapshot', () => {
    it('lowercases keys and captures title/game/startedAt', () => {
        expect(buildSnapshot([
            { username: 'Alice', title: 'A', game: 'osu!', startedAt: '2026-12-16T10:00:00.000Z' },
            { username: 'bob' },
        ])).toEqual({
            alice: { title: 'A', game: 'osu!', startedAt: '2026-12-16T10:00:00.000Z' },
            bob: { title: '', game: '', startedAt: '' },
        });
    });

    it('parseSnapshot tolerates null/undefined/garbage', () => {
        expect(parseSnapshot(null)).toEqual({});
        expect(parseSnapshot(undefined)).toEqual({});
        expect(parseSnapshot('not json')).toEqual({});
        expect(parseSnapshot('{"alice":{"title":"A"}}')).toEqual({ alice: { title: 'A' } });
    });
});

describe('friendsDigest — classifyCandidates (the change-driven trigger)', () => {
    const snap = { alice: { title: 'A', game: 'osu!', startedAt: '' } };

    it('empty snapshot → everyone is news', () => {
        expect(classifyCandidates([{ username: 'alice' }], {}).map((c) => c.kind)).toEqual(['new']);
    });

    it('identical entries → same (no news)', () => {
        const out = classifyCandidates([{ username: 'Alice', title: 'A', game: 'osu!' }], snap);
        expect(out[0]!.kind).toBe('same');
    });

    it('title change → changed with the previous title remembered', () => {
        const out = classifyCandidates([{ username: 'alice', title: 'A2', game: 'osu!' }], snap);
        expect(out[0]).toMatchObject({ kind: 'changed', prevTitle: 'A' });
    });

    it('game change → changed too', () => {
        const out = classifyCandidates([{ username: 'alice', title: 'A', game: 'minecraft' }], snap);
        expect(out[0]!.kind).toBe('changed');
    });
});

describe('friendsDigest — applyQuietWindow', () => {
    const classified = [
        { streamer: { username: 'alice' }, kind: 'new' as const },
        { streamer: { username: 'Bob' }, kind: 'new' as const },
        { streamer: { username: 'carol' }, kind: 'changed' as const, prevTitle: 'x' },
        { streamer: { username: 'dax' }, kind: 'same' as const },
    ];

    it('downgrades ONLY new streamers named as recently announced (case-insensitive)', () => {
        const out = applyQuietWindow(classified, ['ALICE', 'bob']);
        expect(out.map((c) => c.kind)).toEqual(['same', 'same', 'changed', 'same']);
    });

    it('empty quiet list leaves the classification untouched', () => {
        expect(applyQuietWindow(classified, []).map((c) => c.kind)).toEqual(['new', 'new', 'changed', 'same']);
    });
});

describe('friendsDigest — formatDuration', () => {
    const NOW = new Date('2026-12-16T12:00:00.000Z').getTime();

    it('empty when the start is unknown or unparsable', () => {
        expect(formatDuration('', NOW)).toBe('');
        expect(formatDuration('garbage', NOW)).toBe('');
        expect(formatDuration(undefined, NOW)).toBe('');
    });

    it('renders minutes and hours', () => {
        expect(formatDuration(new Date(NOW - 45 * 60000).toISOString(), NOW)).toBe('live for 45m');
        expect(formatDuration(new Date(NOW - (2 * 3600 + 5 * 60) * 1000).toISOString(), NOW)).toBe('live for 2h 5m');
        expect(formatDuration(new Date(NOW - 30 * 1000).toISOString(), NOW)).toBe('live for <1m');
    });
});

describe('friendsDigest — renderFriendsDigest (sectioned message)', () => {
    const NOW = new Date('2026-12-16T12:00:00.000Z').getTime();
    const startedAt = new Date(NOW - 90 * 60000).toISOString();

    it('renders NOW LIVE → CHANGED → STILL LIVE and reports news', () => {
        const { hasNews, description } = renderFriendsDigest([
            { streamer: { username: 'koda', user_name: 'Koda', title: 'new drops', startedAt }, kind: 'new' },
            { streamer: { username: 'runa', user_name: 'Runa', title: 'attempt 3', startedAt }, kind: 'changed', prevTitle: 'attempt 2' },
            { streamer: { username: 'miso', user_name: 'Miso', title: 'chill', startedAt }, kind: 'same' },
        ], NOW);
        expect(hasNews).toBe(true);
        expect(description).toContain('🔥 NOW LIVE');
        expect(description).toContain('🔄 CHANGED');
        expect(description).toContain('(was "attempt 2")');
        expect(description).toContain('⏳ STILL LIVE');
        expect(description).toContain('live for 1h 30m');
        expect(description.indexOf('🔥 NOW LIVE')).toBeLessThan(description.indexOf('🔄 CHANGED'));
        expect(description.indexOf('🔄 CHANGED')).toBeLessThan(description.indexOf('⏳ STILL LIVE'));
    });

    it('drops empty sections and reports no news for an unchanged set', () => {
        const { hasNews, description } = renderFriendsDigest([
            { streamer: { username: 'miso', user_name: 'Miso', title: 'chill', startedAt }, kind: 'same' },
        ], NOW);
        expect(hasNews).toBe(false);
        expect(description).toContain('⏳ STILL LIVE');
        expect(description).not.toContain('🔥 NOW LIVE');
        expect(description).not.toContain('🔄 CHANGED');
    });

    it('appends the schedule footer and clips to 3800 chars', () => {
        const { description } = renderFriendsDigest([
            { streamer: { username: 'miso', user_name: 'Miso', title: 'chill', startedAt }, kind: 'same' },
        ], NOW, '⭐ Community announcement');
        expect(description.length).toBeLessThanOrEqual(3800);
        expect(description).toContain('⭐ Community announcement');
    });
});
