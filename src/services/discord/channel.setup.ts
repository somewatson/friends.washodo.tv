import { DIGEST_CHANNEL_NAME, LEGACY_LIVE_CHANNEL_NAME, LIVE_CHANNEL_NAME } from '../../utils/discordSetup';
import { Logger } from '../logger.service';

/**
 * The two-channel reconciliation ("Set up channels"). ONE convergent function
 * used by every entry point (!setup / Warden / OAuth) so the process can never
 * drift or duplicate:
 *
 *   LIVE:  stored id → legacy "📯-ward-bot" by name (renamed) → "📯-ward-live"
 *          by name → create. Renaming is a no-op when the name already matches.
 *   DIGEST: "📌-ward-digest" by name → create.
 *
 * Idempotent by construction: re-running converges to the same ids and names.
 */

export interface GuildChannelLite {
    id: string;
    name: string;
    type: number;
}

export interface SetupChannelProvider {
    listChannels(): Promise<GuildChannelLite[]>;
    /** Creates an announcement channel (type 5), falling back to text (type 0). */
    createChannel(name: string, topic: string): Promise<{ id: string }>;
    renameChannel(id: string, name: string): Promise<void>;
}

export type LiveChannelAction = 'created' | 'renamed' | 'remaining_live' | 'remaining_legacy';
export type DigestChannelAction = 'created' | 'existing';

export interface ReconcileResult {
    liveChannelId: string;
    announcementsChannelId: string;
    liveAction: LiveChannelAction;
    digestAction: DigestChannelAction;
}

const TEXT_TYPES = new Set([0, 5]);

export async function reconcileChannels(provider: SetupChannelProvider, opts: { storedLiveId?: string | null } = {}): Promise<ReconcileResult> {
    const channels = await provider.listChannels();
    const textChannels = (channels || []).filter((c) => Boolean(c) && TEXT_TYPES.has(c.type));

    // ----- live (alerts) channel ------------------------------------------------
    let liveId: string;
    let liveAction: LiveChannelAction;
    const byId = textChannels.find((c) => String(c.id) === String(opts.storedLiveId || ''));
    if (byId) {
        liveId = byId.id;
        if (byId.name !== LIVE_CHANNEL_NAME) {
            await provider.renameChannel(byId.id, LIVE_CHANNEL_NAME);
            liveAction = 'renamed';
        } else {
            liveAction = 'remaining_live';
        }
    } else {
        const legacy = textChannels.find((c) => c.name === LEGACY_LIVE_CHANNEL_NAME);
        const live = textChannels.find((c) => c.name === LIVE_CHANNEL_NAME);
        if (legacy) {
            liveId = legacy.id;
            await provider.renameChannel(legacy.id, LIVE_CHANNEL_NAME);
            liveAction = 'renamed';
        } else if (live) {
            liveId = live.id;
            liveAction = 'remaining_live';
        } else {
            const created = await provider.createChannel(LIVE_CHANNEL_NAME, 'Live alerts for the Washodo community.');
            liveId = created.id;
            liveAction = 'created';
        }
    }

    // ----- digest (announcements) channel -------------------------------------------
    const existingDigest = textChannels.find((c) => c.name === DIGEST_CHANNEL_NAME);
    let digestId = existingDigest?.id || '';
    let digestAction: DigestChannelAction = 'existing';
    if (!digestId) {
        const created = await provider.createChannel(DIGEST_CHANNEL_NAME, 'Community broadcasts and the daily digest.');
        digestId = created.id;
        digestAction = 'created';
    }

    Logger.info('DISCORD_SETUP', `Reconciled channels: live=${liveAction} (${liveId}), digest=${digestAction} (${digestId}).`);
    return { liveChannelId: liveId, announcementsChannelId: digestId, liveAction, digestAction };
}

/** Adapter used by the bot-runner and the !setup handler (discord.js guild). */
export function discordJsSetupProvider(guild: any): SetupChannelProvider {
    return {
        async listChannels() {
            const fetched = await guild.channels.fetch();
            // discord.js collections can hold null entries for channels that
            // vanished mid-fetch or couldn't be resolved — skipping them keeps
            // the reconcile from blowing up with "Cannot read properties of
            // null (reading 'id')".
            return Array.from(fetched.values())
                .filter((c) => Boolean(c))
                .map((c: any) => ({
                    id: String(c.id || ''),
                    name: String(c.name || ''),
                    type: Number(c.type ?? 0),
                }));
        },
        async createChannel(name, topic) {
            let ch: any;
            try {
                ch = await guild.channels.create({ name, type: 5, topic });
            } catch {
                ch = await guild.channels.create({ name, type: 0, topic });
            }
            if (!ch) throw new Error('Channel create returned nothing — check the bot has Manage Channels permissions.');
            return { id: String(ch.id) };
        },
        async renameChannel(id, name) {
            const ch = await guild.channels.fetch(id);
            if (!ch) throw new Error('Channel not found for rename.');
            await ch.setName(name);
        },
    };
}

