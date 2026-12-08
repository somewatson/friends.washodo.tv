import { buildLlmsTxt, buildRobotsTxt, buildSitemapXml } from '../src/utils/siteDiscovery';

describe('buildSitemapXml', () => {
    it('emits a well-formed urlset with every URL', () => {
        const xml = buildSitemapXml(['https://x.test/', 'https://x.test/streamer/alice']);
        expect(xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
        expect(xml).toMatch(/<loc>https:\/\/x\.test\/<\/loc>/);
        expect(xml).toMatch(/<loc>https:\/\/x\.test\/streamer\/alice<\/loc>/);
        expect(xml).toContain('<url>');
    });

    it('escapes special characters in URLs', () => {
        const xml = buildSitemapXml(['https://x.test/streamer/a&b?c=1&d=2']);
        expect(xml).toContain('https://x.test/streamer/a&amp;b?c=1&amp;d=2');
    });
});

describe('buildRobotsTxt', () => {
    it('welcomes all crawlers and points at the sitemap', () => {
        const robots = buildRobotsTxt('https://friends.washodo.tv');
        expect(robots).toContain('User-agent: *');
        expect(robots).toContain('Allow: /');
        expect(robots).toContain('Sitemap: https://friends.washodo.tv/sitemap.xml');
    });
});

describe('buildLlmsTxt', () => {
    const txt = buildLlmsTxt({
        baseUrl: 'https://friends.washodo.tv',
        summary: 'Real-time status for the Washodo community.',
        pages: [
            { path: '/feed', title: 'Activity feed', description: 'A rolling feed.' },
            { path: '/streamer/{username}', title: 'Streamer pages', description: 'Per-streamer detail.' },
        ],
        apis: [
            { path: 'streamers', title: 'Tracked streamers', description: 'List of members.' },
            { path: 'status/all', title: 'Live status', description: 'Live/offline for all.' },
        ],
    });

    it('includes the summary, pages, and API endpoints with descriptions', () => {
        expect(txt).toContain('# Washodo Friends');
        expect(txt).toContain('Real-time status for the Washodo community.');
        expect(txt).toContain('- [Activity feed](https://friends.washodo.tv/feed): A rolling feed.');
        expect(txt).toContain('## Public JSON APIs');
        expect(txt).toContain('[/api/streamers](https://friends.washodo.tv/api/streamers): List of members.');
        expect(txt).toContain('[/api/status/all](https://friends.washodo.tv/api/status/all): Live/offline for all.');
        expect(txt).toContain('Sitemap: https://friends.washodo.tv/sitemap.xml');
        expect(txt).toContain('RSS feed: https://friends.washodo.tv/feed.xml');
    });
});
