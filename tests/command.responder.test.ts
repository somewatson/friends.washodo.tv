import { isCommandAllowed, helpText, digestLinkReply, respondToCommand, COMMAND_KEYWORDS } from '../src/services/command.responder';

describe('command responder — platform gating', () => {
    it('!setup is Discord-only', () => {
        expect(isCommandAllowed('discord', 'setup')).toBe(true);
        expect(isCommandAllowed('mattermost', 'setup')).toBe(false);
        expect(isCommandAllowed('twitch', 'setup')).toBe(false);
    });

    it('text commands run on every platform', () => {
        const textCommands = COMMAND_KEYWORDS.filter((k) => k !== 'setup');
        for (const k of textCommands) {
            expect(isCommandAllowed('discord', k)).toBe(true);
            expect(isCommandAllowed('mattermost', k)).toBe(true);
            expect(isCommandAllowed('twitch', k)).toBe(true);
        }
        expect(isCommandAllowed('twitch', 'PRIVACY')).toBe(true); // case-insensitive, strips !
        expect(isCommandAllowed('twitch', '!live')).toBe(true);
        expect(isCommandAllowed('twitch', 'bogus')).toBe(false);
    });
});

describe('command responder — replies', () => {
    it('!help lists the digest command everywhere and !setup only on Discord', () => {
        expect(helpText('twitch')).toContain('!digest');
        expect(helpText('twitch')).not.toContain('!setup');
        expect(helpText('mattermost')).not.toContain('!setup');
        expect(helpText('discord')).toContain('!setup');
    });

    it('!digest is a text-only pointer to the styled public page', () => {
        expect(digestLinkReply()).toContain('/digest');
    });

    it('returns null for non-allowed commands (e.g. !setup on Twitch)', async () => {
        expect(await respondToCommand('twitch', 'setup', [], { stateRepo: {}, twitch: {} })).toBeNull();
        expect(await respondToCommand('twitch', 'nope', [], { stateRepo: {}, twitch: {} })).toBeNull();
    });

    it('!check without args returns the usage hint', async () => {
        const reply = await respondToCommand('twitch', 'check', [], { stateRepo: {}, twitch: {} });
        expect(reply).toContain('Usage: `!check <username>`');
    });

    it('!privacy points to the site pages', async () => {
        const reply = await respondToCommand('discord', 'privacy', [], { stateRepo: {}, twitch: {} });
        expect(reply).toContain('/privacy');
        expect(reply).toContain('/terms');
    });

    it('!support mentions Ko-fi', async () => {
        const reply = await respondToCommand('mattermost', 'support', [], { stateRepo: {}, twitch: {} });
        expect(reply).toContain('ko-fi.com/washodo');
    });
});
