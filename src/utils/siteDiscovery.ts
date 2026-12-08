import { escapeXml } from './feedRss';

/**
 * Machine surfaces for search engines and LLM crawlers — pure builders so the
 * routes stay thin and everything is unit-testable:
 *  - sitemap.xml  (Google/Bing/others)
 *  - robots.txt   (crawler policy + sitemap pointer; all bots welcome)
 *  - llms.txt     (llmstxt.org-style manifest of pages + public JSON APIs)
 */

export function buildSitemapXml(urls: string[]): string {
    const body = (urls || [])
        .map((u) => `  <url>\n    <loc>${escapeXml(u)}</loc>\n  </url>`)
        .join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>\n` +
        `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`;
}

export function buildRobotsTxt(baseUrl: string): string {
    return [
        '# Washodo Friends — all crawlers (including AI indexers) are welcome.',
        '# Everything public here; please be polite with rate limits.',
        'User-agent: *',
        'Allow: /',
        '',
        `Sitemap: ${baseUrl}/sitemap.xml`,
        '',
    ].join('\n');
}

export interface LlmsEntry {
    path: string;
    title: string;
    description: string;
}

export interface LlmsTxtInput {
    baseUrl: string;
    summary: string;
    pages: LlmsEntry[];
    apis: LlmsEntry[];
}

export function buildLlmsTxt(input: LlmsTxtInput): string {
    const base = String(input.baseUrl || '').replace(/\/+$/, '');
    const pageLines = (input.pages || []).map((p) => `- [${p.title}](${base}${p.path}): ${p.description}`).join('\n');
    const apiLines = (input.apis || []).map((a) => `- [/api/${a.path.replace(/^\//, '')}](${base}/api/${a.path.replace(/^\//, '')}): ${a.description}`).join('\n');
    return [
        `# Washodo Friends`,
        ``,
        `> ${input.summary}`,
        ``,
        `- Homepage: ${base}`,
        `- Sitemap: ${base}/sitemap.xml`,
        `- RSS feed: ${base}/feed.xml`,
        ``,
        `## Pages`,
        pageLines,
        ``,
        `## Public JSON APIs`,
        apiLines,
        ``,
    ].join('\n');
}
