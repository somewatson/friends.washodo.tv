import { twitchPlainText, stripBotMention, sameTwitchMessage, evaluateSendDedup, parseBadgePills, buildEmoteOccurrences } from '../src/utils/twitchChat';

describe('twitchPlainText (strip Markdown for Twitch chat)', () => {
    it('removes bold and code markers, keeping the words', () => {
        expect(twitchPlainText('**Bot Help Menu**')).toBe('Bot Help Menu');
        expect(twitchPlainText('🔴 **Currently Live**\n- `!live`: Who is live')).toBe('🔴 Currently Live · - !live: Who is live');
    });

    it('collapses multi-line replies so Twitch doesn\'t mash them', () => {
        expect(twitchPlainText('**Bot Help Menu**\n- `!status`: Bot health\n- `!help`: Show menu')).toBe('Bot Help Menu · - !status: Bot health · - !help: Show menu');
        expect(twitchPlainText('Line 1\n\nLine 3')).toBe('Line 1 · Line 3');
    });

    it('leaves plain/emoji text alone and returns empty for nothing', () => {
        expect(twitchPlainText('Heyy hey! 👋')).toBe('Heyy hey! 👋');
        expect(twitchPlainText(null)).toBe('');
        expect(twitchPlainText('')).toBe('');
    });
});

describe('stripBotMention (leading @bot mention)', () => {
    it('strips a leading @login so commands can trigger', () => {
        expect(stripBotMention('@washodobot !help', 'washodobot', null)).toBe('!help');
        expect(stripBotMention('@Washodobot !live', 'washodobot', null)).toBe('!live');
        expect(stripBotMention('@washodobot hey there', 'washodobot', null)).toBe('hey there');
    });

    it('strips a leading @userId form too', () => {
        expect(stripBotMention('@123456 !status', 'washodobot', '123456')).toBe('!status');
    });

    it('leaves other text untouched', () => {
        expect(stripBotMention('!help', 'washodobot', null)).toBe('!help');
        expect(stripBotMention('@someoneelse !live', 'washodobot', null)).toBe('@someoneelse !live');
        // boundary: a longer name must not be partially matched
        expect(stripBotMention('@washodobotx !help', 'washodobot', null)).toBe('@washodobotx !help');
        // mention alone collapses to empty (nothing to respond to)
        expect(stripBotMention('@washodobot', 'washodobot', null)).toBe('');
    });
});

describe('sameTwitchMessage (broadcast dedup text compare)', () => {
    it('matches identical text', () => {
        expect(sameTwitchMessage('See who\'s live — friends.washodo.tv 👀', 'See who\'s live — friends.washodo.tv 👀')).toBe(true);
    });

    it('tolerates case and cosmetic whitespace (trim / collapsed runs)', () => {
        expect(sameTwitchMessage('  See  who\'s live ➜ friends.washodo.tv ', 'see who\'s live ➜ friends.washodo.tv')).toBe(true);
        expect(sameTwitchMessage('Hello\n\nWorld', 'Hello World')).toBe(true);
    });

    it('treats only-insignificant differences as equal but two empties as NOT the same message', () => {
        expect(sameTwitchMessage('A  B', 'a b')).toBe(true);
        expect(sameTwitchMessage('', '')).toBe(false);
        expect(sameTwitchMessage('', '  ')).toBe(false);
        expect(sameTwitchMessage(null, undefined)).toBe(false);
    });

    it('distinguishes different content', () => {
        expect(sameTwitchMessage('See who\'s live ➜ friends.washodo.tv 👀', 'Welcome! This is a 24/7 VOD channel.')).toBe(false);
    });
});

describe('evaluateSendDedup (broadcast/greeting dedup decision)', () => {
    const BROADCAST = 'See who\'s live across the Washodo crew — one hub, all the chats ➜ friends.washodo.tv 👀';

    it('skips when the most recent bot message is the same text (last-message)', () => {
        expect(evaluateSendDedup({ text: BROADCAST, lastBotMessage: BROADCAST })).toEqual({ duplicate: true, reason: 'last-message' });
    });

    it('skips when the same text is within the window but the last message differs (recent-window)', () => {
        expect(evaluateSendDedup({ text: BROADCAST, lastBotMessage: 'Welcome! 👋', recentWindowMessages: [BROADCAST] })).toEqual({ duplicate: true, reason: 'recent-window' });
    });

    it('sends when the text is new (last differs, window clean)', () => {
        expect(evaluateSendDedup({ text: BROADCAST, lastBotMessage: 'Welcome! 👋', recentWindowMessages: ['some other message'] })).toEqual({ duplicate: false, reason: null });
        expect(evaluateSendDedup({ text: BROADCAST })).toEqual({ duplicate: false, reason: null });
    });

    it('force bypasses an otherwise-duplicate send', () => {
        expect(evaluateSendDedup({ text: BROADCAST, lastBotMessage: BROADCAST, force: true })).toEqual({ duplicate: false, reason: null });
    });

    it('an empty payload never dedups', () => {
        expect(evaluateSendDedup({ text: '', lastBotMessage: BROADCAST })).toEqual({ duplicate: false, reason: null });
    });
});

describe('parseBadgePills (feed status pills from stored badges)', () => {
    it('renders mod, VIP and broadcaster pills', () => {
        expect(parseBadgePills(JSON.stringify({ moderator: 1, vip: 1, broadcaster: 1 }))).toEqual([
            { kind: 'broadcaster', label: 'BROADCAST' },
            { kind: 'mod', label: 'MOD' },
            { kind: 'vip', label: 'VIP' },
        ]);
    });

    it('renders a subscriber pill with tier + months', () => {
        expect(parseBadgePills(JSON.stringify({ subscriber: '2000' }), 'subscriber/12'))
            .toEqual([{ kind: 'sub', label: 'SUB 2 · 12mo' }]);
        expect(parseBadgePills(JSON.stringify({ subscriber: '3000' }))).toEqual([{ kind: 'sub', label: 'SUB 3' }]);
        expect(parseBadgePills(JSON.stringify({ subscriber: '1000' }))).toEqual([{ kind: 'sub', label: 'SUB' }]);
        // '0' = Prime/base sub — the badge is PRESENT, so it still shows SUB.
        expect(parseBadgePills(JSON.stringify({ subscriber: '0' }))).toEqual([{ kind: 'sub', label: 'SUB' }]);
    });

    it('handles "founder" and zero/absent badges', () => {
        expect(parseBadgePills(JSON.stringify({ founder: '1' }), '{}')).toEqual([{ kind: 'sub', label: 'SUB' }]);
        expect(parseBadgePills(null)).toEqual([]);
        expect(parseBadgePills('not json')).toEqual([]);
    });
});

describe('buildEmoteOccurrences (stored emote tags → spans)', () => {
    it('parses the stored string-range form and derives the emote code text', () => {
        const msg = 'Hey LUL that was Kappa PogChamp';
        // Real Twitch ranges: LUL at 4-6, Kappa at 17-21, PogChamp at 23-30.
        const occ = buildEmoteOccurrences(msg, JSON.stringify({ '25': ['4-6'], '33': ['17-21'], '88': ['23-30'] }));
        expect(occ).toEqual([
            { id: '25', start: 4, end: 6, code: 'LUL' },
            { id: '33', start: 17, end: 21, code: 'Kappa' },
            { id: '88', start: 23, end: 30, code: 'PogChamp' },
        ]);
    });

    it('also accepts the object-range form and sorts by position', () => {
        const occ = buildEmoteOccurrences('aa :D bb :D', JSON.stringify({ 'x': [{ start: 3, end: 4 }, { start: 8, end: 9 }] }));
        expect(occ.map((o) => o.start)).toEqual([3, 8]);
        expect(occ[0].code).toBe(':D');
    });

    it('drops overlapping/out-of-range spans and empty messages', () => {
        const msg = 'hello there';
        expect(buildEmoteOccurrences(msg, JSON.stringify({ '1': ['0-2', '1-3'] }))).toHaveLength(1); // overlap deduped
        expect(buildEmoteOccurrences(msg, JSON.stringify({ '2': ['50-60'] }))).toEqual([]);          // out of range
        expect(buildEmoteOccurrences('', JSON.stringify({ '1': ['0-0'] }))).toEqual([]);
        expect(buildEmoteOccurrences(msg, 'garbage')).toEqual([]);
        expect(buildEmoteOccurrences(msg, null)).toEqual([]);
    });
});
