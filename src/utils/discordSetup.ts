/**
 * Who may run `!setup` (and channel renames): the DB-managed owner allowlist
 * OR Manage Channels/Manage Server on the guild. Pure + testable; the caller
 * decides how to read member permissions.
 */

export const DEFAULT_DISCORD_SETUP_OWNER_ID = '767984586826448906';
export const SETUP_OWNERS_SETTING_KEY = 'discord_setup_owner_ids';

/** "📯-ward-live" / "📌-ward-digest" — the two-channel layout. */
export const LIVE_CHANNEL_NAME = '📯-ward-live';
export const LEGACY_LIVE_CHANNEL_NAME = '📯-ward-bot';
export const DIGEST_CHANNEL_NAME = '📌-ward-digest';

/** Parse the bot_settings value (comma-separated snowflakes); empty → default owner. */
export function parseDiscordOwnerIds(value: string | null | undefined): string[] {
    const raw = String(value || '').trim();
    const source = raw || DEFAULT_DISCORD_SETUP_OWNER_ID;
    return source
        .split(',')
        .map((s) => s.trim())
        .filter((s) => /^\d{15,20}$/.test(s));
}

export function isDiscordSetupOwner(userId: string, ownerIds: string[]): boolean {
    return ownerIds.includes(String(userId || ''));
}

/**
 * Parse the Warden "moderator role IDs" field (comma/space/semicolon-separated
 * snowflakes) → trimmed non-empty ids. Blank = auto-detect staff by moderation
 * permissions instead.
 */
export function parseDiscordRoleIds(value: string | null | undefined): string[] {
    return String(value || '')
        .split(/[\s,;]+/)
        .map((s) => s.trim())
        .filter(Boolean);
}

/** True when the (member) has channel-management rights. */
export function hasDiscordManagePerms(member: any): boolean {
    try {
        const perms = member?.permissions;
        if (!perms) return false;
        return perms.has('ManageChannels') || perms.has('ManageGuild');
    } catch {
        return false;
    }
}
