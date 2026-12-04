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

export async function fetchLinkMetadata(rawUrl: string, timeoutMs = 10000): Promise<LinkMetadata | null> {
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
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return null;
        const html = (await res.text()).slice(0, 200000);

        const metaContent = (names: string[]): string | undefined => {
            for (const name of names) {
                const find = new RegExp(`<meta[^>]*\\b(?:property|name)\\s*=\\s*["']${name}["'][^>]*>`, 'i');
                const tag = html.match(find)?.[0]
                    || html.match(new RegExp(`<meta[^>]*\\bcontent\\s*=\\s*["'][^"]*["'][^>]*\\b(?:property|name)\\s*=\\s*["']${name}["'][^>]*>`, 'i'))?.[0];
                if (!tag) continue;
                // Quote-tolerant: only exclude the SAME quote char that opens the value.
                const cm = tag.match(/content\s*=\s*("([^"]*)"|'([^']*)')/i);
                const value = cm ? (cm[2] !== undefined ? cm[2] : cm[3]) : undefined;
                if (value && value.trim()) return decodeEntities(value).trim();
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

        // Favicon: prefer the site's own <link rel="icon"> (resolved), else
        // the conventional /favicon.ico. No third-party favicon service.
        const iconMatch = html.match(/<link[^>]+rel=["'][^"']*icon[^"']*["'][^>]*href=["']([^"']+)["']/i)
            || html.match(/<link[^>]+href=["']([^"']+)["'][^>]*rel=["'][^"']*icon[^"']*["']/i);
        let iconUrl: string | null = null;
        if (iconMatch && iconMatch[1]) {
            try { iconUrl = new URL(iconMatch[1], url).toString(); } catch { iconUrl = null; }
        }
        if (!iconUrl) iconUrl = `${url.origin}/favicon.ico`;

        return {
            title: title || null,
            description: description || null,
            iconUrl,
            imageUrl,
        };
    } catch {
        return null;
    }
}
