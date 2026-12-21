import { Logger } from './logger.service';

/**
 * Community Chat — page data + shared-chat composition for /chat.
 * Kept as a service so the route stays thin and the pure logic (compose/sanitize)
 * is unit-testable without any Twitch/DB calls.
 */

export const MAX_CHATS = 12;

export interface ChatStreamer {
    username: string;
    displayName: string;
    profilePic: string;
    isLive: boolean;
    broadcasterId: string | null;
}

export interface SharedChatGroup {
    session_id: string;
    host: string;          // login of the session host
    participants: string[]; // logins, host included
}

export type ChatPanel =
    | { type: 'shared', sessionId: string, host: string, participants: string[], label: string }
    | { type: 'single', username: string };

/**
 * Collapse a selection into panels: streamers in the same Twitch Shared Chat
 * session merge into ONE panel (the merged chat is identical across all of
 * them, so separate embeds would show the same conversation N times).
 */
export function composePanels(selection: string[], groups: SharedChatGroup[]): ChatPanel[] {
    const sel = [...new Set((selection || []).map((s) => String(s).toLowerCase().trim()).filter(Boolean))];
    if (sel.length === 0) return [];
    const panels: ChatPanel[] = [];
    const used = new Set<string>();
    for (const g of groups || []) {
        const parts = (g.participants || []).filter((p) => sel.includes(p));
        if (parts.length >= 2) {
            parts.forEach((p) => used.add(p));
            panels.push({
                type: 'shared',
                sessionId: g.session_id,
                host: g.host || parts[0]!,
                participants: parts,
                label: `Shared Chat: ${parts.join(' × ')}`,
            });
        }
    }
    for (const u of sel) {
        if (used.has(u)) continue;
        panels.push({ type: 'single', username: u });
    }
    return panels;
}

/** Validate + cap the ?channels= param against the known tracked usernames. */
export function sanitizeChannelParam(raw: string | undefined, known: Set<string>): string[] {
    const out: string[] = [];
    for (const part of String(raw || '').split(',')) {
        const u = String(part || '').toLowerCase().trim().replace(/^#/, '');
        if (u && known.has(u) && out.length < MAX_CHATS && !out.includes(u)) out.push(u);
    }
    return out;
}

/**
 * Validate the /api/chat/messages cursor pair. `before` and `after` are two
 * independent paging directions; sending both would silently clamp to a
 * window (`rowid > after AND rowid < before`) — reject it — and non-finite
 * (NaN) cursors must not fall through to the SQL. Pure + unit-testable.
 */
export function validateChatCursor(opts: { before?: number | null, after?: number | null }): { ok: true } | { ok: false, error: string } {
    const toNum = (v: number | null | undefined, name: string): number | null | { error: string } => {
        if (v === null || v === undefined) return null;
        const n = Number(v);
        if (!Number.isFinite(n)) return { error: `${name} must be a valid row id` };
        return n;
    };
    const before = toNum(opts.before, 'before');
    if (before && typeof before === 'object') return { ok: false, error: before.error };
    const after = toNum(opts.after, 'after');
    if (after && typeof after === 'object') return { ok: false, error: after.error };
    if (before !== null && after !== null) return { ok: false, error: 'Use either before or after to page, not both' };
    return { ok: true };
}

export class ChatService {
    private static GROUP_TTL_MS = 60000;
    private groupCache: { at: number, key: string, groups: SharedChatGroup[] } | null = null;

    constructor(private stateRepo: any, private twitch: any) {}

    /** Homepage-visible tracked Twitch streamers with display data + live status. */
    async getStreamers(): Promise<ChatStreamer[]> {
        const [members, friends, alwaysOn] = await Promise.all([
            this.stateRepo.getEntitiesByCategory('member'),
            this.stateRepo.getEntitiesByCategory('friend'),
            this.stateRepo.getEntitiesByCategory('247'),
        ]);
        const usernames = [...new Set([...members, ...friends, ...alwaysOn]
            .filter((s: any) => s && Number(s.show_on_page) !== 0)
            .map((s: any) => String(s.username || '').toLowerCase().trim())
            .filter(Boolean))];

        const [users, live] = await Promise.all([
            this.twitch.getUsers(usernames).catch(() => []),
            this.twitch.getLiveStreamers(usernames).catch(() => []),
        ]);
        const userMap = new Map<string, any>();
        for (const u of users || []) userMap.set(String(u.login || '').toLowerCase(), u);
        const liveSet = new Set((live || []).map((s: any) => String(s.user_login || '').toLowerCase()));

        return usernames.map((u) => {
            const user = userMap.get(u) || {};
            return {
                username: u,
                displayName: String(user.display_name || u),
                profilePic: String(user.profile_image_url || ''),
                isLive: liveSet.has(u),
                broadcasterId: user.id ? String(user.id) : null,
            };
        });
    }

    /** Active shared-chat sessions among the given streamers (cached 60s). */
    async detectSharedChats(streamers: ChatStreamer[]): Promise<SharedChatGroup[]> {
        const live = (streamers || []).filter((s: any) => s.isLive && s.broadcasterId);
        const key = live.map((s: any) => s.username).sort().join(',');
        if (this.groupCache && this.groupCache.key === key && Date.now() - this.groupCache.at < ChatService.GROUP_TTL_MS) {
            return this.groupCache.groups;
        }
        let groups: SharedChatGroup[] = [];
        try {
            const sessions = (await this.twitch.getSharedChatSessions(live.map((s: any) => s.broadcasterId))) || [];
            const idToLogin = new Map<string, string>();
            for (const s of streamers) if (s.broadcasterId) idToLogin.set(s.broadcasterId, s.username);
            groups = sessions
                .map((sess: any) => ({
                    session_id: String(sess.session_id || ''),
                    host: idToLogin.get(String(sess.host_broadcaster_id || '')) || '',
                    participants: (sess.participants || [])
                        .map((p: any) => idToLogin.get(String(p.broadcaster_id || '')) || '')
                        .filter(Boolean),
                }))
                .filter((g: any) => g.participants.length >= 2);
        } catch (error: any) {
            Logger.debug('ChatService', `Shared-chat detection unavailable | Context: ${error?.message}`);
        }
        this.groupCache = { at: Date.now(), key, groups };
        return groups;
    }
}
