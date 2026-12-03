/**
 * Best-effort link preview metadata (OG / Twitter / <title>/<description>
 * parsing + a favicon URL via Google's s2 favicons service). Used for the
 * public profile link preview cards; results are cached in the DB.
 */

export interface LinkMetadata {
    title: string | null;
    description: string | null;
    iconUrl: string;
    imageUrl: string | null;
}

function decodeEntities(s: string): string {
    return s
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;|&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)));
}

export async function fetchLinkMetadata(rawUrl: string): Promise<LinkMetadata | null> {
    let url: URL;
    try { url = new URL(rawUrl); } catch { return null; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;

    try {
        const res = await fetch(url.toString(), {
            redirect: 'follow',
            headers: {
                'User-Agent': 'Mozilla/5.0 (compatible; WashodoWard-LinkBot/1.0)',
                'Accept-Language': 'en',
            },
            signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) return null;
        const html = (await res.text()).slice(0, 200000);

        const metaContent = (names: string[]): string | undefined => {
            for (const name of names) {
                const re = new RegExp(`<meta[^>]+(?:property|name)=["']${name}["'][^>]*content=["']([^"']*)["']`, 'i');
                const m = html.match(re);
                if (m && m[1]) return decodeEntities(m[1]).trim();
            }
            return undefined;
        };

        const title = metaContent(['og:title', 'twitter:title'])
            || (html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || '').trim()
            || null;
        const description = metaContent(['og:description', 'twitter:description', 'description']) || null;
        const image = metaContent(['og:image', 'twitter:image']);
        let imageUrl: string | null = null;
        if (image) {
            try { imageUrl = new URL(image, url).toString(); } catch { imageUrl = null; }
        }

        return {
            title: title || null,
            description: description || null,
            iconUrl: `https://www.google.com/s2/favicons?domain=${encodeURIComponent(url.hostname)}&sz=64`,
            imageUrl,
        };
    } catch {
        return null;
    }
}
