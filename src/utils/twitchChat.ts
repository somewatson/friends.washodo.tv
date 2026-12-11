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
