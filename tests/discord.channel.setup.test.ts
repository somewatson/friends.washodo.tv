import { reconcileChannels, SetupChannelProvider } from '../src/services/discord/channel.setup';
import { DIGEST_CHANNEL_NAME, LIVE_CHANNEL_NAME, LEGACY_LIVE_CHANNEL_NAME, parseDiscordOwnerIds, isDiscordSetupOwner, DEFAULT_DISCORD_SETUP_OWNER_ID } from '../src/utils/discordSetup';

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
        expect(r).toEqual({ liveChannelId: 'live-1', announcementsChannelId: 'digest-1', liveAction: 'remaining_live', digestAction: 'existing' });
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
