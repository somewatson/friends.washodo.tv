import { DIGEST_CHANNEL_NAME, LEGACY_LIVE_CHANNEL_NAME, LIVE_CHANNEL_NAME } from '../../utils/discordSetup';
import { PermissionFlagsBits } from 'discord.js';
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
    /**
     * Apply/refresh the staff-only posting lock on the given channels —
     * idempotent (deprives @everyone, allows staff roles). Optional so pure
     * callers/tests without a Discord adapter can keep ignoring permissions.
     */
    lockChannels?(channelIds: string[], allowRoleIds: string[]): Promise<void>;
    /**
     * Remove the posting lock the bot applied (idempotent + non-destructive:
     * only the deny/allow bits the lock owns are cleared, never whole
     * overwrites, so manual server overrides survive).
     */
    unlockChannels?(channelIds: string[], allowRoleIds: string[]): Promise<void>;
}

export type LiveChannelAction = 'created' | 'renamed' | 'remaining_live' | 'remaining_legacy';
export type DigestChannelAction = 'created' | 'existing';

export interface ReconcileResult {
    liveChannelId: string;
    announcementsChannelId: string;
    liveAction: LiveChannelAction;
    digestAction: DigestChannelAction;
    /** true when this run applied the staff-only lock to both channels. */
    lockApplied: boolean;
    /** When the lock was requested but Discord refused it (e.g. the bot role
     *  is missing MANAGE_ROLES), the failure text — channels still reconcile. */
    lockError?: string | null;
}

export interface ReconcileOptions {
    storedLiveId?: string | null;
    /** Staff-only posting lock: enabled + explicit extra role ids (blank = auto-detect). */
    lock?: { enabled: boolean; allowRoleIds?: string[] } | null;
}

const TEXT_TYPES = new Set([0, 5]);

export async function reconcileChannels(provider: SetupChannelProvider, opts: ReconcileOptions = {}): Promise<ReconcileResult> {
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

    // ----- lock (staff-only posting) ------------------------------------------
    // Applying is idempotent; clearing is left to an explicit unlock action so
    // a plain setup never silently wipes manual server permission overrides.
    // A refused lock (Discord 50013 — the bot role lacks MANAGE_ROLES, which
    // Discord requires for permission-overwrite edits) NEVER fails the setup:
    // the channels are still reconciled and the caller gets lockApplied=false +
    // lockError so it can tell the operator what happened.
    let lockApplied = false;
    let lockError: string | null = null;
    if (opts?.lock?.enabled && typeof provider.lockChannels === 'function') {
        try {
            await provider.lockChannels([liveId, digestId], opts.lock.allowRoleIds || []);
            lockApplied = true;
        } catch (error: any) {
            lockError = String(error?.message || error || 'lock failed');
            Logger.warn('DISCORD_SETUP', `Staff lock not applied on ${liveId}/${digestId} | Context: ${lockError}`);
        }
    }

    Logger.info('DISCORD_SETUP', `Reconciled channels: live=${liveAction} (${liveId}), digest=${digestAction} (${digestId})${lockApplied ? ', lockApplied' : lockError ? `, lockSkipped: ${lockError}` : ''}.`);
    return {
        liveChannelId: liveId,
        announcementsChannelId: digestId,
        liveAction,
        digestAction,
        lockApplied,
        // Only present when the lock was requested and refused — callers that
        // never lock (or lock successfully) get a lockApplied-only result.
        ...(lockError ? { lockError } : {}),
    };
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
        // ----- staff-only posting lock ----------------------------------------
        async lockChannels(channelIds, allowRoleIds) {
            const allowed = await collectStaffRoleIds(guild, allowRoleIds || []);
            const everyoneId = guild.roles?.everyone?.id ? String(guild.roles.everyone.id) : '';
            for (const cid of channelIds || []) {
                const ch = await guild.channels.fetch(String(cid));
                if (!ch || typeof ch?.permissionOverwrites?.edit !== 'function') continue;
                if (everyoneId) await ch.permissionOverwrites.edit(everyoneId, LOCK_DENY_PERMS);
                for (const rid of allowed) await ch.permissionOverwrites.edit(rid, LOCK_ALLOW_PERMS);
            }
        },
        async unlockChannels(channelIds, allowRoleIds) {
            const allowed = await collectStaffRoleIds(guild, allowRoleIds || []);
            const everyoneId = guild.roles?.everyone?.id ? String(guild.roles.everyone.id) : '';
            for (const cid of channelIds || []) {
                const ch = await guild.channels.fetch(String(cid));
                if (!ch || typeof ch?.permissionOverwrites?.edit !== 'function') continue;
                // Clearing only the lock's own bits leaves every other
                // (possibly manual) overwrite untouched.
                if (everyoneId) await ch.permissionOverwrites.edit(everyoneId, LOCK_CLEAR_PERMS);
                for (const rid of allowed) await ch.permissionOverwrites.edit(rid, LOCK_CLEAR_PERMS);
            }
        },
    };
}

/**
 * Roles allowed to post in a locked channel: any role with a moderation-level
 * permission (Administrator, Kick/Ban/Timeout Members, Manage Server) plus the
 * explicit ids from the Warden "moderator role IDs" field. Never @everyone.
 */
async function collectStaffRoleIds(guild: any, extraIds: string[]): Promise<string[]> {
    const allowed = new Set<string>();
    try {
        const roles = await guild.roles?.fetch?.();
        for (const role of Array.from(roles?.values?.() || []) as any[]) {
            const perms = role?.permissions;
            if (perms && typeof perms.has === 'function' && MODERATION_PERM_FLAGS.some((f) => perms.has(f))) {
                allowed.add(String(role.id));
            }
        }
    } catch {
        /* role fetch failed — fall back to the explicit ids only */
    }
    for (const id of extraIds || []) {
        const t = String(id).trim();
        if (t) allowed.add(t);
    }
    if (guild.roles?.everyone?.id) allowed.delete(String(guild.roles.everyone.id));
    return Array.from(allowed);
}

const MODERATION_PERM_FLAGS = [
    PermissionFlagsBits.Administrator,
    PermissionFlagsBits.KickMembers,
    PermissionFlagsBits.BanMembers,
    PermissionFlagsBits.ModerateMembers,
    PermissionFlagsBits.ManageGuild,
];

/**
 * Staff-only posting lock. Named flags only — every key MUST exist in
 * discord.js `PermissionFlagsBits`. (`CreatePost` used to be here; it was never
 * a real permission and crashed every !setup with `BitFieldInvalid` inside
 * `permissionOverwrites.edit`.) The guard below fails fast at load on typos.
 */
export const LOCK_DENY_PERMS: any = { SendMessages: false, CreatePublicThreads: false, CreatePrivateThreads: false, SendMessagesInThreads: false };
/** Staff roles keep the same surface open to them. */
export const LOCK_ALLOW_PERMS: any = { SendMessages: true, CreatePublicThreads: true, CreatePrivateThreads: true, SendMessagesInThreads: true };
/** null = remove the bit from the overwrite → inherit (back to normal). */
export const LOCK_CLEAR_PERMS: any = { SendMessages: null, CreatePublicThreads: null, CreatePrivateThreads: null, SendMessagesInThreads: null };

// Boot-time guard: a typo'd flag here would only surface when a lock is applied
// (permissionOverwrites.edit throws BitFieldInvalid) — validate at load instead.
for (const lockPerms of [LOCK_DENY_PERMS, LOCK_ALLOW_PERMS, LOCK_CLEAR_PERMS]) {
    for (const key of Object.keys(lockPerms)) {
        if (!(key in PermissionFlagsBits)) {
            throw new Error(`Invalid Discord permission flag in channel.setup.ts lock constants: "${key}"`);
        }
    }
}

