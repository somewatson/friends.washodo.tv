import { Router } from 'express';
import cronParser from 'cron-parser';
import { Logger } from '../services/logger.service';
import { YouTubeClient } from '../clients/youtube.client';
import { looksLikePlaceholder } from '../utils/placeholders';
import { prepYoutube, prepTargets } from '../services/warden-data';

/**
 * Resolve a YouTube link/@handle to a channel. Accepts:
 *   - a bare channel id (UC...)
 *   - https://youtube.com/channel/UC...
 *   - https://youtube.com/@handle  (or the bare @handle)
 * Scrapes the channel page for the canonical id + title (no API key needed).
 * Returns null when the input is not something we can interpret.
 */

/**
 * Extract the canonical channel id + title from a channel page's HTML.
 * YouTube pages embed SEVERAL different "channelId" strings (linked/related
 * channels, embedded modules), so the FIRST one is not the channel's own.
 * We therefore prefer, in order: the canonical `og:url` channel id, then the
 * `"externalId"` field, and only fall back to the first `"channelId"` if
 * neither is present.
 */
export function parseChannelPage(html: string, fallbackCid: string | null): { channel_id: string | null, channel_name: string | null } {
    const ogChannel = html.match(/<meta property="og:url" content="https:\/\/(?:www\.)?youtube\.com\/channel\/(UC[-_A-Za-z0-9]+)"/);
    const external = html.match(/"externalId"\s*:\s*"([^"]+)"/);
    const anyChannelId = html.match(/"channelId"\s*:\s*"([^"]+)"/);
    const metaTitle = html.match(/<meta property="og:title" content="([^"]+)"/);

    const found = ogChannel?.[1] || external?.[1] || anyChannelId?.[1];
    const channel_id = found ?? fallbackCid;
    return { channel_id, channel_name: metaTitle?.[1] || null };
}

export async function resolveYoutubeChannel(raw: string): Promise<{ channel_id: string, channel_name: string | null, url: string } | null> {
    const input = String(raw || '').trim();
    if (!input) return null;

    // Already a channel id.
    if (/^UC[-_A-Za-z0-9]{20,}$/.test(input)) {
        return { channel_id: input, channel_name: null, url: `https://www.youtube.com/channel/${input}` };
    }

    const mCid = input.match(/youtube\.com\/channel\/(UC[-_A-Za-z0-9]+)/);
    const mHandle = input.match(/(?:youtube\.com\/|^)@([A-Za-z0-9._-]{3,})/);
    const cid = mCid ? mCid[1] : null;
    const handle = mHandle ? mHandle[1] : null;
    if (!cid && !handle) return null;

    const pageUrl = cid ? `https://www.youtube.com/channel/${cid}` : `https://www.youtube.com/@${handle}`;
    const res = await fetch(pageUrl, { headers: { 'Accept-Language': 'en' }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`YouTube returned HTTP ${res.status}`);
    const html = await res.text();

    const { channel_id: found, channel_name: title } = parseChannelPage(html, cid ?? null);
    if (!found) return null;
    return { channel_id: found, channel_name: title, url: pageUrl };
}

/**
 * Live status of the YouTube API key: configured + a cheap API probe so the UI
 * can show whether it actually works. Cached 60s. Never throws.
 */
let ytApiCheckCache: { at: number, result: any } | null = null;
export async function youtubeApiStatus(): Promise<{ configured: boolean, active: boolean, message: string }> {
    const key = process.env.YOUTUBE_API_KEY || '';
    if (looksLikePlaceholder(key)) {
        // Placeholder/empty keys never touch the API (and never get probed).
        return { configured: false, active: false, message: 'YOUTUBE_API_KEY is missing or still a placeholder (your_…_here) — live notifications and subscriber stats are disabled, and no API calls are made. Set a real key in .env and restart.' };
    }
    if (ytApiCheckCache && Date.now() - ytApiCheckCache.at < 60_000) return ytApiCheckCache.result;

    const probe = async () => {
        const res = await fetch(
            'https://www.googleapis.com/youtube/v3/channels?part=id&id=UCI84Rjz6e1SPH_oTp5Q8hHg&key=' + encodeURIComponent(key),
            { signal: AbortSignal.timeout(10000) }
        );
        if (res.status === 200) {
            return { configured: true, active: true, message: 'YouTube API key is active – notifications and subscriber stats enabled.' };
        }
        const reason = (await res.text().catch(() => '')).match(/"reason"\s*:\s*"([^"]+)"/)?.[1] || `HTTP ${res.status}`;
        return { configured: true, active: false, message: `YouTube API key rejected (${reason}) – live notifications and subscriber stats are disabled.` };
    };

    try {
        const result = await probe();
        ytApiCheckCache = { at: Date.now(), result };
        return result;
    } catch (error: any) {
        const result = { configured: true, active: false, message: `Could not reach the YouTube API: ${error.message}` };
        ytApiCheckCache = { at: Date.now(), result };
        return result;
    }
}

const getEnv = () => process.env.APP_ENV || 'development';

const requireAuth = (fn: (req: any, res: any) => Promise<void> | void) =>
    (req: any, res: any) => {
        if (!req.cookies['warden_auth']) return res.redirect('/warden-gate');
        return fn(req, res);
    };

/**
 * Best-effort: seed reach_metrics with the channel's CURRENT subscriber / view
 * / video counts so a freshly added channel shows real numbers immediately
 * instead of "—" until the next hourly metrics cycle. Never throws; the
 * collector backfills.
 */
async function seedChannelMetrics(ytClient: any, stateRepo: any, channelId: string) {
    try {
        const metrics = await ytClient.fetchChannelMetrics([channelId]);
        const m = metrics.get(channelId);
        if (m) {
            await stateRepo.saveReachMetric(`youtube:${channelId}`, 'youtube', 'subscribers', m.subscriberCount);
            await stateRepo.saveReachMetric(`youtube:${channelId}:views`, 'youtube', 'views', m.viewCount);
            await stateRepo.saveReachMetric(`youtube:${channelId}:videos`, 'youtube', 'videos', m.videoCount);
        }
    } catch { /* non-fatal */ }
}

export interface YoutubeRouterDeps {
    stateRepo: any;
    ytRepo: any;
    ytClient?: any;
    mainApp: any;
}

/**
 * YouTube management surface for the Warden: a dedicated /warden/youtube page
 * plus the channel + daily-digest APIs. Mounted inside the warden router so the
 * /api/admin cookie gate and the warden page auth both apply.
 */
export function createYoutubeRouter(deps: YoutubeRouterDeps): Router {
    const router = Router();
    const { stateRepo, ytRepo, mainApp } = deps;
    const ytClient = deps.ytClient || mainApp?.ytNotificationService?.ytClient || new YouTubeClient();

    // ----- page ----------------------------------------------------------------

    router.get('/warden/youtube', requireAuth(async (req, res) => {
        try {
            const data = await prepYoutube(deps);
            res.render('admin/youtube', {
                env: getEnv(),
                active: 'youtube',
                pageTitle: 'YouTube Channels | Washodo Ward',
                ...data,
                ytApiStatus: await youtubeApiStatus(),
            });
        } catch (error: any) {
            Logger.error('Admin API', `Failed to load YouTube page: ${error.message}`, error);
            res.status(500).send('Failed to load the YouTube page.');
        }
    }));

    // ----- global list + create ------------------------------------------------

    router.get('/api/admin/youtube', async (req, res) => {
        try {
            res.json(await prepYoutube(deps));
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to fetch YouTube data', details: error.message });
        }
    });

    router.post('/api/admin/youtube', async (req, res) => {
        try {
            const { streamer_id, channel_id, channel_name, url, notification_type } = req.body || {};
            const owner = String(streamer_id || '').toLowerCase();
            if (!owner || !channel_id || !channel_name) {
                return res.status(400).json({ error: 'streamer_id, channel_id, and channel_name are required' });
            }
            const owners = await stateRepo.getStreamers();
            const known = (owners || []).some((o: any) => String(o.username).toLowerCase() === owner);
            if (!known) return res.status(400).json({ error: `Unknown streamer: ${owner}` });
            await ytRepo.saveChannel({
                streamer_id: owner,
                channel_id,
                channel_name,
                url: url || '',
                notification_type: notification_type === 'all' ? 'all' : 'live',
            });
            // Show a real subscriber count right away (non-fatal on failure).
            await seedChannelMetrics(ytClient, stateRepo, channel_id);
            res.json({ success: true });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to save YouTube channel', details: error.message });
        }
    });

    router.post('/api/admin/youtube/resolve', async (req, res) => {
        try {
            const result = await resolveYoutubeChannel((req.body as any)?.url);
            if (!result) {
                return res.status(400).json({ error: 'Could not parse that as a YouTube link or @handle' });
            }
            if (!result.channel_id) {
                return res.status(502).json({ error: 'Channel not found - check the link' });
            }
            res.json(result);
        } catch (error: any) {
            Logger.warn('Admin API', `YouTube resolve failed: ${error.message || error}`);
            res.status(502).json({ error: `Channel lookup failed: ${error.message || error}` });
        }
    });

    router.post('/api/admin/youtube/check', async (req, res) => {
        try {
            const service = mainApp?.ytNotificationService;
            if (!service) return res.status(501).json({ error: 'YouTube notification service is not available on this instance.' });
            // Fire-and-forget: the scan is sequential over channels and can
            // exceed the client's request timeout; it logs as it goes.
            service.checkAllChannels().catch((e: any) => Logger.error('Admin API', `YouTube check failed: ${e.message}`, e));
            res.json({ success: true, message: 'YouTube channel check started' });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to start YouTube check', details: error.message });
        }
    });

    // ----- daily digest --------------------------------------------------------

    router.get('/api/admin/youtube/digest/settings', async (req, res) => {
        try {
            const settings = await ytRepo.getDigestSettings();
            const pendingCounts = await ytRepo.getPendingCountsByStreamer();
            const pendingTotal = Object.values(pendingCounts).reduce((s: number, n: any) => s + Number(n), 0);
            res.json({
                settings: settings ? { ...settings, is_enabled: Boolean(settings.is_enabled) } : null,
                pendingCounts,
                pendingTotal,
            });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to fetch digest settings', details: error.message });
        }
    });

    router.post('/api/admin/youtube/digest/settings', async (req, res) => {
        try {
            const { cron_schedule, is_enabled } = req.body || {};
            const schedule = String(cron_schedule || '').trim();
            if (!schedule) return res.status(400).json({ error: 'cron_schedule is required' });
            try {
                cronParser.parse(schedule);
            } catch (e: any) {
                return res.status(400).json({ error: `Invalid cron schedule: ${e.message}` });
            }
            await ytRepo.saveDigestSettings({ cron_schedule: schedule, is_enabled: Boolean(is_enabled) });
            if (mainApp && typeof (mainApp as any).scheduleYoutubeDigest === 'function') {
                await (mainApp as any).scheduleYoutubeDigest();
            }
            res.json({ success: true });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to save digest settings', details: error.message });
        }
    });

    router.post('/api/admin/youtube/digest/send', async (req, res) => {
        try {
            const service = mainApp?.ytNotificationService;
            if (!service) return res.status(501).json({ error: 'YouTube notification service is not available on this instance.' });
            const result = await service.sendDigest();
            res.json({ success: true, ...result });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to send digest', details: error.message });
        }
    });

    // Show exactly what the NEXT digest will send — same payload buildDigestPayload()
    // feeds sendDigest with, wrapped as the plain-text message each target would get.
    // Never sends, never advances last_digest_video_id.
    router.get('/api/admin/youtube/digest/preview', async (req, res) => {
        try {
            const service = mainApp?.ytNotificationService;
            if (!service) return res.status(501).json({ error: 'YouTube notification service is not available on this instance.' });
            const items = await service.buildDigestPayload();
            const message = items.length
                ? `${process.env.APP_ENV && process.env.APP_ENV !== 'production' ? `[${String(process.env.APP_ENV).toUpperCase()}] ` : ''}📅 **YouTube Digest**\n` +
                  items.map((i: any) => `- **${i.title || 'Untitled video'}** — ${i.url} (${i.channel_name || i.channel_id})`).join('\n')
                : '';
            res.json({ items, total: items.length, message });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to preview digest', details: error.message });
        }
    });

    // On-demand YouTube-only metrics refresh (fast: no Twitch pacing). Re-reads
    // subscriber counts for ALL channels and rewrites reach_metrics.
    router.post('/api/admin/youtube/refresh-metrics', async (req, res) => {
        try {
            const collector = mainApp?.metricsCollector;
            if (!collector?.refreshYouTubeSubscribers) {
                return res.status(501).json({ error: 'Metrics collector is not available on this instance.' });
            }
            await collector.refreshYouTubeSubscribers();
            res.json({ success: true, message: 'Subscriber counts refreshed' });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to refresh subscriber counts', details: error.message });
        }
    });

    // Verify every channel's stored channel_id against the canonical id its
    // URL/@handle actually resolves to. Flags channels that point at the wrong
    // channel (e.g. one whose look-up grabbed an unrelated embedded channelId).
    router.post('/api/admin/youtube/verify', async (req, res) => {
        try {
            const channels = await ytRepo.getAllChannels();
            const results = [];
            for (const c of (channels || [])) {
                const entry: any = {
                    id: c.id, streamer_id: c.streamer_id, url: c.url,
                    channel_id: c.channel_id, channel_name: c.channel_name,
                    status: 'ok', resolvedId: null, resolvedName: null, error: null,
                };
                try {
                    const resolved = await resolveYoutubeChannel(c.url || `https://www.youtube.com/channel/${c.channel_id}`);
                    entry.resolvedId = resolved?.channel_id || null;
                    entry.resolvedName = resolved?.channel_name || null;
                    if (!resolved?.channel_id) entry.status = 'error';
                    else if (resolved.channel_id !== c.channel_id) entry.status = 'mismatch';
                } catch (error: any) {
                    entry.status = 'error';
                    entry.error = error.message;
                }
                results.push(entry);
            }
            res.json({ ok: true, total: results.length, results });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to verify channels', details: error.message });
        }
    });

    // Point a channel row at the correct canonical channel id (name/url updated
    // along with it) and re-seed its subscriber metric. Never touches toggles.
    router.post('/api/admin/youtube/repoint', async (req, res) => {
        try {
            const { id, channel_id, channel_name, url } = req.body || {};
            const cid = parseInt(String(id), 10);
            const nextId = String(channel_id || '');
            if (!cid || !/^UC[-_A-Za-z0-9]{20,}$/.test(nextId)) {
                return res.status(400).json({ error: 'A valid row id and UC channel_id are required' });
            }
            await ytRepo.updateChannelIdentity(cid, {
                channel_id: nextId,
                channel_name: channel_name ? String(channel_name) : null,
                url: url ? String(url) : null,
            });
            await seedChannelMetrics(ytClient, stateRepo, nextId);
            res.json({ success: true, message: 'Channel repointed to the resolved channel' });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to repoint channel', details: error.message });
        }
    });

    // ----- per-streamer channels (CRUD, toggles, order, fetch) ------------------

    router.get('/api/admin/streamers/:username/youtube', async (req, res) => {
        try {
            const channels = await ytRepo.getChannelsByStreamer(req.params.username.toLowerCase());
            res.json(channels);
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to fetch YouTube channels', details: error.message });
        }
    });

    router.post('/api/admin/streamers/:username/youtube', async (req, res) => {
        try {
            await ytRepo.saveChannel({ ...req.body, streamer_id: req.params.username.toLowerCase() });
            // Show a real subscriber count right away (non-fatal on failure).
            if ((req.body as any)?.channel_id) {
                await seedChannelMetrics(ytClient, stateRepo, String((req.body as any).channel_id));
            }
            res.json({ success: true });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to save YouTube channel', details: error.message });
        }
    });

    router.delete('/api/admin/streamers/:username/youtube/:id', async (req, res) => {
        try {
            await ytRepo.removeChannel(parseInt(String(req.params.id), 10));
            res.json({ success: true });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to remove YouTube channel', details: error.message });
        }
    });

    router.post('/api/admin/streamers/:username/youtube/:id/visibility', async (req, res) => {
        try {
            const { visible } = req.body;
            await ytRepo.setChannelVisibility(parseInt(String(req.params.id), 10), Boolean(visible));
            res.json({ success: true });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to update YouTube visibility', details: error.message });
        }
    });

    router.post('/api/admin/streamers/:username/youtube/:id/notify', async (req, res) => {
        try {
            const { enabled } = req.body;
            await ytRepo.setChannelNotificationEnabled(parseInt(String(req.params.id), 10), Boolean(enabled));
            res.json({ success: true });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to update YouTube notification', details: error.message });
        }
    });

    router.post('/api/admin/streamers/:username/youtube/:id/notification-type', async (req, res) => {
        try {
            const { notification_type } = req.body;
            if (notification_type !== 'live' && notification_type !== 'all') {
                return res.status(400).json({ error: 'notification_type must be "live" or "all"' });
            }
            await ytRepo.updateChannelNotificationType(parseInt(String(req.params.id), 10), notification_type);
            res.json({ success: true });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to update notification type', details: error.message });
        }
    });

    router.post('/api/admin/streamers/:username/youtube/:id/check', async (req, res) => {
        try {
            const service = mainApp?.ytNotificationService;
            if (!service) return res.status(501).json({ error: 'YouTube notification service is not available on this instance.' });
            const id = parseInt(String(req.params.id), 10);
            const channel = (await ytRepo.getChannelsByStreamer(req.params.username.toLowerCase())).find((c: any) => c.id === id);
            if (!channel) return res.status(404).json({ error: 'Channel not found' });
            const result = await service.checkChannel(channel);
            res.json({ success: true, result });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to check channel', details: error.message });
        }
    });

    // Immediate YouTube live-alert preview for a channel (separate from the daily
    // digest). Shows the exact message + which servers would receive it. Never sends.
    router.get('/api/admin/streamers/:username/youtube/:id/live-preview', async (req, res) => {
        try {
            const id = parseInt(String(req.params.id), 10);
            const channel = (await ytRepo.getChannelsByStreamer(req.params.username.toLowerCase())).find((c: any) => c.id === id);
            if (!channel) return res.status(404).json({ error: 'Channel not found' });

            let newest: any = null;
            try {
                const details = await ytClient.fetchChannelDetails(channel.channel_id);
                const res2 = await ytClient.getLatestVideoAndShorts(details.uploadsPlaylistId, channel.url);
                newest = res2.newest || null;
            } catch { newest = null; }

            const prefix = (process.env.APP_ENV && process.env.APP_ENV !== 'production') ? `[${String(process.env.APP_ENV).toUpperCase()}] ` : '';
            const bodyTitle = newest?.title || (newest?.isLive ? 'Live now' : 'Latest upload');
            const targets = await prepTargets(deps, 'youtube');
            res.json({
                ok: true,
                channel: { id: channel.id, channel_id: channel.channel_id, channel_name: channel.channel_name },
                isLive: Boolean(newest?.isLive),
                message: {
                    title: `${prefix}${channel.channel_name} is now LIVE!`,
                    lines: [
                        `**Title:** ${bodyTitle}`,
                        `**Link:** ${newest?.url || channel.url || `https://www.youtube.com/channel/${channel.channel_id}`}`,
                    ],
                    thumbnail: newest?.thumbnail || null,
                    footer: `Immediate live-alert target ${targets.receiving.total} server(s); everything else lands in the daily digest.`,
                },
                targets,
            });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to preview YouTube live alert', details: error.message });
        }
    });

    router.post('/api/admin/streamers/:username/youtube/reorder', async (req, res) => {
        try {
            const { order } = req.body;
            if (!Array.isArray(order)) return res.status(400).json({ error: 'Invalid order format' });
            for (let index = 0; index < order.length; index++) {
                const entry = order[index];
                const id = typeof entry === 'object' ? entry.id : entry;
                await ytRepo.updateChannelOrder(parseInt(String(id), 10), index);
            }
            res.json({ success: true });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to reorder YouTube channels', details: error.message });
        }
    });

    router.post('/api/admin/streamers/:username/youtube/:id/move', async (req, res) => {
        try {
            const id = parseInt(String(req.params.id), 10);
            const { direction } = req.body;
            const list = await ytRepo.getChannelsByStreamer(req.params.username.toLowerCase());
            const idx = (list || []).findIndex((c: any) => c.id === id);
            const to = direction === 'up' ? idx - 1 : idx + 1;
            if (idx < 0 || to < 0 || to >= (list || []).length) return res.json({ success: true });
            await ytRepo.updateChannelOrder(id, list[to].order_index);
            await ytRepo.updateChannelOrder(list[to].id, list[idx].order_index);
            res.json({ success: true });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to move channel', details: error.message });
        }
    });

    router.post('/api/admin/streamers/:username/youtube/fetch', async (req, res) => {
        try {
            const { channelId } = req.body;
            if (!channelId) return res.status(400).json({ error: 'channelId is required' });
            const details = await ytClient.fetchChannelDetails(channelId);
            res.json(details);
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to fetch YouTube channel details', details: error.message });
        }
    });

    return router;
}
