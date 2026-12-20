import { isCommandAllowed, helpText, digestLinkReply, respondToCommand, COMMAND_KEYWORDS } from '../src/services/command.responder';

describe('command responder — platform gating', () => {
    it('!setup is Discord-only', () => {
        expect(isCommandAllowed('discord', 'setup')).toBe(true);
        expect(isCommandAllowed('mattermost', 'setup')).toBe(false);
        expect(isCommandAllowed('twitch', 'setup')).toBe(false);
    });

    it('text commands run on every platform; moderation commands are Mattermost-only', () => {
        // `!recap` is Twitch-only by design: a recap is channel-local, so
        // Discord/Mattermost never advertise or answer it.
        // `safe`/`dismiss`/`review`/`rescan`/`retry` are thread commands handled
        // ONLY by the Mattermost receiver — Discord must not advertise them.
        const mgmtOnly = ['safe', 'dismiss', 'review', 'rescan', 'retry'];
        const textCommands = COMMAND_KEYWORDS.filter((k) => k !== 'setup' && k !== 'recap');
        for (const k of textCommands) {
            expect(isCommandAllowed('mattermost', k)).toBe(true);
            expect(isCommandAllowed('discord', k)).toBe(!mgmtOnly.includes(k));
        }
        expect(isCommandAllowed('discord', 'recap')).toBe(false);
        expect(isCommandAllowed('mattermost', 'recap')).toBe(false);
        // Twitch deliberately drops the room-revealing + private commands so
        // chat can't be used to jump channels; the moderation commands are
        // Mattermost-thread-only there too.
        for (const k of COMMAND_KEYWORDS) {
            const notPublic = ['setup', 'streamers', 'live', 'check', 'uptime', 'safe', 'dismiss', 'review', 'rescan', 'retry'];
            const allowedOnTwitch = !notPublic.includes(k);
            expect(isCommandAllowed('twitch', k)).toBe(allowedOnTwitch);
        }
        expect(isCommandAllowed('twitch', 'PRIVACY')).toBe(true); // case-insensitive, strips !
        expect(isCommandAllowed('twitch', '!live')).toBe(false);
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

    it('Mattermost commands are shown with the @wardbot mention; Discord/Twitch stay bare', async () => {
        const mm = helpText('mattermost');
        expect(mm).toContain('@wardbot !status');
        expect(mm).toContain('@wardbot !safe [reason]');
        expect(mm).toContain('@wardbot !dismiss [reason]');
        expect(mm).toContain('@wardbot !review [reason]');
        expect(mm).toContain('@wardbot !rescan');
        expect(mm).toContain('@wardbot !retry');
        // Usage hints also mention the bot on Mattermost…
        const mmCheck = await respondToCommand('mattermost', 'check', [], { stateRepo: {}, twitch: {} });
        expect(mmCheck).toContain('Usage: `@wardbot !check <username>`');
        const mmUptime = await respondToCommand('mattermost', 'uptime', [], { stateRepo: {}, twitch: {} });
        expect(mmUptime).toContain('Usage: `@wardbot !uptime <username>`');
        // …while Discord and Twitch keep the bare `!cmd` form.
        const dc = helpText('discord');
        expect(dc).toContain('`!status`');
        expect(dc).not.toContain('@wardbot');
        // The moderation thread commands are Mattermost-only — Discord's !help
        // must not advertise commands its bot can't run.
        expect(dc).not.toContain('!safe');
        expect(dc).not.toContain('!dismiss');
        expect(dc).not.toContain('!review');
        expect(dc).not.toContain('!rescan');
        expect(dc).not.toContain('!retry');
        const tw = helpText('twitch');
        expect(tw).not.toContain('@wardbot');
    });

    it('!setup help describes the two-channel + staff-lock behaviour', () => {
        const dc = helpText('discord');
        expect(dc).toContain('!setup');
        // Stale copy from the single-announcement-channel era is gone.
        expect(dc).not.toContain('create the announcement channel');
        expect(dc).toContain('staff-only posting lock');
    });

    it('!help on Twitch is a compact one-liner without room-revealing commands', () => {
        const t = helpText('twitch');
        expect(t).toContain('🤖 Bot:');
        expect(t).not.toContain('!streamers');
        expect(t).not.toContain('!live');
        expect(t).not.toContain('!check');
        expect(t).not.toContain('!uptime');
        expect(t).not.toContain('Bot Help Menu');
        expect(t).not.toContain('\n'); // Twitch renders one line
        for (const cmd of ['!status', '!schedule', '!digest', '!support', '!privacy', '!help']) {
            expect(t).toContain(cmd);
        }
    });

    it('!digest is a text-only pointer to the styled public page', () => {
        expect(digestLinkReply()).toContain('/digest');
    });

    it('returns null for non-allowed commands (e.g. !setup on Twitch)', async () => {
        expect(await respondToCommand('twitch', 'setup', [], { stateRepo: {}, twitch: {} })).toBeNull();
        expect(await respondToCommand('twitch', 'nope', [], { stateRepo: {}, twitch: {} })).toBeNull();
    });

    it('!check without args returns the usage hint (where allowed)', async () => {
        const reply = await respondToCommand('discord', 'check', [], { stateRepo: {}, twitch: {} });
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

    it('!schedule shows active Broadcasts announcements for the platform', async () => {
        const stateRepo = {
            getAnnouncements: jest.fn().mockResolvedValue([
                { text: 'Friday collab at 9PM PST', is_active: 1, discord_enabled: 1, mattermost_enabled: 0, twitch_enabled: 0, start_date: null, end_date: null },
                { text: 'Sunday hangout at 12PM PST', is_active: 1, discord_enabled: 0, mattermost_enabled: 1, twitch_enabled: 0, start_date: null, end_date: null },
            ]),
        };
        const discordReply = await respondToCommand('discord', 'schedule', [], { stateRepo, twitch: {} });
        expect(discordReply).toContain('Friday collab at 9PM PST');
        expect(discordReply).not.toContain('Sunday hangout');

        const mmReply = await respondToCommand('mattermost', 'schedule', [], { stateRepo, twitch: {} });
        expect(mmReply).toContain('Sunday hangout at 12PM PST');
        expect(mmReply).not.toContain('Friday collab');
    });

    it('!schedule shows only the designated schedule announcement', async () => {
        const stateRepo = {
            getAnnouncements: jest.fn().mockResolvedValue([
                { text: 'The real schedule', is_active: 1, discord_enabled: 1, mattermost_enabled: 0, twitch_enabled: 1, start_date: null, end_date: null, is_schedule: 0 },
                { text: 'Designated schedule line', is_active: 1, discord_enabled: 1, mattermost_enabled: 0, twitch_enabled: 1, start_date: null, end_date: null, is_schedule: 1 },
            ]),
        };
        const reply = await respondToCommand('discord', 'schedule', [], { stateRepo, twitch: {} });
        expect(reply).toContain('Designated schedule line');
        expect(reply).not.toContain('The real schedule');
    });

    it('!schedule falls back to all active when none is designated', async () => {
        const stateRepo = {
            getAnnouncements: jest.fn().mockResolvedValue([
                { text: 'One', is_active: 1, discord_enabled: 1, mattermost_enabled: 0, twitch_enabled: 0, start_date: null, end_date: null, is_schedule: 0 },
                { text: 'Two', is_active: 1, discord_enabled: 1, mattermost_enabled: 0, twitch_enabled: 0, start_date: null, end_date: null, is_schedule: 0 },
            ]),
        };
        const reply = await respondToCommand('discord', 'schedule', [], { stateRepo, twitch: {} });
        expect(reply).toContain('One');
        expect(reply).toContain('Two');
    });

    it('!schedule falls back when no announcements are active', async () => {
        const stateRepo = { getAnnouncements: jest.fn().mockResolvedValue([]) };
        const reply = await respondToCommand('discord', 'schedule', [], { stateRepo, twitch: {} });
        expect(reply).toContain('No schedule configured.');
    });

    it('!schedule never reads BOT_SCHEDULE_TEXT', async () => {
        process.env.BOT_SCHEDULE_TEXT = 'stale env text';
        try {
            const stateRepo = { getAnnouncements: jest.fn().mockResolvedValue([]) };
            const reply = await respondToCommand('discord', 'schedule', [], { stateRepo, twitch: {} });
            expect(reply).toContain('No schedule configured.');
            expect(reply).not.toContain('stale env text');
        } finally {
            delete process.env.BOT_SCHEDULE_TEXT;
        }
    });
});
