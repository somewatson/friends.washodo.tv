import { Router, Request, Response } from 'express';
import { Logger } from '../services/logger.service';
import { buildLlmsTxt, buildRobotsTxt, buildSitemapXml } from '../utils/siteDiscovery';

/**
 * Machine surfaces for search engines / LLM crawlers — extracted out of the
 * main server module so it stays under the 1,000-line cap.
 */
const base = () => process.env.BASE_URL || 'https://friends.washodo.tv';

export function createMachineRouter(deps: { stateRepo: { getStreamers(): Promise<any[]> } }): Router {
    const { stateRepo } = deps;
    const router = Router();

    // sitemap.xml: public HTML pages + every active visible streamer page.
    router.get('/sitemap.xml', async (_req: Request, res: Response) => {
        try {
            const urls = ['/', '/feed', '/chat', '/clips', '/digest', '/pricing', '/about', '/privacy', '/terms']
                .map((p) => `${base()}${p}`);
            try {
                const entities = await stateRepo.getStreamers();
                for (const e of entities || []) {
                    if (Number(e.is_active ?? 1) !== 0 && Number(e.show_on_page ?? 1) !== 0 && String(e.platform || 'twitch') !== 'youtube') {
                        urls.push(`${base()}/streamer/${encodeURIComponent(String(e.username).toLowerCase())}`);
                    }
                }
            } catch { /* streamer list is best-effort */ }
            res.type('application/xml').send(buildSitemapXml(urls));
        } catch (err: any) {
            Logger.error('Sitemap', `Sitemap generation failed | Context: ${err?.message}`, err);
            res.type('application/xml').send(buildSitemapXml([`${base()}/`]));
        }
    });

    // robots.txt: everyone is welcome (public content); point at the sitemap.
    router.get('/robots.txt', (_req: Request, res: Response) => {
        res.type('text/plain').send(buildRobotsTxt(base()));
    });

    // llms.txt: llmstxt.org-style manifest for AI crawlers.
    router.get('/llms.txt', (_req: Request, res: Response) => {
        res.type('text/markdown; charset=utf-8').send(buildLlmsTxt({
            baseUrl: base(),
            summary: 'Washodo Friends — real-time status for the Washodo streamer community: who\'s live on Twitch, YouTube uploads, milestones, activity feed, and community posts.',
            pages: [
                { path: '/', title: 'Status', description: 'Live/offline status for every tracked streamer, with a changefeed of activity.' },
                { path: '/feed', title: 'Activity feed', description: 'A rolling feed of live events, uploads, milestones, and community posts (also as RSS: /feed.xml).' },
                { path: '/chat', title: 'Community chat', description: 'Combined public chat across the network\'s channels (history tab included).' },
                { path: '/digest', title: 'Digest', description: 'The daily YouTube digest — videos with stats, one day per card.' },
                { path: '/streamer/{username}', title: 'Streamer pages', description: 'Per-streamer detail: live status, YouTube channels, and links (Twitch handle + YouTube subscriptions).' },
                { path: '/pricing', title: 'Pricing', description: 'Free/supporter/VIP tiers and what each unlocks.' },
                { path: '/about', title: 'About', description: 'What Washodo Friends is.' },
                { path: '/privacy', title: 'Privacy', description: 'What data the site and its bots store.' },
                { path: '/terms', title: 'Terms', description: 'Terms of service.' },
            ],
            apis: [
                { path: 'streamers', title: 'Tracked streamers', description: 'List of tracked network members.' },
                { path: 'status/all', title: 'Live status', description: 'Live/offline + viewer counts for every tracked streamer.' },
                { path: 'status/:username', title: 'Streamer status', description: 'Live status for a single streamer.' },
                { path: 'streamer/:username/profile', title: 'Streamer profile', description: 'A streamer\'s visible YouTube channels and links.' },
                { path: 'feed', title: 'Activity feed JSON', description: 'The same events as /feed and /feed.xml, as JSON with ?type= / ?actor= filters.' },
            ],
        }));
    });

    return router;
}
