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
