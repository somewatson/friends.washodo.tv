import { Router } from 'express';
import cronParser from 'cron-parser';
import fs from 'fs';
import path from 'path';
import { Logger } from '../services/logger.service';
import { prepStreamers, prepDiscord, prepStreamer, analyticsReport, buildTrendSvg } from '../services/warden-data';
import { YouTubeClient } from '../clients/youtube.client';
import { fetchLinkMetadata } from '../services/link-metadata.service';
import { UMAMI_WEBSITE_ID, UMAMI_SCRIPT_URL } from '../services/umami.service';

/**
 * Resolve a YouTube link/@handle to a channel. Accepts:
 *   - a bare channel id (UC...)
 *   - https://youtube.com/channel/UC...
 *   - https://youtube.com/@handle  (or the bare @handle)
 * Scrapes the channel page for the canonical id + title (no API key needed).
 * Returns null when the input is not something we can interpret.
 */
async function resolveYoutubeChannel(raw: string): Promise<{ channel_id: string, channel_name: string | null, url: string } | null> {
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

    const found = (html.match(/"channelId"\s*:\s*"([^"]+)"/) ?? html.match(/"externalId"\s*:\s*"([^"]+)"/))?.[1] ?? cid;
    const title = (html.match(/<meta property="og:title" content="([^"]+)"/) || [])[1] || null;
    if (!found) return null;
    return { channel_id: found, channel_name: title, url: pageUrl };
}

/**
 * Live status of the YouTube API key: configured + a cheap API probe so the UI
 * can show whether it actually works. Cached 60s. Never throws.
 */
let ytApiCheckCache: { at: number, result: any } | null = null;
async function youtubeApiStatus(): Promise<{ configured: boolean, active: boolean, message: string }> {
    const key = process.env.YOUTUBE_API_KEY;
    if (!key) {
        return { configured: false, active: false, message: 'YOUTUBE_API_KEY is not set — live notifications and subscriber stats are disabled.' };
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

/**
 * Database health for the System page: resolved file path, existence,
 * host writability, journal mode, sizes. Never throws. A non-writable DB is
 * the classic 'data disappears on redeploy' failure, so the UI flags it loudly.
 */
async function dbHealth(stateRepo: any): Promise<{ path: string, exists: boolean, writable: boolean, sizeMb: number | null, modified: string | null, walMb: number | null, journalMode: string | null }> {
    const dbPath = process.env.DATABASE_PATH || './data/streamers.db';
    const abs = path.resolve(dbPath);
    let exists: boolean;
    let writable: boolean;
    let sizeMb: number | null = null;
    let modified: string | null = null;
    let walMb: number | null = null;
    let journalMode: string | null;
    try { exists = fs.existsSync(abs); } catch { exists = false; }
    if (exists) {
        try {
            const st = fs.statSync(abs);
            sizeMb = +(st.size / 1048576).toFixed(2);
            modified = st.mtime.toISOString();
            const wal = abs + '-wal';
            if (fs.existsSync(wal)) walMb = +(fs.statSync(wal).size / 1048576).toFixed(2);
        } catch { /* stat failed */ }
    }
    try { fs.accessSync(exists ? abs : path.dirname(abs), fs.constants.W_OK); writable = true; } catch { writable = false; }
    try { journalMode = (await stateRepo.getJournalMode?.()) || null; } catch { journalMode = null; }
    return { path: abs, exists, writable, sizeMb, modified, walMb, journalMode };
}

/**
 * Warden admin surface (server-rendered pages + admin JSON APIs), kept as one
 * self-contained router so server.ts stays small. Everything under /api/admin
 * (except /login and /logout) requires the warden_auth cookie.
 */
export function createWardenRouter(deps: { stateRepo: any, twitch: any, mainApp: any }): Router {
    const { stateRepo, twitch, mainApp } = deps;
    const router = Router();

    // ----- helpers -----------------------------------------------------------

    const getEnv = () => process.env.APP_ENV || 'development';
    const ytRepo = mainApp?.ytRepo;
    const ytClient = mainApp?.ytNotificationService?.ytClient || new YouTubeClient();
    const wd = () => ({ stateRepo, twitch, mainApp, ytRepo });

    const requireAuth = (fn: (req: any, res: any) => Promise<void> | void) =>
        (req: any, res: any) => {
            if (!req.cookies['warden_auth']) return res.redirect('/warden-gate');
            return fn(req, res);
        };

    // Guard every admin API route with the warden login cookie.
    router.use('/api/admin', (req, res, next) => {
        if (req.path === '/login' || req.path === '/logout') return next();
        if (req.cookies['warden_auth']) return next();
        Logger.warn('Warden Auth', `Rejected ${req.method} ${req.path} (missing warden_auth cookie).`);
        return res.status(401).json({ error: 'Unauthorized: Please login via /admin-login' });
    });

    // ----- auth pages --------------------------------------------------------

    router.get('/warden-gate', (req, res) => res.render('warden-gate', { env: getEnv() }));

    router.post('/api/admin/login', (req, res) => {
        const { username, password } = req.body;
        if (username === process.env.ADMIN_USERNAME && password === process.env.ADMIN_PASSWORD) {
            res.cookie('warden_auth', 'true', { httpOnly: true, secure: process.env.NODE_ENV === 'production' });
            res.redirect('/warden/streamers');
        } else {
            res.render('message', {
                title: 'Login Failed',
                description: 'Sign in to the admin panel.',
                body: 'Invalid credentials. <a href="/warden-gate">Try again</a>',
                env: getEnv(),
                umamiWebsiteId: UMAMI_WEBSITE_ID,
                umamiScriptUrl: UMAMI_SCRIPT_URL,
                bodyAttrs: '',
            });
        }
    });

    router.get('/api/admin/logout', (req, res) => {
        res.clearCookie('warden_auth');
        res.redirect('/warden-gate');
    });

    // ----- server-rendered pages ---------------------------------------------

    router.get('/warden-access', requireAuth((req, res) => res.redirect('/warden/streamers')));

    router.get('/warden/streamers', requireAuth(async (req, res) => {
        const streamers = await prepStreamers(wd());
        res.render('admin/streamers', { env: getEnv(), active: 'streamers', pageTitle: 'Manage Streamers | Washodo Ward', streamers });
    }));

    router.get('/warden/streamers/:username', requireAuth(async (req, res) => {
        const username = String(req.params.username || '').toLowerCase();
        const data = await prepStreamer(wd(), username);

        // Ordered neighbors for prev/next navigation through the streamer list.
        const streamers = await stateRepo.getStreamers();
        const list = (streamers || []).map((s: any) => String(s.username || ''));
        const idx = list.findIndex((u: string) => u.toLowerCase() === username);
        const prev = idx > 0 ? list[idx - 1] : null;
        const next = (idx >= 0 && idx < list.length - 1) ? list[idx + 1] : null;

        res.render('admin/streamer-detail', {
            env: getEnv(), active: 'streamers',
            pageTitle: `${data.username} | Streamer Profile`,
            username: data.username, profile: data.profile,
            youtube: data.youtube, links: data.links,
            prev, next, position: idx >= 0 ? idx + 1 : 0, total: list.length,
            ytApiStatus: await youtubeApiStatus(),
        });
    }));

    router.get('/warden/discord', requireAuth(async (req, res) => {
        const { status, integrations } = await prepDiscord(wd());
        res.render('admin/discord', { env: getEnv(), active: 'discord', pageTitle: 'Discord Integrations | Washodo Ward', status, integrations });
    }));

    router.get('/warden/discord-logs', requireAuth(async (req, res) => {
        const logs = await stateRepo.getDiscordLogs();
        res.render('admin/discord-logs', { env: getEnv(), active: 'discord-logs', pageTitle: 'Discord Logs | Washodo Ward', logs });
    }));

    router.get('/warden/mattermost-logs', requireAuth(async (req, res) => {
        const logs = await stateRepo.getMattermostLogs();
        res.render('admin/mattermost-logs', { env: getEnv(), active: 'mattermost-logs', pageTitle: 'Mattermost Logs | Washodo Ward', logs });
    }));

    router.get('/warden/mattermost', requireAuth(async (req, res) => {
        const configs = await stateRepo.getMattermostConfigs();
        res.render('admin/mattermost', { env: getEnv(), active: 'mattermost', pageTitle: 'Mattermost Configs | Washodo Ward', configs });
    }));

    router.get('/warden/broadcasts', requireAuth(async (req, res) => {
        const announcements = await stateRepo.getAnnouncements();
        const hydrated = (announcements || []).map((a: any) => {
            let nextRun: string | null = null;
            if (a.cron_schedule) {
                try { nextRun = cronParser.parse(a.cron_schedule).next().toString(); } catch { nextRun = null; }
            }
            return {
                id: a.id,
                text: a.text,
                is_active: Boolean(a.is_active),
                discord_enabled: Boolean(a.discord_enabled),
                mattermost_enabled: Boolean(a.mattermost_enabled),
                twitch_enabled: Boolean(a.twitch_enabled),
                cron_schedule: a.cron_schedule || null,
                order_index: a.order_index || 0,
                next_run: nextRun,
            };
        });
        res.render('admin/broadcasts', { env: getEnv(), active: 'broadcasts', pageTitle: 'Community Broadcasts | Washodo Ward', announcements: hydrated });
    }));

    router.get('/warden/broadcasts/new', requireAuth(async (req, res) => {
        res.render('admin/announcement-form', { env: getEnv(), active: 'broadcasts', pageTitle: 'New Announcement | Washodo Ward', ann: null });
    }));

    router.get('/warden/broadcasts/:id/edit', requireAuth(async (req, res) => {
        const id = parseInt(String(req.params.id || ''), 10);
        const ann = (await stateRepo.getAnnouncements()).find((a: any) => a.id === id) || null;
        res.render('admin/announcement-form', { env: getEnv(), active: 'broadcasts', pageTitle: 'Edit Announcement | Washodo Ward', ann });
    }));

    router.get('/warden/analytics', requireAuth(async (req, res) => {
        const report = await analyticsReport(wd());
        const trendSvg = buildTrendSvg(report.snapshots);
        res.render('admin/analytics', {
            env: getEnv(), active: 'analytics', pageTitle: 'Network Analytics | Washodo Ward',
            summary: report.summary, followers: report.followers, discord: report.discord,
            youtube: report.youtube, snapshots: report.snapshots, trendSvg,
        });
    }));

    router.get('/warden/system', requireAuth(async (req, res) => {
        const runtime = {
            'App Environment': process.env.APP_ENV || 'development',
            'Database': process.env.DATABASE_PATH || './data/streamers.db',
            'Poll Interval': process.env.CHECK_INTERVAL || '*/5 * * * *',
            'Metrics Interval': process.env.METRICS_COLLECT_INTERVAL || '0 * * * *',
            'Base URL': process.env.BASE_URL || '—',
        };
        res.render('admin/system', { env: getEnv(), active: 'system', pageTitle: 'System Tools | Washodo Ward', runtime, db: await dbHealth(stateRepo) });
    }));

    router.get('/warden/logs', requireAuth((req, res) => {
        const type = typeof req.query.type === 'string' ? req.query.type : undefined;
        const logs = Logger.getLogs(type);
        res.render('admin/logs', { env: getEnv(), active: 'logs', pageTitle: 'Application Logs | Washodo Ward', logs, type: type || '' });
    }));

    router.get(/^\/warden\/.*/, requireAuth((req, res) => res.redirect('/warden/streamers')));

    // ----- streamers API ------------------------------------------------------

    router.get('/api/admin/streamers', async (req, res) => {
        try { res.json(await prepStreamers(wd())); }
        catch (error: any) { res.status(500).json({ error: 'Failed to fetch streamers', details: error.message }); }
    });

    router.post('/api/admin/streamers', async (req, res) => {
        const { username, category } = req.body;
        await stateRepo.addTrackedEntity(username, category);
        res.json({ success: true });
    });

    router.delete('/api/admin/streamers/:username', async (req, res) => {
        await stateRepo.removeTrackedEntity(req.params.username);
        res.json({ success: true });
    });

    router.post('/api/admin/streamers/toggle-notify', async (req, res) => {
        const { username, enabled } = req.body;
        await stateRepo.toggleStreamerNotification(username, enabled);
        res.json({ success: true });
    });

    router.post('/api/admin/streamers/toggle-show', async (req, res) => {
        const { username, visible } = req.body;
        await stateRepo.toggleStreamerVisibility(username, visible);
        res.json({ success: true });
    });

    router.post('/api/admin/streamers/reorder', async (req, res) => {
        try {
            const { order } = req.body;
            if (!Array.isArray(order)) return res.status(400).json({ error: 'Invalid order format' });
            await stateRepo.updateStreamerOrder(order);
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to update order', details: error.message }); }
    });

    router.post('/api/admin/streamers/move', async (req, res) => {
        try {
            const { username, direction } = req.body;
            if (!username || !['up', 'down'].includes(direction)) {
                return res.status(400).json({ error: 'username and direction (up|down) required' });
            }
            const streamers = await stateRepo.getStreamers();
            const idx = (streamers || []).findIndex((s: any) => String(s.username).toLowerCase() === String(username).toLowerCase());
            const to = direction === 'up' ? idx - 1 : idx + 1;
            if (idx < 0 || to < 0 || to >= (streamers || []).length) return res.json({ success: true });
            const a = streamers[idx], b = streamers[to];
            await stateRepo.updateStreamerOrder([
                { username: a.username, orderIndex: b.order_index },
                { username: b.username, orderIndex: a.order_index },
            ]);
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to move streamer', details: error.message }); }
    });

    router.post('/api/admin/streamers/force-notify', async (req, res) => {
        try {
            const { username } = req.body;
            if (!username) return res.status(400).json({ error: 'Username is required' });
            const liveStreams = await twitch.getLiveStreamers([username]);
            const streamData = liveStreams.find((s: any) => s.user_login.toLowerCase() === username.toLowerCase());
            if (!streamData) return res.status(400).json({ error: `Streamer ${username} is not currently live. Cannot force notification.` });
            await stateRepo.clearNotificationsForStreamer(username);
            if (mainApp) {
                await Promise.allSettled([
                    mainApp.mattermostNotifier?.notify(streamData, false),
                    mainApp.discordNotifier?.notify(streamData, false),
                ]);
            }
            res.json({ success: true, message: `Force notifications sent for ${username}` });
        } catch (error: any) { res.status(500).json({ error: 'Failed to force notification', details: error.message }); }
    });

    // ----- watchlist (YouTube channels + links) API ---------------------------

    router.get('/api/admin/streamers/:username/youtube', async (req, res) => {
        try {
            const channels = await ytRepo.getChannelsByStreamer(req.params.username.toLowerCase());
            res.json(channels);
        } catch (error: any) { res.status(500).json({ error: 'Failed to fetch YouTube channels', details: error.message }); }
    });

    router.post('/api/admin/streamers/:username/youtube', async (req, res) => {
        try {
            await ytRepo.saveChannel({ ...req.body, streamer_id: req.params.username.toLowerCase() });
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to save YouTube channel', details: error.message }); }
    });

    router.delete('/api/admin/streamers/:username/youtube/:id', async (req, res) => {
        try {
            await ytRepo.removeChannel(parseInt(String(req.params.id), 10));
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to remove YouTube channel', details: error.message }); }
    });

    router.post('/api/admin/streamers/:username/youtube/:id/visibility', async (req, res) => {
        try {
            const { visible } = req.body;
            await ytRepo.setChannelVisibility(parseInt(String(req.params.id), 10), Boolean(visible));
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to update YouTube visibility', details: error.message }); }
    });

    router.post('/api/admin/streamers/:username/youtube/:id/notify', async (req, res) => {
        try {
            const { enabled } = req.body;
            await ytRepo.setChannelNotificationEnabled(parseInt(String(req.params.id), 10), Boolean(enabled));
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to update YouTube notification', details: error.message }); }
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
        } catch (error: any) { res.status(500).json({ error: 'Failed to reorder YouTube channels', details: error.message }); }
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
        } catch (error: any) { res.status(500).json({ error: 'Failed to move channel', details: error.message }); }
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

    router.post('/api/admin/streamers/:username/youtube/fetch', async (req, res) => {
        try {
            const { channelId } = req.body;
            if (!channelId) return res.status(400).json({ error: 'channelId is required' });
            const details = await ytClient.fetchChannelDetails(channelId);
            res.json(details);
        } catch (error: any) { res.status(500).json({ error: 'Failed to fetch YouTube channel details', details: error.message }); }
    });

    router.get('/api/admin/streamers/:username/links', async (req, res) => {
        try {
            const links = await ytRepo.getLinksByStreamer(req.params.username.toLowerCase());
            res.json(links);
        } catch (error: any) { res.status(500).json({ error: 'Failed to fetch streamer links', details: error.message }); }
    });

    router.post('/api/admin/streamers/:username/links', async (req, res) => {
        try {
            await ytRepo.saveLink({ ...req.body, streamer_id: req.params.username.toLowerCase() });
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to save link', details: error.message }); }
    });

    router.delete('/api/admin/streamers/:username/links/:id', async (req, res) => {
        try {
            await ytRepo.removeLink(parseInt(String(req.params.id), 10));
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to remove link', details: error.message }); }
    });

    router.post('/api/admin/streamers/:username/links/:id/refresh', async (req, res) => {
        try {
            const id = parseInt(String(req.params.id), 10);
            const link = (await ytRepo.getLinksByStreamer(req.params.username.toLowerCase())).find((l: any) => l.id === id);
            if (!link) return res.status(404).json({ error: 'Link not found' });
            const meta = await fetchLinkMetadata(link.url);
            if (!meta) return res.status(502).json({ error: 'Could not fetch metadata for this link' });
            await ytRepo.updateLinkMetadata(id, { title: meta.title, description: meta.description, icon_url: meta.iconUrl, image_url: meta.imageUrl });
            res.json({ success: true, metadata: { title: meta.title, description: meta.description } });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to refresh link metadata', details: error.message });
        }
    });

    router.post('/api/admin/streamers/:username/links/reorder', async (req, res) => {
        try {
            const { order } = req.body;
            if (!Array.isArray(order)) return res.status(400).json({ error: 'Invalid order format' });
            for (let index = 0; index < order.length; index++) {
                const entry = order[index];
                const id = typeof entry === 'object' ? entry.id : entry;
                await ytRepo.updateLinkOrder(parseInt(String(id), 10), index);
            }
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to reorder links', details: error.message }); }
    });

    router.post('/api/admin/streamers/:username/links/:id/move', async (req, res) => {
        try {
            const id = parseInt(String(req.params.id), 10);
            const { direction } = req.body;
            const list = await ytRepo.getLinksByStreamer(req.params.username.toLowerCase());
            const idx = (list || []).findIndex((l: any) => l.id === id);
            const to = direction === 'up' ? idx - 1 : idx + 1;
            if (idx < 0 || to < 0 || to >= (list || []).length) return res.json({ success: true });
            await ytRepo.updateLinkOrder(id, list[to].order_index);
            await ytRepo.updateLinkOrder(list[to].id, list[idx].order_index);
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to move link', details: error.message }); }
    });

    // ----- Discord API --------------------------------------------------------

    router.post('/api/admin/discord/sync-channel/:guildId', async (req, res) => {
        try {
            const guildId = req.params.guildId;
            const channelId = await mainApp.discordNotifier.findOrCreateAnnouncementChannel(guildId);
            const integration = await stateRepo.getDiscordIntegration(guildId);
            if (integration) {
                await stateRepo.saveDiscordIntegration(integration.guild_id, channelId, integration.owner_id, integration.bot_token);
            } else {
                return res.status(404).json({ error: 'Discord integration not found for this guild' });
            }
            res.json({ success: true, channelId });
        } catch (error: any) { res.status(500).json({ error: 'Failed to sync Discord channel', details: error.message }); }
    });

    router.get('/api/admin/discord', async (req, res) => {
        try {
            const { integrations } = await prepDiscord(wd());
            Logger.info('Admin API', `Returning ${integrations.length} hydrated Discord integration(s).`);
            res.json(integrations);
        } catch (error: any) {
            Logger.error('Admin API', 'Failed to fetch Discord integrations:', error);
            res.status(500).json({ error: 'Failed to fetch Discord integrations', details: error.message });
        }
    });

    router.post('/api/admin/discord/manual', async (req, res) => {
        const { guild_id, channel_id, owner_id, bot_token } = req.body;
        if (!guild_id || !channel_id || !bot_token) {
            return res.status(400).json({ error: 'Missing required fields: guild_id, channel_id, and bot_token are required.' });
        }
        await stateRepo.saveDiscordIntegration(guild_id, channel_id, owner_id, bot_token);
        res.json({ success: true });
    });

    router.delete('/api/admin/discord/:guildId', async (req, res) => {
        await stateRepo.removeDiscordIntegration(req.params.guildId);
        res.json({ success: true });
    });

    router.get('/api/admin/discord/status', async (req, res) => {
        if (!mainApp) return res.status(500).json({ error: 'Main app not initialized' });
        const status = await mainApp.discordNotifier.getStatus();
        res.json(status);
    });

    router.post('/api/admin/discord/retry', async (req, res) => {
        if (!mainApp) return res.status(500).json({ error: 'Main app not initialized' });
        try {
            await mainApp.discordNotifier.forceRetry();
            res.json({ success: true, message: 'Discord login retry triggered' });
        } catch (error: any) { res.status(500).json({ error: 'Retry failed', details: error.message }); }
    });

    router.post('/api/admin/discord/toggle', async (req, res) => {
        const { guildId, active } = req.body;
        await stateRepo.toggleDiscordIntegration(guildId, active);
        res.json({ success: true });
    });

    router.post('/api/admin/discord/toggle-youtube', async (req, res) => {
        try {
            const { guildId, active } = req.body;
            if (!guildId || active === undefined) return res.status(400).json({ error: 'guildId and active are required' });
            await stateRepo.toggleDiscordYouTubeNotifications(guildId, Boolean(active));
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to update Discord YouTube setting', details: error.message }); }
    });

    router.post('/api/admin/discord/test/:guildId', async (req, res) => {
        try {
            const integration = await stateRepo.getDiscordIntegration(req.params.guildId);
            if (!integration) return res.status(404).json({ error: 'Discord integration not found' });
            await mainApp.discordNotifier.sendTestMessage(integration);
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Discord test failed', details: error.message }); }
    });

    router.get('/api/admin/discord/logs', async (req, res) => {
        try {
            res.json(await stateRepo.getDiscordLogs());
        } catch (error: any) {
            Logger.error('Admin API', 'Failed to fetch Discord logs:', error);
            res.status(500).json({ error: 'Failed to fetch Discord logs', details: error.message });
        }
    });

    // ----- Twitch search ------------------------------------------------------

    router.get('/api/admin/twitch/search', async (req, res) => {
        const { q } = req.query;
        if (!q) return res.status(400).json({ error: 'Query parameter q is required' });
        const query = String(q);
        if (query.length < 3) return res.json([]);
        try {
            const tracked = await stateRepo.searchTrackedStreamers(query);
            const twitchUsers = await twitch.searchUsers(query);
            const results = [...tracked];
            for (const user of twitchUsers) {
                if (!results.find(r => r.broadcaster_login.toLowerCase() === user.broadcaster_login.toLowerCase())) {
                    results.push(user);
                }
            }
            res.json(results);
        } catch (error: any) { res.status(500).json({ error: 'Twitch search failed', details: error.message }); }
    });

    // ----- broadcasts / announcements ------------------------------------------

    router.get('/api/admin/broadcast-settings', async (req, res) => {
        res.status(404).json({ error: 'Broadcast settings have been removed. Please use individual announcement toggles.' });
    });
    router.post('/api/admin/broadcast-settings', async (req, res) => {
        res.status(404).json({ error: 'Broadcast settings have been removed. Please use individual announcement toggles.' });
    });

    router.post('/api/admin/broadcast-now', async (req, res) => {
        try {
            if (!mainApp) return res.status(500).json({ error: 'Main app reference not initialized' });
            await mainApp.triggerForcedBroadcast(mainApp.mattermostNotifier, mainApp.discordNotifier, mainApp.twitchChatClient);
            res.json({ success: true, message: 'Forced broadcast triggered for all active announcements' });
        } catch (error: any) { res.status(500).json({ error: 'Failed to trigger broadcast', details: error.message }); }
    });

    router.get('/api/admin/broadcast-preview', async (req, res) => {
        try {
            if (!mainApp) return res.status(500).json({ error: 'Main app reference not initialized' });
            const announcements = await stateRepo.getAnnouncements();
            const activeAnnouncements = announcements.filter((a: any) => a.is_active);
            const hasDiscord = activeAnnouncements.some((a: any) => a.discord_enabled);
            const hasMattermost = activeAnnouncements.some((a: any) => a.mattermost_enabled);
            const discordTargets = hasDiscord ? await mainApp.discordNotifier.getActiveTargets() : [];
            const mattermostTargets = hasMattermost ? await mainApp.mattermostNotifier.getActiveTargets() : [];
            res.json({ announcements: activeAnnouncements, targets: { discord: discordTargets.filter((t: any) => t.guildName !== 'Error'), mattermost: mattermostTargets.filter((t: any) => t.label !== 'Error') } });
        } catch (error: any) { res.status(500).json({ error: 'Failed to generate broadcast preview', details: error.message }); }
    });

    router.get('/api/admin/announcements', async (req, res) => {
        try {
            const announcements = await stateRepo.getAnnouncements();
            const hydrated = await Promise.all(announcements.map(async (a: any) => {
                let nextRun = null;
                if (a.cron_schedule) {
                    try { nextRun = cronParser.parse(a.cron_schedule).next().toString(); } catch { nextRun = null; }
                }
                return { ...a, next_run: nextRun };
            }));
            res.json(hydrated);
        } catch (error: any) { res.status(500).json({ error: 'Failed to fetch announcements', details: error.message }); }
    });

    router.post('/api/admin/announcements', async (req, res) => {
        try {
            const announcement = req.body;
            if (!announcement.text) return res.status(400).json({ error: 'Announcement text is required' });
            if (announcement.cron_schedule) {
                try { cronParser.parse(announcement.cron_schedule); }
                catch (e: any) { return res.status(400).json({ error: `Invalid cron schedule: ${e.message}` }); }
            }
            await stateRepo.saveAnnouncement(announcement);
            if (mainApp && typeof mainApp.scheduleBroadcasts === 'function') {
                await mainApp.scheduleBroadcasts(mainApp.mattermostNotifier, mainApp.discordNotifier, mainApp.twitchChatClient);
            }
            res.json({ success: true });
        } catch (error: any) {
            Logger.error('Admin API', 'Failed to save announcement:', error);
            res.status(500).json({ error: 'Failed to save announcement', details: error.message });
        }
    });

    router.delete('/api/admin/announcements/:id', async (req, res) => {
        try {
            await stateRepo.deleteAnnouncement(parseInt(String(req.params.id), 10));
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to delete announcement', details: error.message }); }
    });

    router.post('/api/admin/announcements/reorder', async (req, res) => {
        try {
            const { order } = req.body;
            if (!Array.isArray(order)) return res.status(400).json({ error: 'Invalid order format' });
            await stateRepo.updateAnnouncementOrder(order);
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to update order', details: error.message }); }
    });

    router.post('/api/admin/announcements/move', async (req, res) => {
        try {
            const { id, direction } = req.body;
            const list = await stateRepo.getAnnouncements();
            const idx = (list || []).findIndex((a: any) => a.id === Number(id));
            const to = direction === 'up' ? idx - 1 : idx + 1;
            if (idx < 0 || to < 0 || to >= (list || []).length) return res.json({ success: true });
            await stateRepo.updateAnnouncementOrder([
                { id: list[idx].id, orderIndex: list[to].order_index },
                { id: list[to].id, orderIndex: list[idx].order_index },
            ]);
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to move announcement', details: error.message }); }
    });

    router.post('/api/admin/announcements/:id/toggle', async (req, res) => {
        try {
            const allowed = ['is_active', 'discord_enabled', 'mattermost_enabled', 'twitch_enabled'];
            const { field, value } = req.body;
            if (!allowed.includes(field)) return res.status(400).json({ error: 'Invalid field' });
            const id = Number(req.params.id);
            const list = await stateRepo.getAnnouncements();
            const ann = (list || []).find((a: any) => a.id === id);
            if (!ann) return res.status(404).json({ error: 'Announcement not found' });
            await stateRepo.saveAnnouncement({ ...ann, [field]: value === true || value === 1 || value === 'true' });
            if (mainApp && typeof mainApp.scheduleBroadcasts === 'function') {
                await mainApp.scheduleBroadcasts(mainApp.mattermostNotifier, mainApp.discordNotifier, mainApp.twitchChatClient);
            }
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to toggle announcement', details: error.message }); }
    });

    // ----- analytics (notification) + logs + cron -------------------------------

    router.get('/api/admin/analytics', async (req, res) => {
        try { res.json(await stateRepo.getNotificationStats()); }
        catch (error: any) { res.status(500).json({ error: 'Failed to fetch analytics data', details: error.message }); }
    });

    router.get('/api/admin/logs', async (req, res) => {
        try {
            const type = typeof req.query.type === 'string' ? req.query.type : undefined;
            res.json(Logger.getLogs(type));
        } catch (error: any) { res.status(500).json({ error: 'Failed to fetch logs', details: error.message }); }
    });

    router.get('/api/admin/cron-next', async (req, res) => {
        const { schedule } = req.query;
        if (!schedule) return res.status(400).json({ error: 'Schedule is required' });
        try { res.json({ next: cronParser.parse(String(schedule)).next().toString() }); }
        catch (e: any) { res.status(400).json({ error: e.message }); }
    });

    // ----- mattermost ------------------------------------------------------------

    router.get('/api/admin/mattermost', async (req, res) => res.json(await stateRepo.getMattermostConfigs()));
    router.post('/api/admin/mattermost', async (req, res) => { await stateRepo.addMattermostConfig(req.body); res.json({ success: true }); });
    router.delete('/api/admin/mattermost/:id', async (req, res) => {
        await stateRepo.removeMattermostConfig(parseInt(String(req.params.id), 10));
        res.json({ success: true });
    });

    router.post('/api/admin/mattermost/test/:id', async (req, res) => {
        try {
            const config = await stateRepo.getMattermostConfig(parseInt(String(req.params.id), 10));
            if (!config) return res.status(404).json({ error: 'Mattermost config not found' });
            const env = process.env.APP_ENV;
            const prefix = (env && env !== 'production') ? `[${env.toUpperCase()}] ` : '';
            const notifier = new (require('../services/mattermost.notifier').MattermostNotifier)(stateRepo);
            await notifier.sendMattermostTest(`${prefix}Test message from Washodo Ward Admin Panel!`, config);
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Mattermost test failed', details: error.message }); }
    });

    router.post('/api/admin/mattermost/toggle', async (req, res) => {
        const { id, active } = req.body;
        await stateRepo.toggleMattermostConfig(id, active);
        res.json({ success: true });
    });

    router.post('/api/admin/mattermost/toggle-youtube', async (req, res) => {
        try {
            const { id, active } = req.body;
            if (id === undefined || active === undefined) return res.status(400).json({ error: 'id and active are required' });
            await stateRepo.toggleMattermostYouTubeNotifications(id, Boolean(active));
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to update Mattermost YouTube setting', details: error.message }); }
    });

    router.post('/api/admin/mattermost/update', async (req, res) => {
        try {
            const { id, label } = req.body;
            if (!id || label === undefined) return res.status(400).json({ error: 'ID and label are required' });
            await stateRepo.updateMattermostLabel(id, label);
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to update label', details: error.message }); }
    });

    router.get('/api/admin/mattermost/logs', async (req, res) => {
        try {
            res.json(await stateRepo.getMattermostLogs());
        } catch (error: any) {
            Logger.error('Admin API', 'Failed to fetch Mattermost logs:', error);
            res.status(500).json({ error: 'Failed to fetch Mattermost logs', details: error.message });
        }
    });

    // ----- database portability ------------------------------------------------

    router.get('/api/admin/db/export', async (req, res) => {
        const dbPath = process.env.DATABASE_PATH || './data/streamers.db';
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(dbPath);
        const tables = ['streamer_status', 'notification_log', 'discord_integrations', 'mattermost_configs', 'tracked_entities'];
        const data: any = {};
        for (const table of tables) {
            data[table] = db.prepare(`SELECT * FROM ${table}`).all();
        }
        res.setHeader('Content-Disposition', 'attachment; filename=export.json');
        res.setHeader('Content-Type', 'application/json');
        res.send(JSON.stringify(data, null, 2));
    });

    router.post('/api/admin/db/import', async (req, res) => {
        try {
            const data = req.body;
            if (!data || typeof data !== 'object') return res.status(400).json({ error: 'Invalid JSON body' });
            await stateRepo.importData(data);
            res.json({ success: true, message: 'Database import completed successfully' });
        } catch (error: any) {
            Logger.error('DB Import', 'Error:', error);
            res.status(500).json({ error: 'Import failed', details: error.message });
        }
    });

    return router;
}
