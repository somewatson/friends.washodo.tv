import { Router } from 'express';
import axios from 'axios';
import { withRetry } from '../utils/resilience';
import { Logger } from '../services/logger.service';

/**
 * Same-origin proxy for third-party page assets (Google Fonts + Phosphor).
 *
 * Admin and site pages previously loaded these straight from
 * fonts.googleapis.com / fonts.gstatic.com / unpkg.com — on LAN/dev boxes
 * whose DNS can't resolve public hosts, every page logged
 * ERR_NAME_NOT_RESOLVED. With this router the browser only ever fetches OUR
 * origin; the server (which has working DNS) fetches once and caches with a
 * TTL. If the server can't reach the upstream either, we 503 with a tiny body
 * and the page just falls back to system fonts — still no console noise.
 */

const GOOGLE_CSS_URL = 'https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700;800&family=Source+Serif+4:ital,opsz,wght@0,8..60,400;0,8..60,500;0,8..60,600;1,8..60,400&display=swap';
const PHOSPHOR_URL = 'https://unpkg.com/@phosphor-icons/web';

const CSS_TTL_MS = 10 * 60 * 1000;
const BINARY_TTL_MS = 60 * 60 * 1000;

interface CacheEntry { at: number; body: Buffer; type: string; }

const cache = new Map<string, CacheEntry>();
/** woff2 proxy index → the rewrite target's real gstatic URL (paired with the CSS cache). */
const gstaticMap = new Map<number, string>();

async function fetchBuffer(url: string, label: string): Promise<Buffer> {
    const res = await withRetry(
        () => axios.get(url, { responseType: 'arraybuffer', timeout: 10000 }),
        2,
        1000,
        (err: any, attempt: number) => Logger.warn('[Assets]', `${label} retry ${attempt}: ${err?.message || err}`),
    );
    return Buffer.from(res.data as ArrayBuffer);
}

async function cached(key: string, ttl: number, label: string, load: () => Promise<Buffer>, type: string): Promise<CacheEntry> {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit;
    const body = await load();
    const entry: CacheEntry = { at: Date.now(), body, type };
    cache.set(key, entry);
    return entry;
}

export function createAssetRouter(): Router {
    const router = Router();

    router.get('/assets/fonts.css', async (_req, res) => {
        try {
            const key = 'fonts:css';
            // Reset the pair so the rewrite map can never drift from the CSS.
            gstaticMap.clear();
            const entry = await cached(key, CSS_TTL_MS, 'fonts.css', async () => {
                const raw = await fetchBuffer(GOOGLE_CSS_URL, 'fonts.css');
                let idx = 0;
                const css = raw.toString('utf8').replace(
                    /url\((https:\/\/fonts\.gstatic\.com\/[^)]+)\)/g,
                    (_m: string, u: string) => {
                        gstaticMap.set(idx, u);
                        return `url(/assets/woff2/${idx++})`;
                    },
                );
                return Buffer.from(css, 'utf8');
            }, 'text/css');
            res.setHeader('Content-Type', 'text/css; charset=utf-8');
            res.setHeader('Cache-Control', 'public, max-age=86400');
            res.send(entry.body);
        } catch {
            res.status(503).setHeader('Content-Type', 'text/plain; charset=utf-8').send('/* fonts unavailable — using system fonts */');
        }
    });

    router.get('/assets/woff2/:index', async (req, res) => {
        const index = Number(req.params.index);
        try {
            const gstaticUrl = gstaticMap.get(index);
            if (!gstaticUrl) throw new Error(`no mapping for woff2 #${index}`);
            const entry = await cached(`woff2:${index}`, BINARY_TTL_MS, `woff2#${index}`, () => fetchBuffer(gstaticUrl, `woff2#${index}`), 'font/woff2');
            res.setHeader('Content-Type', entry.type);
            res.setHeader('Cache-Control', 'public, max-age=86400');
            res.send(entry.body);
        } catch {
            res.status(503).send(Buffer.from(''));
        }
    });

    router.get('/assets/phosphor.js', async (_req, res) => {
        try {
            const entry = await cached('phosphor:js', BINARY_TTL_MS, 'phosphor.js', () => fetchBuffer(PHOSPHOR_URL, 'phosphor.js'), 'application/javascript');
            res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
            res.setHeader('Cache-Control', 'public, max-age=86400');
            res.send(entry.body);
        } catch {
            res.status(503).send('/* phosphor icons unavailable */');
        }
    });

    return router;
}
