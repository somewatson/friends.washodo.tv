import { buildFeedRss, escapeXml, toRfc822 } from '../src/utils/feedRss';

describe('feedRss', () => {
    it('escapes XML-sensitive characters and handles null', () => {
        expect(escapeXml(`<b>&"'`)).toBe('&lt;b&gt;&amp;&quot;&apos;');
        expect(escapeXml(null)).toBe('');
    });

    it('converts ISO timestamps to RFC 822 (UTC)', () => {
        expect(toRfc822('2026-12-04T08:05:00.000Z')).toBe('Fri, 04 Dec 2026 08:05:00 +0000');
    });

    it('falls back without throwing on bad dates', () => {
        expect(toRfc822('not-a-date')).toContain('GMT'); // Date#toUTCString fallback
    });

    it('builds a well-formed RSS 2.0 document with escaped content', () => {
        const xml = buildFeedRss({
            title: 'Test & Feed',
            link: 'https://x.test/feed',
            description: 'Desc <3',
            items: [
                { title: 'A & B', link: 'https://x.test', description: 'x < y', pubDate: '2026-12-04T00:00:00.000Z', guid: '1' },
            ],
        });
        expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
        expect(xml).toContain('<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">');
        expect(xml).toContain('Test &amp; Feed');
        expect(xml).toContain('<item>');
        expect(xml).toContain('A &amp; B');
        expect(xml).toContain('x &lt; y');
        expect(xml).toContain('<guid isPermaLink="false">feed:1</guid>');
        expect(xml).not.toContain('<description>Desc <3</description>');
    });

    it('escapes query strings in item links', () => {
        const xml = buildFeedRss({
            title: 't', link: 'l', description: 'd',
            items: [{ title: 't', link: 'https://x.test/?a=1&b=2', description: '', pubDate: 'x', guid: 'g' }],
        });
        expect(xml).toContain('https://x.test/?a=1&amp;b=2');
    });

    it('adds channel metadata (lastBuildDate + ttl) when provided', () => {
        const xml = buildFeedRss({
            title: 't', link: 'l', description: 'd',
            lastBuildDate: '2026-12-08T09:30:00.000Z',
            ttl: 30,
            items: [],
        });
        expect(xml).toContain('<lastBuildDate>Tue, 08 Dec 2026 09:30:00 +0000</lastBuildDate>');
        expect(xml).toContain('<ttl>30</ttl>');
    });

    it('omits optional channel fields when absent', () => {
        const xml = buildFeedRss({ title: 't', link: 'l', description: 'd', items: [] });
        expect(xml).not.toContain('<lastBuildDate>');
        expect(xml).not.toContain('<ttl>');
    });

    it('emits category and media:thumbnail on items that carry them', () => {
        const xml = buildFeedRss({
            title: 't', link: 'l', description: 'd', items: [
                { title: 'Live', link: 'https://t.tv/a', description: '', pubDate: '2026-12-08T00:00:00.000Z', guid: '1', category: 'twitch_live', mediaThumbnail: 'https://x.test/a.jpg' },
                { title: 'Plain', link: 'https://t.tv/b', description: '', pubDate: '2026-12-08T00:00:00.000Z', guid: '2' },
            ],
        });
        expect(xml).toContain('<category>twitch_live</category>');
        expect(xml).toContain('<media:thumbnail url="https://x.test/a.jpg" />');
        expect(xml).not.toContain('<category>Plain</category>');
    });
});
