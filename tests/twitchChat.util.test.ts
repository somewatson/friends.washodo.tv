import { twitchPlainText, stripBotMention } from '../src/utils/twitchChat';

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
