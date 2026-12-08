/**
 * RSS 2.0 builder for the activity feed (/feed.xml). Pure and side-effect free
 * so it can be unit-tested; the route feeds it decorated feed events.
 * Supports Media RSS thumbnails, per-item categories and channel metadata.
 */

export interface RssFeedItem {
    title: string;
    link: string;
    description: string;
    /** ISO 8601; converted to RFC 822 for RSS. */
    pubDate: string;
    guid: string;
    /** Optional page thumbnail — emitted as media:thumbnail (no length needed). */
    mediaThumbnail?: string;
    /** Optional per-item category tag (e.g. the feed event type). */
    category?: string;
}

export interface RssFeed {
    title: string;
    link: string;
    description: string;
    /** ISO 8601 for the channel <lastBuildDate>. */
    lastBuildDate?: string;
    ttl?: number;
    items: RssFeedItem[];
}

const XML_ESCAPE: Record<string, string> = {
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
};

export function escapeXml(s: unknown): string {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => XML_ESCAPE[c] || c);
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** ISO 8601 -> RFC 822 (e.g. "Fri, 04 Dec 2026 12:00:00 +0000"). */
export function toRfc822(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return new Date().toUTCString();
    const p = (n: number) => String(n).padStart(2, '0');
    return `${DAYS[d.getUTCDay()]}, ${p(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} ` +
        `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`;
}

export function buildFeedRss(feed: RssFeed): string {
    const channel =
        `    <title>${escapeXml(feed.title)}</title>\n` +
        `    <link>${escapeXml(feed.link)}</link>\n` +
        `    <description>${escapeXml(feed.description)}</description>\n` +
        (feed.lastBuildDate ? `    <lastBuildDate>${toRfc822(feed.lastBuildDate)}</lastBuildDate>\n` : '') +
        (feed.ttl !== undefined ? `    <ttl>${feed.ttl}</ttl>\n` : '');
    const itemXml = (feed.items || []).map((it) =>
        `    <item>\n` +
        `        <title>${escapeXml(it.title)}</title>\n` +
        `        <link>${escapeXml(it.link)}</link>\n` +
        `        <guid isPermaLink="false">feed:${escapeXml(it.guid)}</guid>\n` +
        `        <pubDate>${toRfc822(it.pubDate)}</pubDate>\n` +
        (it.category ? `        <category>${escapeXml(it.category)}</category>\n` : '') +
        (it.mediaThumbnail ? `        <media:thumbnail url="${escapeXml(it.mediaThumbnail)}" />\n` : '') +
        `        <description>${escapeXml(it.description)}</description>\n` +
        `    </item>`
    ).join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>\n` +
        `<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">\n` +
        `  <channel>\n${channel}${itemXml}\n  </channel>\n` +
        `</rss>\n`;
}
