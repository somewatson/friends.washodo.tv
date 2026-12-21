/**
 * Twitch chat text helpers for the chat-runner. Twitch is a plain-text chat:
 * the shared command responder formats for Discord/Mattermost, so replies get
 * stripped of Markdown markers, and a leading "@<bot> …" mention is removed so
 * mentions trigger the same commands and chat-back as bare text.
 */

/** Strip Markdown the other platforms render (* * bold, `code`), and join
 *  lines — Twitch renders raw newlines as nothing, so a multi-line reply
 *  would mash together. Lines collapse to a " · " separator. */
export function twitchPlainText(text: string | null | undefined): string {
    return String(text || '')
        .replace(/\*\*/g, '')
        .replace(/`/g, '')
        .replace(/\r?\n+/g, ' · ')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Remove a leading "@<login>" or "@<userId>" mention token (case-insensitive,
 * boundary-checked so @washodobotx isn't matched). Returns the remainder;
 * a message that's only the mention yields an empty string.
 */
export function stripBotMention(text: string | null | undefined, login: string, userId: string | null): string {
    let out = String(text || '').trim();
    const names: string[] = [];
    if (String(login || '').trim()) names.push(String(login).trim());
    if (userId) names.push(String(userId));
    for (const name of names) {
        const re = new RegExp(`^@${escapeRegExp(name)}(?![\\w])`, 'i');
        if (re.test(out)) {
            out = out.replace(re, ' ').trim();
            break;
        }
    }
    return out;
}

/**
 * Merge a tmi USERSTATE `mod` reading into the runner's per-channel mod map.
 *
 * USERSTATE is only received when the bot JOINS a channel and every time the
 * bot itself sends a PRIVMSG — and Twitch does not reliably report `mod` on
 * those (the accurate status is reflected once the bot speaks). Accepting a
 * falsy/missing reading as "not modded" used to gate the bot out of chats it
 * actually moderates, and the resulting silence suppressed the very USERSTATE
 * that would have corrected it — the bot stayed muted until someone pressed
 * "Re-check mod status" in the Warden. So this policy is:
 *   - a TRUTHY reading can only UPGRADE a room to modded (the live "streamer
 *     just /mod'ed the bot" signal), and
 *   - a FALSY reading is never trusted: it neither downgrades a modded room
 *     nor records a not-modded state. Downgrades are the exclusive job of the
 *     Helix refresh (`refreshModState` in the chat-runner — boot, every
 *     reconnect, the 10-minute tick, and the manual button).
 *
 * @returns 'upgraded' when the room moved to modded, 'ignored' when the
 *          reading changed nothing (already modded, or a falsy reading).
 */
export function applyUserStateMod(map: Map<string, boolean>, room: string, mod: boolean): 'upgraded' | 'ignored' {
    if (!mod) {
        // Falsy/missing `mod` on a JOIN or own-PRIVMSG USERSTATE is not
        // trustworthy — never downgrade and never record from it.
        return 'ignored';
    }
    if (map.get(room) === true) return 'ignored'; // already modded — no-op
    map.set(room, true);
    return 'upgraded';
}

/**
 * Compare two chat texts for the broadcast dedup: case-fold, trim, and collapse
 * any run of whitespace to a single space. The bot stores exactly the text it
 * sent, so this only needs to shrug off cosmetic variance (edited trailing
 * spaces, an extra line break), not semantic differences. Two empty strings are
 * "no message", never "the same message".
 */
export function sameTwitchMessage(a: string | null | undefined, b: string | null | undefined): boolean {
    const norm = (s: string | null | undefined) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const na = norm(a);
    const nb = norm(b);
    if (!na && !nb) return false;
    return na === nb;
}

/**
 * The pure broadcast/one-off-send dedup decision. The chat-runner feeds it the
 * echo-confirmed ground truth (the most recent bot message in the channel and
 * the bot messages within the dedup window) and it answers "repeat or not":
 *   - `force` — trusted operator override, never a duplicate;
 *   - the most recent bot message matching the text ⇒ `last-message`;
 *   - any bot message within the window matching the text ⇒ `recent-window`.
 * The caller is responsible for fetching the window rows and for logging the
 * skip (this returns the decision + reason only).
 */
export function evaluateSendDedup(opts: {
    text: string | null | undefined;
    force?: boolean;
    lastBotMessage?: string | null;
    recentWindowMessages?: Array<string>;
}): { duplicate: boolean, reason: 'last-message' | 'recent-window' | null } {
    if (opts.force) return { duplicate: false, reason: null };
    const text = String(opts.text || '').trim();
    if (!text) return { duplicate: false, reason: null };
    if (sameTwitchMessage(opts.lastBotMessage, text)) return { duplicate: true, reason: 'last-message' };
    for (const m of opts.recentWindowMessages || []) {
        if (sameTwitchMessage(m, text)) return { duplicate: true, reason: 'recent-window' };
    }
    return { duplicate: false, reason: null };
}

export interface ChatterBadgePill {
    kind: 'mod' | 'vip' | 'sub' | 'broadcaster';
    label: string;
}

/**
 * Reduce a message's badge map to the small status pills the feed renders next
 * to the chatter name (mod / VIP / subscriber w/ tier + months / broadcaster).
 * `badges` is the stored JSON (a tmi object keyed by badge kind, e.g.
 * `{ subscriber: "2000", moderator: 1, vip: 1 }`); `badgeInfo` is the stored
 * badge-info string (subscriber months, e.g. `subscriber/12`). Pure + tolerant:
 * anything unparseable simply yields no pill. Only chat-relevant badges are
 * emitted — follower/etc. are ignored.
 */
export function parseBadgePills(badges: string | null | undefined, badgeInfo?: string | null): ChatterBadgePill[] {
    let map: Record<string, any> = {};
    if (badges) {
        try {
            const parsed = JSON.parse(badges);
            if (parsed && typeof parsed === 'object') map = parsed;
        } catch { /* tolerate */ }
    }
    const pills: ChatterBadgePill[] = [];
    const has = (k: string) => map[k] != null && String(map[k]) !== '0' && String(map[k]) !== 'false' && String(map[k]) !== '';

    if (has('broadcaster') || has('staff') || has('admin') || has('global_mod')) {
        pills.push({ kind: 'broadcaster', label: 'BROADCAST' });
    }
    if (has('moderator')) pills.push({ kind: 'mod', label: 'MOD' });
    if (has('vip')) pills.push({ kind: 'vip', label: 'VIP' });

    if (Object.prototype.hasOwnProperty.call(map, 'subscriber') || Object.prototype.hasOwnProperty.call(map, 'founder')) {
        const tierRaw = map.subscriber != null ? String(map.subscriber) : (map.founder != null ? String(map.founder) : '0');
        // Real Twitch tier codes: "1000"/"2000"/"3000" (and "0" for Prime/base).
        // Anything else (e.g. "1") is not a tier — keep the base SUB label.
        let tier: number | null = null;
        if (tierRaw === '2000') tier = 2;
        else if (tierRaw === '3000') tier = 3;
        let label = tier === 2 || tier === 3 ? `SUB ${tier}` : 'SUB';
        const months = badgeMonths(badgeInfo);
        if (months > 0) label += ` · ${months}mo`;
        pills.push({ kind: 'sub', label });
    }

    return pills;
}

/** Pull the subscriber month count out of the stored badge-info tag. */
function badgeMonths(badgeInfo: string | null | undefined): number {
    if (!badgeInfo) return 0;
    let raw = String(badgeInfo);
    const m = raw.match(/subscriber\/(\d+)/);
    if (m) return Math.max(0, Number(m[1]));
    const jsonM = raw.match(/"subscriber"\s*:\s*"?(\d+)"?/);
    if (jsonM) return Math.max(0, Number(jsonM[1]));
    return 0;
}

export interface EmoteOccurrence {
    id: string;
    start: number;
    end: number;
    code: string;
}

/**
 * Parse a stored emote tag (`{ "<id>": ["start-end", …] | [{start,end},…] }`)
 * into sorted, non-overlapping occurrences with the emote's code text (what
 * the chat actually displays). The runner stores `JSON.stringify(tags.emotes)`
 * as delivered by tmi.js. Ranges are Twitch's positions into the raw message;
 * out-of-range or overlapping spans are dropped so rendering never corrupts
 * the text. Pure + unit-tested; the browser mirror lives in chat-feed.js.
 */
export function buildEmoteOccurrences(message: string | null | undefined, emotesJson: string | null | undefined): EmoteOccurrence[] {
    const text = String(message || '');
    const out: EmoteOccurrence[] = [];
    if (!text || !emotesJson) return out;
    let parsed: Record<string, any> = {};
    try {
        const p = JSON.parse(emotesJson);
        if (p && typeof p === 'object') parsed = p;
    } catch {
        return out;
    }

    const occ: Array<{ id: string, start: number, end: number }> = [];
    for (const [id, ranges] of Object.entries(parsed)) {
        if (!Array.isArray(ranges)) continue;
        for (const r of ranges) {
            let start = -1;
            let end = -1;
            if (r && typeof r === 'object' && 'start' in r && 'end' in r) {
                start = Number(r.start);
                end = Number(r.end);
            } else if (typeof r === 'string') {
                const mm = r.match(/^(\d+)-(\d+)$/);
                if (!mm) continue;
                start = Number(mm[1]);
                end = Number(mm[2]);
            }
            if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) continue;
            occ.push({ id: String(id), start, end });
        }
    }
    // Newest-first iteration, then keep the earliest-occurring span per emote
    // and drop any span that overlaps a previously kept one.
    const kept: EmoteOccurrence[] = [];
    const covered = new Map<number, number>(); // start -> end of kept spans
    const sorted = occ.sort((a, b) => a.start - b.start || (a.end - b.end));
    for (const o of sorted) {
        let overlaps = false;
        for (const [s, e] of covered) {
            if (o.start <= e && o.end >= s) { overlaps = true; break; }
        }
        if (overlaps) continue;
        const code = text.slice(o.start, o.end + 1);
        if (!code) continue;
        covered.set(o.start, o.end);
        kept.push({ id: o.id, start: o.start, end: o.end, code });
    }
    return kept;
}
