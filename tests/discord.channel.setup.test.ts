import { reconcileChannels, SetupChannelProvider, LOCK_DENY_PERMS, LOCK_ALLOW_PERMS, LOCK_CLEAR_PERMS } from '../src/services/discord/channel.setup';
import { DIGEST_CHANNEL_NAME, LIVE_CHANNEL_NAME, LEGACY_LIVE_CHANNEL_NAME, parseDiscordOwnerIds, parseDiscordRoleIds, isDiscordSetupOwner, DEFAULT_DISCORD_SETUP_OWNER_ID } from '../src/utils/discordSetup';

interface Call { kind: string; args: any[]; }

/** Fake provider that records every create/rename call for idempotency asserts. */
function fakeProvider(channels: Array<{ id: string; name: string; type: number }>): SetupChannelProvider & { calls: Call[] } {
    const state = channels.map((c) => ({ ...c }));
    const calls: Call[] = [];
    return {
        calls,
        async listChannels() {
            return state.map((c) => ({ ...c }));
        },
        async createChannel(name, _topic) {
            calls.push({ kind: 'create', args: [name] });
            const ch = { id: `new-${name}-${calls.filter((c) => c.kind === 'create').length}`, name, type: 0 };
            state.push(ch);
            return { id: ch.id };
        },
        async renameChannel(id, name) {
            calls.push({ kind: 'rename', args: [id, name] });
            const ch = state.find((c) => c.id === id);
            if (ch) ch.name = name;
        },
    };
}

describe('reconcileChannels (two-channel setup)', () => {
    it('renames a legacy 📯-ward-bot into the live channel (id preserved, no create)', async () => {
        const provider = fakeProvider([{ id: 'legacy-1', name: LEGACY_LIVE_CHANNEL_NAME, type: 0 }]);
        const r = await reconcileChannels(provider);
        expect(r.liveChannelId).toBe('legacy-1');
        expect(provider.calls).toEqual([
            { kind: 'rename', args: ['legacy-1', LIVE_CHANNEL_NAME] },
            { kind: 'create', args: [DIGEST_CHANNEL_NAME] },
        ]);
    });

    it('is a no-op for creates when everything already exists (idempotent re-run)', async () => {
        const provider = fakeProvider([
            { id: 'live-1', name: LIVE_CHANNEL_NAME, type: 0 },
            { id: 'digest-1', name: DIGEST_CHANNEL_NAME, type: 0 },
        ]);
        const r = await reconcileChannels(provider);
        expect(r).toEqual({ liveChannelId: 'live-1', announcementsChannelId: 'digest-1', liveAction: 'remaining_live', digestAction: 'existing', lockApplied: false });
        expect(provider.calls).toEqual([]);
    });

    it('creates both channels from scratch', async () => {
        const provider = fakeProvider([]);
        const r = await reconcileChannels(provider);
        expect(r.liveAction).toBe('created');
        expect(r.digestAction).toBe('created');
        expect(provider.calls.map((c) => c.args[0])).toEqual([LIVE_CHANNEL_NAME, DIGEST_CHANNEL_NAME]);
    });

    it('stored live id wins over a same-name lookup (deterministic order)', async () => {
        const provider = fakeProvider([
            { id: 'stored', name: 'renamed-manually', type: 0 },
            { id: 'live-1', name: LIVE_CHANNEL_NAME, type: 0 },
            { id: 'digest-1', name: DIGEST_CHANNEL_NAME, type: 0 },
        ]);
        const r = await reconcileChannels(provider, { storedLiveId: 'stored' });
        expect(r.liveChannelId).toBe('stored');
        expect(r.liveAction).toBe('renamed');
    });

    it('skips rename when the live channel already has the right name', async () => {
        const provider = fakeProvider([
            { id: 'live-1', name: LIVE_CHANNEL_NAME, type: 0 },
        ]);
        const r = await reconcileChannels(provider);
        expect(r.liveAction).toBe('remaining_live');
        expect(provider.calls.filter((c) => c.kind === 'rename')).toHaveLength(0);
    });

    it('skips null entries in the channel list (discord.js cache quirk)', async () => {
        const nullListProvider: SetupChannelProvider = {
            async listChannels() { return [null as any, { id: 'live-1', name: LIVE_CHANNEL_NAME, type: 0 }]; },
            async createChannel(name) { return { id: `new-${name}` }; },
            async renameChannel() { /* noop */ },
        };
        const r = await reconcileChannels(nullListProvider);
        expect(r.liveChannelId).toBe('live-1');
        expect(r.liveAction).toBe('remaining_live');
        expect(r.announcementsChannelId).toBe(`new-${DIGEST_CHANNEL_NAME}`);
    });

    it('applies the staff-only lock to both channels when lock.enabled', async () => {
        const provider = fakeProvider([{ id: 'live-1', name: LIVE_CHANNEL_NAME, type: 0 }]);
        const locks: Array<{ ids: string[]; roles: string[] }> = [];
        provider.lockChannels = async (ids, roles) => { locks.push({ ids, roles }); };
        const r = await reconcileChannels(provider, { lock: { enabled: true, allowRoleIds: ['mod-1', 'mod-2'] } });
        expect(r.lockApplied).toBe(true);
        expect(locks).toHaveLength(1);
        expect(locks[0].ids).toEqual(['live-1', `new-${DIGEST_CHANNEL_NAME}-1`]);
        expect(locks[0].roles).toEqual(['mod-1', 'mod-2']);
    });

    it('reapplies the lock idempotently on a re-run (same overwrite set)', async () => {
        const provider = fakeProvider([
            { id: 'live-1', name: LIVE_CHANNEL_NAME, type: 0 },
            { id: 'digest-1', name: DIGEST_CHANNEL_NAME, type: 0 },
        ]);
        const lockCalls: Array<{ ids: string[]; roles: string[] }> = [];
        provider.lockChannels = async (ids, roles) => { lockCalls.push({ ids, roles }); };
        await reconcileChannels(provider, { lock: { enabled: true, allowRoleIds: ['mod-1'] } });
        await reconcileChannels(provider, { lock: { enabled: true, allowRoleIds: ['mod-1'] } });
        expect(lockCalls).toHaveLength(2);
        expect(lockCalls[0]).toEqual(lockCalls[1]);
        expect(lockCalls[1].ids).toEqual(['live-1', 'digest-1']);
    });

    it('does not touch permissions when lock is disabled or omitted', async () => {
        const provider = fakeProvider([{ id: 'live-1', name: LIVE_CHANNEL_NAME, type: 0 }]);
        const lockSpy = jest.fn();
        const unlockSpy = jest.fn();
        provider.lockChannels = lockSpy;
        provider.unlockChannels = unlockSpy;
        const r = await reconcileChannels(provider, { lock: { enabled: false, allowRoleIds: [] } });
        expect(r.lockApplied).toBe(false);
        expect(lockSpy).not.toHaveBeenCalled();
        expect(unlockSpy).not.toHaveBeenCalled(); // clearing is an explicit unlock action
        await reconcileChannels(provider);
        expect(lockSpy).not.toHaveBeenCalled();
    });

    it('a refused lock (e.g. missing MANAGE_ROLES) never fails setup — lockError is reported', async () => {
        const provider = fakeProvider([{ id: 'live-1', name: LIVE_CHANNEL_NAME, type: 0 }]);
        provider.lockChannels = async () => { throw new Error('Missing Permissions'); };
        const r = await reconcileChannels(provider, { lock: { enabled: true, allowRoleIds: [] } });
        // Channels still reconcile…
        expect(r.liveChannelId).toBe('live-1');
        expect(r.announcementsChannelId).toBe(`new-${DIGEST_CHANNEL_NAME}-1`);
        // …but the lock is reported as not applied, with the reason.
        expect(r.lockApplied).toBe(false);
        expect(r.lockError).toContain('Missing Permissions');
    });
});

describe('discordJsSetupProvider lock/unlock', () => {
    it('locks @everyone and allows moderation-permission roles + explicit ids', async () => {
        const { discordJsSetupProvider } = require('../src/services/discord/channel.setup') as any;
        const { PermissionFlagsBits } = require('discord.js');

        const edits: Array<{ target: string; perms: any }> = [];
        const makeChannel = () => ({
            permissionOverwrites: {
                edit: jest.fn(async (target: string, perms: any) => { edits.push({ target, perms }); }),
            },
        });
        const live = makeChannel();
        const digest = makeChannel();

        const roles = new Map([
            ['mod-role', { id: 'mod-role', permissions: { has: (f: any) => f === PermissionFlagsBits.KickMembers } }],
            ['everyone', { id: 'everyone', permissions: { has: () => false } }],
            ['plain', { id: 'plain', permissions: { has: () => false } }],
        ]);
        const guild = {
            roles: {
                everyone: { id: 'everyone' },
                fetch: async () => ({ values: () => roles.values() }),
            },
            channels: {
                fetch: async (id: string) => (id === 'live-1' ? live : id === 'digest-1' ? digest : null),
            },
        };
        const provider = discordJsSetupProvider(guild);
        await provider.lockChannels(['live-1', 'digest-1'], ['explicit-1']);

        const targetsFor = (ch: any) => ch.permissionOverwrites.edit.mock.calls.map((c: any[]) => c[0]);
        // @everyone denied on both channels.
        expect(targetsFor(live)).toEqual(['everyone', 'mod-role', 'explicit-1']);
        expect(targetsFor(digest)).toEqual(['everyone', 'mod-role', 'explicit-1']);
        // denied vs allowed payloads are distinct (SendMessages false/true).
        expect(live.permissionOverwrites.edit.mock.calls[0][1].SendMessages).toBe(false);
        expect(live.permissionOverwrites.edit.mock.calls[1][1].SendMessages).toBe(true);
        expect(live.permissionOverwrites.edit.mock.calls[1][1].CreatePublicThreads).toBe(true);
        // The 'plain' role with no moderation permission is never touched.
        expect(targetsFor(live)).not.toContain('plain');
    });

    it('unlock clears only the lock’s own bits (null → inherit)', async () => {
        const { discordJsSetupProvider } = require('../src/services/discord/channel.setup') as any;
        const edits: Array<{ target: string; perms: any }> = [];
        const ch = {
            permissionOverwrites: {
                edit: jest.fn(async (target: string, perms: any) => { edits.push({ target, perms }); }),
            },
        };
        const guild = {
            roles: {
                everyone: { id: 'everyone' },
                fetch: async () => ({ values: () => new Map<string, any>([['mod', { id: 'mod', permissions: { has: () => false } }]]).values() }),
            },
            channels: { fetch: async () => ch },
        };
        const provider = discordJsSetupProvider(guild);
        await provider.unlockChannels(['live-1'], ['mod']);
        const editsFor = (t: string) => edits.filter((e) => e.target === t);
        expect(editsFor('everyone')[0].perms.SendMessages).toBeNull();
        expect(editsFor('mod')[0].perms.SendMessages).toBeNull();
    });
});

describe('parseDiscordRoleIds (moderator role IDs field)', () => {
    it('parses comma/space/semicolon-separated ids and drops blanks', () => {
        expect(parseDiscordRoleIds('123, 456 789; 1011')).toEqual(['123', '456', '789', '1011']);
        expect(parseDiscordRoleIds('')).toEqual([]);
        expect(parseDiscordRoleIds(null)).toEqual([]);
        expect(parseDiscordRoleIds('   ')).toEqual([]);
    });
});

describe('discordJsSetupProvider', () => {
    it('filters null channel entries from guild.channels.fetch()', async () => {
        const { discordJsSetupProvider } = require('../src/services/discord/channel.setup') as typeof import('../src/services/discord/channel.setup');
        const values = [null, { id: 'c1', name: 'general', type: 0 }];
        const guild = { channels: { fetch: async () => ({ values: () => values }) } } as any;
        const list = await discordJsSetupProvider(guild).listChannels();
        expect(list).toEqual([{ id: 'c1', name: 'general', type: 0 }]);
    });
});

describe('discord setup owner allowlist', () => {
    it('defaults to somewatson when unset', () => {
        expect(parseDiscordOwnerIds('')).toEqual([DEFAULT_DISCORD_SETUP_OWNER_ID]);
        expect(parseDiscordOwnerIds(null)).toEqual([DEFAULT_DISCORD_SETUP_OWNER_ID]);
    });

    it('parses comma-separated ids and drops junk', () => {
        expect(parseDiscordOwnerIds('767984586826448906, not-an-id , 123456789012345678')).toEqual(['767984586826448906', '123456789012345678']);
    });

    it('checks membership', () => {
        expect(isDiscordSetupOwner('767984586826448906', parseDiscordOwnerIds(''))).toBe(true);
        expect(isDiscordSetupOwner('123', parseDiscordOwnerIds(''))).toBe(false);
    });
});

describe('lock permission constants', () => {
    const { PermissionFlagsBits } = require('discord.js');

    it('only reference valid discord.js permission flags (regression: CreatePost crashed !setup)', () => {
        for (const perms of [LOCK_DENY_PERMS, LOCK_ALLOW_PERMS, LOCK_CLEAR_PERMS]) {
            for (const key of Object.keys(perms)) {
                expect(key in PermissionFlagsBits).toBe(true);
            }
        }
    });

    it('deny/allow/clear payloads cover the same keys (the lock is symmetric)', () => {
        const keys = (p: any) => Object.keys(p).sort();
        expect(keys(LOCK_ALLOW_PERMS)).toEqual(keys(LOCK_DENY_PERMS));
        expect(keys(LOCK_CLEAR_PERMS)).toEqual(keys(LOCK_DENY_PERMS));
    });
});
