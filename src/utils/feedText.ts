/**
 * Safe text helpers for admin-authored feed posts ("Note" cards):
 *  - escapeHtml: escape arbitrary text/source strings before HTML insertion.
 *  - extractMentions: pull unique @username tokens out of a post body.
 *  - linkifyMentions: render a post body as safe HTML, turning the *validated*
 *    mention list into links to the streamer profile page.
 *
 * Everything is escaped first; only mention replacements add markup, and they
 * come from the validated, [a-z0-9_] username list — never from raw input.
 */

const MENTION_RE = /@([A-Za-z0-9_]{2,})/g;

const ESCAPE_MAP: Record<string, string> = {
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
};

/** Escape a string for safe HTML insertion. */
export function escapeHtml(s: unknown): string {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESCAPE_MAP[c] || c);
}

/** Unique, lowercased @mention usernames found in a post body. */
export function extractMentions(text: string | null | undefined): string[] {
    const out: string[] = [];
    const src = String(text || '');
    let m: RegExpExecArray | null;
    while ((m = MENTION_RE.exec(src))) {
        if (m[1]) out.push(m[1].toLowerCase());
    }
    return [...new Set(out)];
}

/**
 * Post body -> safe HTML with mention links. `mentions` is the validated list
 * stored with the post (only tracked streamers). A negative lookbehind keeps
 * email-like content (e.g. "a@somewatson.com") from being linked.
 */
export function linkifyMentions(text: string | null | undefined, mentions: string[]): string {
    const escaped = escapeHtml(text);
    const valid = [...new Set((mentions || [])
        .map((m) => String(m).toLowerCase())
        .filter((m) => /^[a-z0-9_]{2,}$/.test(m)))];
    if (!valid.length) return escaped;

    const safe = valid.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const re = new RegExp(`(?<![a-z0-9_])@(${safe.join('|')})\\b`, 'gi');
    return escaped.replace(re, (match, name: string) => {
        const nav = String(name).toLowerCase();
        return `<a class="feed-mention" href="/streamer/${nav}">@${nav}</a>`;
    });
}
