import { Router, Request, Response, NextFunction } from 'express';
import axios from 'axios';
import { Logger } from '../services/logger.service';
import { csrfMiddleware, csrfTokenFor } from '../services/auth.middleware';
import { UMAMI_WEBSITE_ID, UMAMI_SCRIPT_URL } from '../services/umami.service';
import { fetchLinkMetadata } from '../services/link-metadata.service';
import { ScribeClient } from '../services/scribe.client';
import { reconcileScribeJob, retranscribeInternalClip, transcriptLinesToSegments } from '../services/clip.studio.service';
import { parseTwitchDuration } from '../utils/twitchTime';
import { resolveYoutubeChannel } from './youtube.routes';
import { LlmRepository } from '../repositories/llmRepository';

export interface ToolsDeps {
    stateRepo: any;
    twitch: any;
    mainApp: any;
}

const normalizeChannel = (s: any) => String(s || '').trim().toLowerCase().replace(/^#/, '');
const rand8 = () => Math.random().toString(36).slice(2, 10);

/** Mirrors the vod-clips status pill mapping (kept small, no secrets). */
function statusStyle(status: string): { color: string; label: string } {
    switch (String(status || '')) {
        case 'completed': return { color: '#16a34a', label: 'ready' };
        case 'failed': return { color: '#b60076', label: 'error' };
        case 'cancelled': return { color: '#6b7280', label: 'cancelled' };
        case 'uploading': return { color: '#38bdf8', label: 'uploading' };
        default: return { color: '#f59e0b', label: status || 'queued' };
    }
}

/**
 * Streamer Tools — the verified streamer's own panel (`/tools/*` pages) and a
 * scoped JSON API (`/api/tools/*`). Separate security domain from the Warden
 * panel: gated by the member session (+ CSRF) instead of warden_auth, and the
 * channel is ALWAYS derived from the verified session — a client-supplied
 * streamer/channel param is never trusted; content-id mutations re-check
 * `row.channel ∈ my verified pages` before writing.
 */
export function createToolsRouter(deps: ToolsDeps): Router {
    const { stateRepo, twitch, mainApp } = deps;
    const router = Router();
    const getEnv = () => process.env.APP_ENV || 'development';
    const umamiLocals = () => {
        const svc = (mainApp as any)?.umamiSettingsService;
        return {
            umamiWebsiteId: (svc?.getWebsiteId?.() || UMAMI_WEBSITE_ID) as string,
            umamiScriptUrl: (svc?.getScriptUrl?.() || UMAMI_SCRIPT_URL) as string,
        };
    };
    const ytRepo = () => (mainApp as any)?.ytRepo;
    const userRepo = () => (mainApp as any)?.userRepo as any;
    const access = () => (mainApp as any)?.streamerAccessRepo as any;
    const llmRepo = () => (mainApp as any)?.llmRepo as any;
    const chatIntel = () => (mainApp as any)?.chatIntelligence as any;
    const scribe = () => new ScribeClient();

    // ----- guards ------------------------------------------------------------

    router.use(csrfMiddleware);

    const requirePage = (req: Request, res: Response, next: NextFunction) => {
        if (!(req as any).user) {
            return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl || '/tools'));
        }
        next();
    };
    const requireApi = (req: Request, res: Response, next: NextFunction) => {
        if (!(req as any).user) {
            return res.status(401).json({ error: 'Unauthorized: please sign in.' });
        }
        next();
    };

    /** Usernames this session owns (verified). */
    const owned = (req: Request): string[] => {
        const u = (req as any).user;
        if (!u?.id || !access()?.getUsernamesForUser) return [];
        return access().getUsernamesForUser(u.id);
    };

    /** 403s the API when the caller is not the confirmed owner of `username`. */
    const guardOwnerApi = (req: Request, res: Response, username: string): boolean => {
        const owns = owned(req);
        const channel = normalizeChannel(username);
        if (!channel || !owns.includes(channel)) {
            Logger.info('Tools', `Denied ${req.method} ${req.path} — not the owner. | Context: { user: ${(req as any).user?.id}, streamer: ${channel} }`);
            res.status(403).json({ ok: false, error: 'You do not own that streamer page.' });
            return false;
        }
        return true;
    };

    /** For pages: renders the "not verified" info page instead of 403. */
    const guardOwnerPage = (req: Request, res: Response, username: string): boolean => {
        const owns = owned(req);
        const channel = normalizeChannel(username);
        if (!channel || !owns.includes(channel)) {
            res.status(403).render('tools/need-verify', {
                env: getEnv(),
                ...umamiLocals(),
                ownerPages: owns,
                streamer: channel,
                pageTitle: `@${channel} isn't linked to your account | Streamer Tools`,
            });
            return false;
        }
        return true;
    };

    /** Fetch a clip row and confirm it belongs to the caller. Returns row or null (already responded). */
    const requireClip = (req: Request, res: Response, clipId: string): Record<string, any> | null => {
        const repo = llmRepo();
        const row = repo?.getClip ? repo.getClip(clipId) : null;
        if (!row) { res.status(404).json({ ok: false, error: 'Clip not found.' }); return null; }
        const owns = owned(req);
        const ch = normalizeChannel(row.channel);
        if (!ch || !owns.includes(ch)) {
            Logger.info('Tools', `Denied clip mutation for ${clipId} — not the owner. | Context: { user: ${(req as any).user?.id}, clip: ${clipId}, channel: ${ch} }`);
            res.status(403).json({ ok: false, error: 'That clip is not on one of your pages.' });
            return null;
        }
        return row;
    };

    /** Fetch an internal clip (moment) and confirm it belongs to the caller. */
    const requireMoment = (req: Request, res: Response, id: string): Record<string, any> | null => {
        const repo = llmRepo();
        const row = repo?.getInternalClip ? repo.getInternalClip(id) : null;
        if (!row) { res.status(404).json({ ok: false, error: 'internal clip not found' }); return null; }
        const owns = owned(req);
        const ch = normalizeChannel(row.channel);
        if (!ch || !owns.includes(ch)) {
            Logger.info('Tools', `Denied moment mutation for ${id} — not the owner. | Context: { user: ${(req as any).user?.id}, moment: ${id}, channel: ${ch} }`);
            res.status(403).json({ ok: false, error: 'That moment is not on one of your pages.' });
            return null;
        }
        return row;
    };

    // ======================================================================
    // Claims (verification flow)
    // ======================================================================

    router.post('/api/tools/claim', requireApi, async (req, res) => {
        try {
            const username = normalizeChannel((req.body || {}).username);
            if (!username) return res.status(400).json({ ok: false, error: 'A streamer username is required.' });
            const streamers = await stateRepo.getStreamers();
            const tracked = (streamers || []).find((s: any) =>
                String(s?.platform || 'twitch') !== 'youtube' && normalizeChannel(s?.username) === username);
            if (!tracked) return res.status(404).json({ ok: false, error: 'That streamer is not on the network yet.' });
            const user = (req as any).user;
            const repo = userRepo();
            if (!repo?.getOAuthIdentitiesForUser || !access()?.createClaim) {
                return res.status(503).json({ ok: false, error: 'Creator tools are not enabled on this instance.' });
            }
            const twitchId = (repo.getOAuthIdentitiesForUser(user.id) || []).find((i: any) => i.provider === 'twitch');
            if (!twitchId) {
                return res.status(400).json({ ok: false, error: 'Connect your Twitch account first (Account → Sign-in methods), then claim the page.' });
            }
            const out = access().createClaim(username, user.id);
            if (!out.ok) return res.status(400).json({ ok: false, error: out.error || 'Could not record the claim.' });
            Logger.info('Tools', `Claim created | Context: { user: ${user.id}, streamer: ${username}, twitchLogin: ${twitchId.displayName || ''} }`);
            res.json({ ok: true, message: `Claim sent — a Washodo crew member will confirm you on the @${username} page.`, pending: true });
        } catch (err: any) {
            res.status(500).json({ ok: false, error: err?.message || 'Could not submit the claim.' });
        }
    });

    // ======================================================================
    // Dashboard
    // ======================================================================

    router.get('/tools', requirePage, async (req, res) => {
        const user = (req as any).user;
        const repo = userRepo();
        const usernames = owned(req);
        const claimable: Array<{ username: string; mayClaim: boolean; pending: boolean }> = [];
        const twitchLogins: string[] = [];
        if (repo?.getOAuthIdentitiesForUser) {
            for (const i of repo.getOAuthIdentitiesForUser(user.id) || []) {
                if (i.provider === 'twitch' && String(i.displayName || '').trim()) twitchLogins.push(String(i.displayName).toLowerCase());
            }
        }
        if (access()?.getClaimsForUser) {
            const claims = access().getClaimsForUser(user.id);
            const pendingSet = new Set(claims.filter((c: any) => c.status === 'pending').map((c: any) => c.username));
            const tracked = (await stateRepo.getStreamers().catch(() => [])) || [];
            for (const s of tracked || []) {
                const name = normalizeChannel(s?.username);
                if (!name || String(s?.platform || 'twitch') === 'youtube') continue;
                if (usernames.includes(name)) continue;
                claimable.push({ username: name, mayClaim: twitchLogins.includes(name), pending: pendingSet.has(name) });
            }
        }

        // Per-page status cards (light, local reads only).
        const pages = [];
        const metrics: Array<{ source: string; value: number }> = [];
        try { for (const m of (await stateRepo.getReachMetrics().catch(() => [])) || []) metrics.push({ source: String(m?.source || ''), value: Number(m?.value) || 0 }); } catch { /* keep empty */ }
        const metricBySource: Record<string, number> = {};
        for (const m of metrics) metricBySource[m.source] = m.value;

        for (const username of usernames) {
            const list = llmRepo()?.listInternalClips ? llmRepo().listInternalClips({ channel: username, limit: 300 }) : [];
            const publicMoments = (list || []).filter((m: any) => Number(m.public_visible) === 1 && String(m.status) === 'completed').length;
            const missingCaptions = (llmRepo()?.listClips ? llmRepo().listClips({ channel: username, limit: 300, caption: 'missing' }) : []).length;
            let chatCaptured = 0;
            try { const rows = await stateRepo.getChatMessages({ channel: username, limit: 1 }); chatCaptured = (rows?.length || 0) > 0 ? 1 : 0; } catch { /* keep 0 */ }
            pages.push({
                username,
                followerCount: metricBySource[`twitch:${username}`] || 0,
                publicMoments,
                missingCaptions,
                chatCaptured: chatCaptured === 1,
            });
        }

        res.render('tools/dashboard', {
            env: getEnv(),
            bodyAttrs: ' data-loaded="true" data-route="tools-dashboard"',
            pageTitle: 'Streamer Tools | Washodo Friends',
            ...umamiLocals(),
            csrf: csrfTokenFor(req),
            user,
            pages,
            claimable,
            isOwner: usernames.length > 0,
        });
    });

    // ======================================================================
    // Links
    // ======================================================================

    router.get('/tools/:streamer/links', requirePage, (req, res) => {
        const streamer = normalizeChannel(req.params.streamer);
        if (!guardOwnerPage(req, res, streamer)) return;
        res.render('tools/links', {
            env: getEnv(),
            bodyAttrs: ' data-loaded="true" data-route="tools-links"',
            pageTitle: `Links · @${streamer} | Streamer Tools`,
            ...umamiLocals(),
            csrf: csrfTokenFor(req),
            streamer,
            apiBase: `/api/tools/${streamer}`,
            links: ytRepo()?.getLinksByStreamer ? ytRepo().getLinksByStreamer(streamer) : [],
        });
    });

    router.get('/api/tools/:streamer/links', requireApi, (req, res) => {
        try {
            if (!guardOwnerApi(req, res, String(req.params.streamer))) return;
            res.json(ytRepo()?.getLinksByStreamer ? ytRepo().getLinksByStreamer(req.params.streamer) : []);
        } catch (error: any) { res.status(500).json({ error: 'Failed to fetch links', details: error.message }); }
    });

    router.post('/api/tools/:streamer/links', requireApi, async (req, res) => {
        try {
            const streamer = normalizeChannel(req.params.streamer);
            if (!guardOwnerApi(req, res, streamer)) return;
            const { label, url } = (req.body || {}) as any;
            if (!label || !url) return res.status(400).json({ error: 'Label and URL are required.' });
            await ytRepo().saveLink({ streamer_id: streamer, label: String(label), url: String(url) });
            Logger.info('Tools', `Link added | Context: { user: ${(req as any).user?.id}, streamer: ${streamer} }`);
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to save link', details: error.message }); }
    });

    router.delete('/api/tools/:streamer/links/:id', requireApi, async (req, res) => {
        try {
            const streamer = normalizeChannel(req.params.streamer);
            if (!guardOwnerApi(req, res, streamer)) return;
            const id = Number(req.params.id);
            const link = (ytRepo()?.getLinksByStreamer ? ytRepo().getLinksByStreamer(streamer) : []).find((l: any) => l.id === id);
            if (!link) return res.status(404).json({ error: 'Link not found.' });
            await ytRepo().removeLink(id);
            Logger.info('Tools', `Link removed | Context: { user: ${(req as any).user?.id}, streamer: ${streamer}, label: ${String(link.label || '')} }`);
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to remove link', details: error.message }); }
    });

    router.post('/api/tools/:streamer/links/:id/refresh', requireApi, async (req, res) => {
        try {
            const streamer = normalizeChannel(req.params.streamer);
            if (!guardOwnerApi(req, res, streamer)) return;
            const id = Number(req.params.id);
            const link = (ytRepo()?.getLinksByStreamer ? ytRepo().getLinksByStreamer(streamer) : []).find((l: any) => l.id === id);
            if (!link) return res.status(404).json({ error: 'Link not found.' });
            const meta = await fetchLinkMetadata(link.url);
            if (!meta) return res.status(502).json({ error: 'Could not fetch metadata for this link.' });
            await ytRepo().updateLinkMetadata(id, { title: meta.title, description: meta.description, icon_url: meta.iconUrl, image_url: meta.imageUrl });
            res.json({ success: true, metadata: { title: meta.title, description: meta.description } });
        } catch (error: any) { res.status(500).json({ error: 'Failed to refresh link metadata', details: error.message }); }
    });

    router.post('/api/tools/:streamer/links/:id/move', requireApi, async (req, res) => {
        try {
            const streamer = normalizeChannel(req.params.streamer);
            if (!guardOwnerApi(req, res, streamer)) return;
            const id = Number(req.params.id);
            const { direction } = (req.body || {}) as any;
            const list = ytRepo()?.getLinksByStreamer ? ytRepo().getLinksByStreamer(streamer) : [];
            const idx = (list || []).findIndex((l: any) => l.id === id);
            const to = direction === 'up' ? idx - 1 : idx + 1;
            if (idx < 0 || to < 0 || to >= (list || []).length) return res.json({ success: true });
            await ytRepo().updateLinkOrder(id, list[to].order_index);
            await ytRepo().updateLinkOrder(list[to].id, list[idx].order_index);
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to reorder links', details: error.message }); }
    });

    // ======================================================================
    // YouTube channels
    // ======================================================================

    router.get('/tools/:streamer/youtube', requirePage, (req, res) => {
        const streamer = normalizeChannel(req.params.streamer);
        if (!guardOwnerPage(req, res, streamer)) return;
        let channels: any[] = [];
        try { channels = (ytRepo()?.getChannelsByStreamer ? ytRepo().getChannelsByStreamer(streamer) : []) || []; } catch { /* keep empty */ }
        res.render('tools/youtube', {
            env: getEnv(),
            bodyAttrs: ' data-loaded="true" data-route="tools-youtube"',
            pageTitle: `YouTube channels · @${streamer} | Streamer Tools`,
            ...umamiLocals(),
            csrf: csrfTokenFor(req),
            streamer,
            apiBase: `/api/tools/${streamer}`,
            channels,
        });
    });

    router.get('/api/tools/:streamer/youtube', requireApi, (req, res) => {
        try {
            if (!guardOwnerApi(req, res, String(req.params.streamer))) return;
            res.json(ytRepo()?.getChannelsByStreamer ? ytRepo().getChannelsByStreamer(req.params.streamer) : []);
        } catch (error: any) { res.status(500).json({ error: 'Failed to fetch YouTube channels', details: error.message }); }
    });

    router.post('/api/tools/:streamer/youtube', requireApi, async (req, res) => {
        try {
            const streamer = normalizeChannel(req.params.streamer);
            if (!guardOwnerApi(req, res, streamer)) return;
            const { channel_id, channel_name, url } = (req.body || {}) as any;
            if (!channel_id || !channel_name) return res.status(400).json({ error: 'Channel id and name are required.' });
            await ytRepo().saveChannel({ streamer_id: streamer, channel_id: String(channel_id), channel_name: String(channel_name), url: String(url || '') });
            Logger.info('Tools', `YouTube channel added | Context: { user: ${(req as any).user?.id}, streamer: ${streamer}, channel: ${String(channel_id).slice(0, 12) } }`);
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to save YouTube channel', details: error.message }); }
    });

    router.delete('/api/tools/:streamer/youtube/:id', requireApi, async (req, res) => {
        try {
            const streamer = normalizeChannel(req.params.streamer);
            if (!guardOwnerApi(req, res, streamer)) return;
            const id = Number(req.params.id);
            const channel = (ytRepo()?.getChannelsByStreamer ? ytRepo().getChannelsByStreamer(streamer) : []).find((c: any) => c.id === id);
            if (!channel) return res.status(404).json({ error: 'Channel not found.' });
            await ytRepo().removeChannel(id);
            Logger.info('Tools', `YouTube channel removed | Context: { user: ${(req as any).user?.id}, streamer: ${streamer}, channelId: ${String(channel.channel_id || '').slice(0, 12)} }`);
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to remove YouTube channel', details: error.message }); }
    });

    router.post('/api/tools/:streamer/youtube/:id/visibility', requireApi, async (req, res) => {
        try {
            if (!guardOwnerApi(req, res, String(req.params.streamer))) return;
            await ytRepo().setChannelVisibility(Number(req.params.id), Boolean((req.body || {}).visible));
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to update visibility', details: error.message }); }
    });

    router.post('/api/tools/:streamer/youtube/:id/notify', requireApi, async (req, res) => {
        try {
            if (!guardOwnerApi(req, res, String(req.params.streamer))) return;
            await ytRepo().setChannelNotificationEnabled(Number(req.params.id), Boolean((req.body || {}).enabled));
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to update notifications', details: error.message }); }
    });

    router.post('/api/tools/:streamer/youtube/:id/move', requireApi, async (req, res) => {
        try {
            const streamer = normalizeChannel(req.params.streamer);
            if (!guardOwnerApi(req, res, streamer)) return;
            const id = Number(req.params.id);
            const { direction } = (req.body || {}) as any;
            const list = ytRepo()?.getChannelsByStreamer ? ytRepo().getChannelsByStreamer(streamer) : [];
            const idx = (list || []).findIndex((c: any) => c.id === id);
            const to = direction === 'up' ? idx - 1 : idx + 1;
            if (idx < 0 || to < 0 || to >= (list || []).length) return res.json({ success: true });
            await ytRepo().updateChannelOrder(id, list[to].order_index);
            await ytRepo().updateChannelOrder(list[to].id, list[idx].order_index);
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to reorder channels', details: error.message }); }
    });

    router.post('/api/tools/youtube/resolve', requireApi, async (req, res) => {
        try {
            const result = await resolveYoutubeChannel((req.body || {}).url);
            if (!result) return res.status(400).json({ error: 'Could not parse that as a YouTube link or @handle.' });
            if (!result.channel_id) return res.status(502).json({ error: 'Channel not found - check the link.' });
            res.json(result);
        } catch (error: any) {
            Logger.warn('Tools', `YouTube resolve failed | Context: ${error?.message || error}`);
            res.status(502).json({ error: `Channel lookup failed: ${error?.message || error}` });
        }
    });

    // ======================================================================
    // Clips (scoped to the streamer's channel)
    // ======================================================================

    router.get('/tools/:streamer/clips', requirePage, async (req, res) => {
        const streamer = normalizeChannel(req.params.streamer);
        if (!guardOwnerPage(req, res, streamer)) return;
        const repo = llmRepo();
        const q = String(req.query.q || '').trim().slice(0, 80);
        const caption = ['captioned', 'missing'].includes(String(req.query.caption || '').toLowerCase()) ? String(req.query.caption).toLowerCase() : 'all';
        const sorts = ['newest', 'oldest', 'views', 'comments', 'title'];
        const sort = sorts.includes(String(req.query.sort || '').toLowerCase()) ? String(req.query.sort).toLowerCase() : 'newest';
        const tag = String(req.query.tag || '').toLowerCase().replace(/^#/, '').slice(0, 32);
        const pub = ['shown', 'hidden', 'needs-save'].includes(String(req.query.pub || '')) ? String(req.query.pub) : '';
        let raw = repo?.listClips ? repo.listClips({ limit: 200, channel: streamer, q: q || null, caption, sort, tag, withCounts: true }) : [];
        if (pub === 'shown') raw = raw.filter((c: any) => String(c.cp_url || '') && Number(c.public_visible) === 1);
        else if (pub === 'hidden') raw = raw.filter((c: any) => String(c.cp_url || '') && Number(c.public_visible) !== 1);
        else if (pub === 'needs-save') raw = raw.filter((c: any) => !String(c.cp_url || ''));
        const clips = raw.map((c: any) => ({
            ...c,
            copyparty_saved: Boolean(String(c.cp_url || '').trim()),
            permalink: `${String(process.env.BASE_URL || 'https://friends.washodo.tv').replace(/\/+$/, '')}/clip/${encodeURIComponent(String(c.clip_id || ''))}`,
        }));
        const missingCount = (repo?.listClips ? repo.listClips({ limit: 300, channel: streamer, caption: 'missing' }) : []).length;
        res.render('tools/clips', {
            env: getEnv(),
            bodyAttrs: ' data-loaded="true" data-route="tools-clips"',
            pageTitle: `Clips · @${streamer} | Streamer Tools`,
            ...umamiLocals(),
            csrf: csrfTokenFor(req),
            streamer,
            apiBase: `/api/tools`,
            clips,
            channels: [streamer],
            activeChannel: streamer,
            q,
            caption,
            sort,
            tag,
            pub,
            sortOptions: LlmRepository.CLIP_SORT_OPTIONS,
            missingCount,
            currentUrl: String(req.originalUrl || `/tools/${streamer}/clips`),
        });
    });

    router.get('/tools/:streamer/clips/import', requirePage, (req, res) => {
        const streamer = normalizeChannel(req.params.streamer);
        if (!guardOwnerPage(req, res, streamer)) return;
        res.render('tools/clips-import', {
            env: getEnv(),
            bodyAttrs: ' data-loaded="true" data-route="tools-clips-import"',
            pageTitle: `Import clips · @${streamer} | Streamer Tools`,
            ...umamiLocals(),
            csrf: csrfTokenFor(req),
            streamer,
            apiBase: '/api/tools',
        });
    });

    router.get('/tools/:streamer/clips/:clipId', requirePage, async (req, res) => {
        const streamer = normalizeChannel(req.params.streamer);
        if (!guardOwnerPage(req, res, streamer)) return;
        const repo = llmRepo();
        const clipId = String(req.params.clipId || '');
        const clip = repo?.getClip ? repo.getClip(clipId) : null;
        if (!clip || normalizeChannel(clip.channel) !== streamer) {
            return res.status(404).render('message', {
                title: 'Clip not found', description: 'No such clip on this page.',
                body: `That clip isn't on @${streamer}'s page. <a href="/tools/${encodeURIComponent(streamer)}/clips">Back to clips</a>`,
                env: getEnv(), ...umamiLocals(), bodyAttrs: '',
            });
        }
        let tagsList: string[] = [];
        try { const p = JSON.parse(String(clip.tags || '[]')); if (Array.isArray(p)) tagsList = p.map((t: any) => String(t)); } catch { tagsList = []; }
        const edits = repo?.listClipEdits ? repo.listClipEdits(clipId, 100) : [];
        const base = String(process.env.BASE_URL || 'https://friends.washodo.tv').replace(/\/+$/, '');
        res.render('admin/clip-edit', {
            env: getEnv(), active: 'tools', pageTitle: 'Edit Clip | Streamer Tools',
            ...umamiLocals(), bodyAttrs: ' data-loaded="true" data-route="tools-clip-edit"',
            clip, clipId, tagsList, edits,
            streamer,
            publicPermalink: `${base}/clip/${encodeURIComponent(clipId)}`,
            twitchUrl: String(clip.url || ''),
            backUrl: `/tools/${encodeURIComponent(streamer)}/clips`,
            // Parameterized admin surface: point every endpoint at the scoped API.
            apiBase: '/api/tools',
            redirectTo: `/tools/${encodeURIComponent(streamer)}/clips/${encodeURIComponent(clipId)}`,
            toolsMode: true,
        });
    });

    // Generic clip group endpoints (channel derived from the row).
    router.post('/api/tools/clips/:clipId', requireApi, async (req, res) => {
        try {
            const repo = llmRepo();
            const clipId = String(req.params.clipId || '');
            const row = requireClip(req, res, clipId);
            if (!row) return;
            const user = (req as any).user;
            const body = (req.body || {}) as any;
            const before = { title: row.title ?? null, caption: row.caption ?? null, description: row.description ?? null, tags: row.tags ?? null };
            const updated = repo.updateClipEditable(clipId, {
                title: body.title !== undefined ? String(body.title) : undefined,
                caption: body.caption !== undefined ? String(body.caption) : undefined,
                description: body.description !== undefined ? String(body.description) : undefined,
                tags: body.tags !== undefined ? String(body.tags) : undefined,
            });
            if (!updated) return res.status(400).json({ ok: false, error: 'Could not save the clip.' });
            repo.addClipEdit({
                clipId, editor: `streamer:${user.id}`, action: 'edit', before,
                after: { title: updated.title ?? null, caption: updated.caption ?? null, description: updated.description ?? null, tags: updated.tags ?? null },
            });
            res.json({ ok: true });
        } catch (err: any) { res.status(500).json({ ok: false, error: err?.message || 'Could not save the clip.' }); }
    });

    router.post('/api/tools/clips/:clipId/visibility', requireApi, (req, res) => {
        const repo = llmRepo();
        const clipId = String(req.params.clipId || '');
        if (!requireClip(req, res, clipId)) return;
        const visible = Number((req.body || {}).visible) === 1 || (req.body || {}).visible === true;
        const ok = repo?.setClipPublicVisible ? repo.setClipPublicVisible(clipId, visible) : false;
        if (!ok) return res.status(404).json({ ok: false, error: 'Clip not found.' });
        Logger.info('Tools', `Clip visibility set | Context: { user: ${(req as any).user?.id}, clip: ${clipId}, visible: ${visible ? 1 : 0} }`);
        res.json({ ok: true, visible: visible ? 1 : 0 });
    });

    router.post('/api/tools/clips/:clipId/revert', requireApi, (req, res) => {
        try {
            const repo = llmRepo();
            const clipId = String(req.params.clipId || '');
            const row = requireClip(req, res, clipId);
            if (!row) return;
            const editId = Number((req.body || {}).editId);
            const edit = repo?.getClipEdit ? repo.getClipEdit(editId) : null;
            if (!edit || String(edit.clip_id || '') !== clipId) {
                return res.status(400).json({ ok: false, error: 'That history entry does not belong to this clip.' });
            }
            const before = { title: row.title ?? null, caption: row.caption ?? null, description: row.description ?? null, tags: row.tags ?? null };
            let tagsBefore: string[] | null = null;
            try { tagsBefore = String(edit.tags_before || '').trim() ? JSON.parse(String(edit.tags_before)) : null; } catch { tagsBefore = null; }
            const user = (req as any).user;
            const updated = repo.updateClipEditable(clipId, {
                title: edit.title_before ?? null,
                caption: edit.caption_before ?? null,
                description: edit.description_before ?? null,
                tags: tagsBefore !== null ? (Array.isArray(tagsBefore) ? tagsBefore : String(tagsBefore)) : null,
            });
            if (!updated) return res.status(400).json({ ok: false, error: 'Could not revert.' });
            repo.addClipEdit({
                clipId, editor: `streamer:${user.id}`, action: 'revert', before,
                after: { title: updated.title ?? null, caption: updated.caption ?? null, description: updated.description ?? null, tags: updated.tags ?? null },
            });
            res.json({ ok: true, revertedTo: editId });
        } catch (err: any) { res.status(500).json({ ok: false, error: err?.message || 'Could not revert.' }); }
    });

    router.post('/api/tools/clips/:clipId/caption', requireApi, async (req, res) => {
        try {
            const clipId = String(req.params.clipId || '');
            if (!requireClip(req, res, clipId)) return;
            const im = chatIntel();
            if (!im?.startRecaptionJob) return res.status(503).json({ ok: false, error: 'Chat intelligence not initialized' });
            const hint = String((req.body || {}).hint || '').trim().slice(0, 300) || undefined;
            const out = await im.startRecaptionJob(clipId, undefined, hint);
            if (!out.ok) return res.status(400).json({ ok: false, error: out?.error || 'could not start re-caption.' });
            res.status(202).json({ ok: true, jobId: out.jobId });
        } catch (error: any) { res.status(500).json({ ok: false, error: 'Re-caption failed', details: error.message }); }
    });

    router.post('/api/tools/clips/:clipId/video', requireApi, async (req, res) => {
        try {
            const clipId = String(req.params.clipId || '');
            if (!requireClip(req, res, clipId)) return;
            const im = chatIntel();
            if (!im?.startVideoDownloadJob) return res.status(503).json({ ok: false, error: 'Chat intelligence not initialized' });
            const cp = await (im.copypartyStatus ? im.copypartyStatus() : Promise.resolve({ configured: false, verified: false }));
            if (!(cp?.configured && cp?.verified)) {
                return res.status(503).json({ ok: false, error: 'Downloads are disabled until Copyparty is configured and verified.' });
            }
            const out = await im.startVideoDownloadJob(clipId);
            if (!out.ok) return res.status(400).json({ ok: false, error: out?.error || 'could not start video download.' });
            res.status(202).json({ ok: true, jobId: out.jobId });
        } catch (error: any) { res.status(500).json({ ok: false, error: 'Video download failed', details: error.message }); }
    });

    router.post('/api/tools/clips/:clipId/save', requireApi, async (req, res) => {
        try {
            const clipId = String(req.params.clipId || '');
            if (!requireClip(req, res, clipId)) return;
            const im = chatIntel();
            if (!im?.saveClipToCopyparty) return res.status(503).json({ ok: false, error: 'Chat intelligence not initialized' });
            const out = await im.saveClipToCopyparty(clipId);
            if (!out.ok) return res.status(400).json({ ok: false, error: out?.error || 'could not save to Copyparty.' });
            res.json({ ok: true, url: out.url, bytes: out.bytes });
        } catch (error: any) { res.status(500).json({ ok: false, error: 'Copyparty save failed', details: error.message }); }
    });

    // Queue captions for the caller's clips that are missing one (scoped).
    router.post('/api/tools/clips/caption-missing/run', requireApi, async (req, res) => {
        try {
            const im = chatIntel();
            if (!im?.startMissingCaptionJob) return res.status(503).json({ ok: false, error: 'Chat intelligence not initialized' });
            const streamer = normalizeChannel((req.body || {}).streamer);
            if (!guardOwnerApi(req, res, streamer)) return;
            const repo = llmRepo();
            const missing = (repo?.listClips ? repo.listClips({ limit: 300, channel: streamer, caption: 'missing' }) : [])
                .map((c: any) => String(c.clip_id || '')).filter(Boolean);
            if (!missing.length) return res.status(400).json({ ok: false, error: 'No clips need a caption right now.' });
            const out = await im.startMissingCaptionJob(missing.slice(0, 50));
            if (!out.ok) return res.status(400).json({ ok: false, error: out?.error || 'could not start caption job.' });
            res.status(202).json({ ok: true, jobId: out.jobId, total: missing.slice(0, 50).length });
        } catch (error: any) { res.status(500).json({ ok: false, error: 'Caption job failed', details: error.message }); }
    });

    // Browse the streamer's own Twitch clips (live import picker).
    router.get('/api/tools/clips/browse', requireApi, async (req, res) => {
        try {
            const streamer = normalizeChannel(req.query.streamer);
            if (!guardOwnerApi(req, res, streamer)) return;
            const days = Math.min(90, Math.max(1, Math.floor(Number(req.query.days) || 30)));
            const users = await twitch.getUsers([streamer]).catch(() => []);
            const user = (users || [])[0];
            if (!user || !String(user.id || '')) return res.status(404).json({ ok: false, error: `Couldn't find @${streamer} on Twitch.` });
            const startedAt = new Date(Date.now() - days * 86400000).toISOString();
            const endedAt = new Date().toISOString();
            const fetched = await twitch.getClips(String(user.id), { first: 100, startedAt, endedAt, maxTotal: 100 }).catch(() => []);
            const sorted = (fetched || []).sort((a: any, b: any) => new Date(String(b?.created_at || '')).getTime() - new Date(String(a?.created_at || '')).getTime());
            const repo = llmRepo();
            const list = sorted.map((c: any) => ({
                clipId: String(c.id || ''),
                title: String(c.title || '(untitled clip)').slice(0, 300),
                url: String(c.url || ''),
                thumbnail: String(c.thumbnail_url || ''),
                creator: String(c.creator_name || c.broadcaster_name || '').trim() || null,
                views: Number(c.view_count) || 0,
                clippedAt: String(c.created_at || ''),
                inLibrary: repo?.clipExists ? Boolean(repo.clipExists(String(c.id || ''))) : false,
            }));
            res.json({ ok: true, streamer, total: list.length, clips: list });
        } catch (error: any) {
            res.status(500).json({ ok: false, error: error?.message || 'Could not load clips.' });
        }
    });

    router.post('/api/tools/clips/import', requireApi, async (req, res) => {
        try {
            const repo = llmRepo();
            if (!repo?.upsertClip) return res.status(503).json({ ok: false, error: 'Clip library not initialized.' });
            const streamer = normalizeChannel((req.body || {}).streamer);
            if (!guardOwnerApi(req, res, streamer)) return;
            const clipId = String((req.body || {}).clipId || '');
            if (!clipId) return res.status(400).json({ ok: false, error: 'clipId is required.' });
            const users = await twitch.getUsers([streamer]).catch(() => []);
            const user = (users || [])[0];
            if (!user || !String(user.id || '')) return res.status(404).json({ ok: false, error: `Couldn't find @${streamer} on Twitch.` });
            const clips = await twitch.getClipsById([clipId]).catch(() => []);
            const clip = (clips || [])[0];
            if (!clip || !String(clip.id || '')) return res.status(404).json({ ok: false, error: 'That clip no longer exists on Twitch.' });
            if (String(clip.broadcaster_id || '') !== String(user.id || '')) {
                return res.status(400).json({ ok: false, error: `That clip doesn't belong to @${streamer} — not importing.` });
            }
            repo.upsertClip({
                clip_id: clipId,
                channel: streamer,
                title: String(clip.title || '').trim() || null,
                url: String(clip.url || '').trim() || null,
                thumbnail: String(clip.thumbnail_url || '').trim() || null,
                creator: String(clip.creator_name || clip.broadcaster_name || '').trim() || null,
                views: Number(clip.view_count) || 0,
                clippedAt: String(clip.created_at || '') || null,
            });
            Logger.info('Tools', `Clip imported | Context: { user: ${(req as any).user?.id}, streamer: ${streamer}, clip: ${clipId} }`);
            res.json({ ok: true, clipId, inLibrary: true });
        } catch (error: any) { res.status(500).json({ ok: false, error: error?.message || 'Could not import the clip.' }); }
    });

    router.get('/api/tools/llm/jobs/:runId', requireApi, (req, res) => {
        try {
            const im = chatIntel();
            const job = (im?.getJob ? im.getJob(String(req.params.runId || '')) : null) || null;
            if (!job) return res.status(404).json({ error: 'job not found', job: null });
            res.json({ ok: true, job });
        } catch (error: any) { res.status(500).json({ ok: false, error: error?.message || String(error) }); }
    });

    // ======================================================================
    // Moments (own VOD cuts via Scribe)
    // ======================================================================

    router.get('/tools/:streamer/moments', requirePage, async (req, res) => {
        const streamer = normalizeChannel(req.params.streamer);
        if (!guardOwnerPage(req, res, streamer)) return;
        const repo = llmRepo();
        const sc = scribe();
        const health = await sc.healthz().catch(() => null);
        const filterRaw = String(req.query.filter || '');
        const filter = ['needs', 'transcribed', 'quiet', 'ready'].includes(filterRaw) ? filterRaw : 'all';
        const sortViews = String(req.query.sort || '') === 'views';
        const all = (repo?.listInternalClips ? repo.listInternalClips({ channel: streamer, limit: 300 }) : []) as Array<Record<string, any>>;
        const clips = (repo?.listInternalClips ? repo.listInternalClips({ channel: streamer, limit: 120, transcriptState: filter === 'all' ? null : (filter as any) }) || [] : []) as Array<Record<string, any>>;
        // Reconcile rows with a live Scribe job (cheap, bounded) — no crew-card posts.
        for (const row of clips) {
            const st = String(row.status || '');
            if (row.job_id && st !== 'completed' && st !== 'failed' && st !== 'cancelled') {
                await reconcileScribeJob(sc, repo, row).catch(() => null);
            }
        }
        const stats = {
            total: all.length,
            needs: all.filter((c) => !transcriptSegs(c)).length,
            transcribed: all.filter((c) => transcriptSegs(c)).length,
            quiet: all.filter((c) => String(c.transcript || '') && !transcriptSegs(c)).length,
            ready: all.filter((c) => String(c.status) === 'completed' && transcriptSegs(c) && String(c.caption || '').trim()).length,
        };
        const displayClips = sortViews
            ? clips.slice().sort((a: any, b: any) =>
                ((Number(b.views) || 0) - (Number(a.views) || 0)) ||
                (new Date(String(b.created_at || '')).getTime() - new Date(String(a.created_at || '')).getTime()))
            : clips;
        res.render('tools/moments', {
            env: getEnv(),
            bodyAttrs: ' data-loaded="true" data-route="tools-moments"',
            pageTitle: `Moments · @${streamer} | Streamer Tools`,
            ...umamiLocals(),
            csrf: csrfTokenFor(req),
            streamer,
            apiBase: '/api/tools',
            clips: displayClips,
            clipsFilter: filter,
            clipsStats: stats,
            scribe: {
                configured: sc.isConfigured(),
                whisperReady: Boolean(health?.whisper_ready),
                copypartyEnabled: Boolean(health?.copyparty_enabled),
            },
            sortViews,
        });
    });

    const transcriptSegs = (c: any) => {
        try {
            const o = JSON.parse(String(c?.transcript || '{}'));
            return Array.isArray(o?.segments) && o.segments.length;
        } catch { return false; }
    };

    // The dedicated cutter — reused from the Warden page, wired to the tools API.
    router.get('/tools/:streamer/moments/editor', requirePage, async (req, res) => {
        const streamer = normalizeChannel(req.params.streamer);
        if (!guardOwnerPage(req, res, streamer)) return;
        const sc = scribe();
        const health = await sc.healthz().catch(() => null);
        let start = Number(req.query.start);
        if (!Number.isFinite(start)) start = 30;
        start = Math.max(0, Math.floor(start));
        let dur = Number(req.query.dur);
        if (!Number.isFinite(dur)) dur = 30;
        dur = Math.max(5, Math.round(dur));
        const vid = String(req.query.vod || '').trim();

        let vod: any = null;
        let vodError: string | null = null;
        if (vid) {
            const vids = (await twitch?.getVideosById?.([vid]).catch(() => []) || []) as any[];
            const v = vids[0];
            if (!v) {
                vodError = 'VOD not found — it may be private, deleted, or sub-only';
            } else if (String(v?.user_login || '').toLowerCase() !== streamer) {
                vodError = `That VOD isn't from @${streamer}.`;
            } else {
                vod = mkVideo(v);
                const d = Number(vod.duration_s) || 0;
                if (d > 0) start = Math.min(start, Math.max(0, d - 5));
            }
        }
        const backUrl = `/tools/${encodeURIComponent(streamer)}/moments`;
        res.render('admin/moment-editor', {
            env: getEnv(), bodyAttrs: ' data-loaded="true" data-route="tools-moment-editor"',
            pageTitle: 'Cut a moment | Streamer Tools',
            ...umamiLocals(),
            channel: streamer,
            host: String(req.get('host') || ''),
            scribe: { configured: sc.isConfigured(), whisperReady: Boolean(health?.whisper_ready), copypartyEnabled: Boolean(health?.copyparty_enabled) },
            vod,
            vodError,
            start,
            dur,
            backUrl,
            apiBase: '/api/tools',
            toolsMode: true,
            momentsUrl: `/tools/${encodeURIComponent(streamer)}/moments`,
        });
    });

    const mkVideo = (v: any) => ({
        id: String(v?.id || ''),
        title: String(v?.title || '(untitled)'),
        duration_s: parseTwitchDuration(v?.duration),
        duration_label: String(v?.duration || ''),
        created_at: v?.published_at || v?.created_at || null,
        url: v?.url || null,
        thumbnail: v?.thumbnail_url || null,
        kind: String(v?.type || 'archive'),
    });

    const submitCut = async (req: Request, res: Response, base: { channel: string; vodId: string } | null) => {
        const repo = llmRepo();
        const sc = scribe();
        if (!sc.isConfigured()) return res.status(503).json({ ok: false, error: 'Scribe is not configured (SCRIBE_URL / SCRIBE_API_KEY in .env)' });
        const num = (v: any) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
        const start = num((req.body || {}).start);
        let end = num((req.body || {}).end);
        const quality = String((req.body || {}).quality || '720p');
        const precise = Boolean((req.body || {}).precise);
        const title = String((req.body || {}).title || '').trim().slice(0, 120) || null;
        const channel = base ? base.channel : normalizeChannel((req.body || {}).channel);
        const vodId = base ? base.vodId : String((req.body || {}).vodId || '').trim();
        if (!guardOwnerApi(req, res, channel)) return;
        if (!channel || !vodId) return res.status(400).json({ ok: false, error: 'channel and vodId are required' });
        if (start == null || end == null || end <= start) return res.status(400).json({ ok: false, error: 'Need a valid start < end (seconds)' });
        if (end - start > 15 * 60) end = start + 15 * 60;
        // The cut is only permitted when the VOD really belongs to the caller's
        // channel (hardening beyond the admin surface).
        const vids = (await twitch?.getVideosById?.([vodId]).catch(() => []) || []) as any[];
        const v = vids[0];
        if (!v) return res.status(400).json({ ok: false, error: 'That VOD is no longer available.' });
        if (String(v?.user_login || '').toLowerCase() !== channel) {
            Logger.info('Tools', `Refused cut on foreign VOD | Context: { user: ${(req as any).user?.id}, streamer: ${channel}, vod: ${vodId} }`);
            return res.status(403).json({ ok: false, error: `That VOD isn't from @${channel}.` });
        }
        const id = `ic_${Date.now()}_${rand8()}`;
        const uploadFolder = `${id}_${rand8()}`;
        const transcribe = !((req.body || {}).transcribe === false || (req.body || {}).transcribe === 'false');
        repo?.upsertInternalClip({
            id, channel, vodId, vodUrl: `https://www.twitch.tv/videos/${vodId}`,
            startSeconds: start, endSeconds: end, durationSeconds: end - start,
            title, status: 'submitting', createdBy: `streamer:${(req as any).user?.id}`,
        });
        const sub = await sc.submitJob({
            url: `https://www.twitch.tv/videos/${vodId}`,
            start, end,
            media: 'video', quality, precise_cuts: precise,
            transcribe, poster: true,
            upload: true,
            upload_prefix: String(process.env.SCRIBE_UPLOAD_PREFIX || 'Dev').replace(/^\/+|\/+$/g, '') || 'Dev',
            upload_folder: uploadFolder,
            idempotency_key: id,
            metadata: { internal_clip_id: id },
        });
        if (!sub.ok || !sub.job?.id) {
            repo?.upsertInternalClip({ id, channel, status: 'failed', error: String(sub.error || 'submit failed').slice(0, 300) });
            return res.status(sub.conflict ? 409 : 502).json({ ok: false, id, conflict: Boolean(sub.conflict), error: String(sub.error || 'submit failed') });
        }
        repo?.upsertInternalClip({ id, channel, jobId: sub.job.id, status: 'queued' });
        res.status(202).json({ ok: true, id, jobId: sub.job.id });
    };

    router.post('/api/tools/vod-clips', requireApi, (req, res) => submitCut(req, res, null));

    router.post('/api/tools/vod-clips/:id/recut', requireApi, (req, res) => {
        const row = requireMoment(req, res, String(req.params.id || ''));
        if (!row) return;
        return submitCut(req, res, { channel: normalizeChannel(row.channel), vodId: String(row.vod_id) });
    });

    router.post('/api/tools/vod-clips/:id/cancel', requireApi, async (req, res) => {
        const row = requireMoment(req, res, String(req.params.id || ''));
        if (!row) return;
        if (!row.job_id) return res.json({ ok: true, cancelled: false });
        const ok = await scribe().cancelJob(String(row.job_id)).catch(() => false);
        llmRepo()?.upsertInternalClip({ id: String(row.id), channel: String(row.channel), status: 'cancelled' });
        res.json({ ok, cancelled: ok });
    });

    router.delete('/api/tools/vod-clips/:id', requireApi, async (req, res) => {
        const repo = llmRepo();
        const row = requireMoment(req, res, String(req.params.id || ''));
        if (!row) return;
        let remoteDeleted = false;
        if (row.job_id) await scribe().deleteJob(String(row.job_id)).catch(() => false);
        if (row && Number(row.public_visible) === 1 && row.folder_url) {
            remoteDeleted = await tryDeleteCopypartyFolder(String(row.folder_url));
        }
        const removed = repo?.deleteInternalClip(String(row.id)) || false;
        Logger.info('Tools', `Moment deleted | Context: { user: ${(req as any).user?.id}, moment: ${String(row.id)}, remoteDeleted: ${remoteDeleted} }`);
        res.json({ ok: removed, remoteDeleted });
    });

    router.post('/api/tools/vod-clips/:id/public', requireApi, (req, res) => {
        const repo = llmRepo();
        const row = requireMoment(req, res, String(req.params.id || ''));
        if (!row) return;
        if (!row.video_url) return res.status(400).json({ ok: false, error: 'no video yet — wait for the cut to finish' });
        const visible = (req.body?.value === true) || String(req.body?.value) === '1'
            || (req.body?.visible === true) || String(req.body?.visible) === '1';
        const ok = repo?.setInternalClipPublic(String(row.id), visible) || false;
        Logger.info('Tools', `Moment public toggle | Context: { user: ${(req as any).user?.id}, moment: ${String(row.id)}, visible: ${visible ? 1 : 0} }`);
        return res.json({
            ok,
            visible,
            url: visible && ok ? `${String(process.env.BASE_URL || '').replace(/\/+$/, '')}/moment/${encodeURIComponent(String(row.id))}` : null,
        });
    });

    router.post('/api/tools/vod-clips/:id/edit', requireApi, (req, res) => {
        const repo = llmRepo();
        const row = requireMoment(req, res, String(req.params.id || ''));
        if (!row) return;
        const body = (req.body || {}) as any;
        const updated = repo?.updateInternalClipEditable(String(row.id), {
            title: body.title !== undefined ? String(body.title) : undefined,
            caption: body.caption !== undefined ? String(body.caption) : undefined,
            captionDesc: body.captionDesc !== undefined ? String(body.captionDesc) : undefined,
        }) || null;
        if (!updated) return res.status(404).json({ ok: false, error: 'internal clip not found' });
        return res.json({ ok: true, row: updated });
    });

    router.post('/api/tools/vod-clips/:id/caption', requireApi, async (req, res) => {
        const row = requireMoment(req, res, String(req.params.id || ''));
        if (!row) return;
        const ci = chatIntel();
        if (!ci?.internalClipCaption) return res.status(503).json({ ok: false, error: 'Chat intelligence not initialized' });
        const hint = String((req.body || {}).hint || '').trim() || undefined;
        const out = await ci.internalClipCaption(String(row.id), hint);
        if (!out.ok) return res.status(400).json(out);
        return res.json(out);
    });

    router.post('/api/tools/vod-clips/:id/retranscribe', requireApi, async (req, res) => {
        const row = requireMoment(req, res, String(req.params.id || ''));
        if (!row) return;
        const out = await retranscribeInternalClip(scribe(), llmRepo(), row)
            .catch((err: any) => ({ ok: false, error: String(err?.message || err).slice(0, 300) }));
        return out.ok ? res.json(out) : res.status(400).json(out);
    });

    router.post('/api/tools/vod-clips/:id/transcript', requireApi, (req, res) => {
        const repo = llmRepo();
        const row = requireMoment(req, res, String(req.params.id || ''));
        if (!row) return;
        const lines = Array.isArray((req.body || {}).lines) ? (req.body as any).lines.map(String) : [];
        let language: string | null = null;
        try { const cur = JSON.parse(String(row.transcript || '{}')); language = cur?.language || null; } catch { /* keep null */ }
        const segments = transcriptLinesToSegments(lines);
        const ok = repo?.setInternalClipTranscript(String(row.id), JSON.stringify({ language, duration: null, segments }));
        return res.json({ ok: Boolean(ok), segments: segments.length });
    });

    // Cut-here resolver (chat timestamp → VOD window), scoped to the caller's own channel.
    router.get('/api/tools/vod-clips/vod-at', requireApi, async (req, res) => {
        const channel = normalizeChannel(req.query.channel);
        if (!guardOwnerApi(req, res, channel)) return;
        const atRaw = String(req.query.at || '').trim();
        if (!channel || !atRaw) return res.status(400).json({ ok: false, error: 'channel and at are required' });
        let atMs = Number(atRaw);
        if (!Number.isFinite(atMs)) {
            const d = new Date(atRaw);
            atMs = Number.isNaN(d.getTime()) ? NaN : d.getTime();
        }
        if (!Number.isFinite(atMs)) return res.status(400).json({ ok: false, error: 'at must be epoch ms or an ISO timestamp' });
        try {
            const out = await findVodAt(channel, atMs);
            if (!out.ok) return res.json(out);
            return res.json({ ok: true, channel, vod: out.vod, startSeconds: out.startSeconds });
        } catch (e: any) {
            res.status(500).json({ ok: false, error: 'could not resolve a VOD for that time', details: e?.message });
        }
    });

    // Job status for the moment editor (Scribe progress) — scoped to owner.
    router.get('/api/tools/vod-clips/jobs/:id', requireApi, async (req, res) => {
        const repo = llmRepo();
        const row = requireMoment(req, res, String(req.params.id || ''));
        if (!row) return;
        await reconcileScribeJob(scribe(), repo, row).catch(() => null);
        const fresh = repo?.getInternalClip(String(row.id)) || row;
        const job = fresh?.job_id ? await scribe().getJob(String(fresh.job_id)).catch(() => null) : null;
        const st = statusStyle(String(fresh.status || ''));
        return res.json({ ok: true, row: fresh, job, pillColor: st.color, pillLabel: st.label });
    });

    // Moment edit page — the shared Warden template, wired to the scoped API.
    router.get('/tools/:streamer/moments/:id', requirePage, async (req, res) => {
        const streamer = normalizeChannel(req.params.streamer);
        if (!guardOwnerPage(req, res, streamer)) return;
        const repo = llmRepo();
        const row = repo?.getInternalClip ? repo.getInternalClip(String(req.params.id || '')) : null;
        if (!row || normalizeChannel(row.channel) !== streamer) {
            return res.status(404).render('message', {
                title: 'Moment not found', description: 'No such moment on this page.',
                body: `That moment isn't on @${streamer}'s page. <a href="/tools/${encodeURIComponent(streamer)}/moments">Back to moments</a>`,
                env: getEnv(), ...umamiLocals(), bodyAttrs: '',
            });
        }
        await reconcileScribeJob(scribe(), repo, row).catch(() => null);
        const cur = repo?.getInternalClip ? (repo.getInternalClip(String(row.id || '')) || row) : row;

        let chatLines: Array<{ u: string; m: string }> = [];
        try {
            const sn = JSON.parse(String(cur.chat_snippet || '[]'));
            if (Array.isArray(sn)) chatLines = sn.slice(0, 30).map((x: any) => ({ u: String(x?.u || ''), m: String(x?.m || '') }));
        } catch { /* none */ }
        let transcriptLines: Array<{ stamp: string; text: string }> = [];
        try {
            const tr = JSON.parse(String(cur.transcript || '{}'));
            if (Array.isArray(tr.segments)) {
                transcriptLines = tr.segments
                    .map((s: any) => {
                        const text = String(s?.text || '').trim();
                        if (!text) return null;
                        const t = Math.max(0, Math.floor(Number(s?.start) || 0));
                        const h = Math.floor(t / 3600), mm = Math.floor((t % 3600) / 60), x = t % 60;
                        const p = (n: number) => String(n).padStart(2, '0');
                        return { stamp: h ? `${h}:${p(mm)}:${p(x)}` : `${p(mm)}:${p(x)}`, text };
                    })
                    .filter(Boolean) as Array<{ stamp: string; text: string }>;
            }
        } catch { /* none */ }

        const capLen = String(cur.caption || '').length;
        const descLen = String(cur.caption_desc || '').length;
        const trLen = transcriptLines.map((l) => `[${l.stamp}] ${l.text}`).join('\n').length;
        const rowsFor = (len: number, min: number, max: number) => Math.min(max, Math.max(min, Math.ceil(len / 62)));

        const secs = Math.max(0, Math.floor(Number(cur.start_seconds) || 0));
        const hh = Math.floor(secs / 3600), mm2 = Math.floor((secs % 3600) / 60), ss = secs % 60;
        const watchAt = cur.vod_id
            ? { url: `https://www.twitch.tv/videos/${encodeURIComponent(String(cur.vod_id))}?t=${hh}h${mm2}m${ss}s` }
            : null;

        res.render('admin/moment-edit', {
            env: getEnv(), bodyAttrs: ' data-loaded="true" data-route="tools-moment-edit"',
            pageTitle: 'Edit Moment | Streamer Tools',
            ...umamiLocals(),
            m: cur,
            momentId: String(cur.id || ''),
            channel: streamer,
            chatLines,
            transcriptLines,
            captionRows: rowsFor(capLen, 2, 10),
            descRows: rowsFor(descLen, 3, 14),
            transcriptRows: rowsFor(trLen, 5, 18),
            publicPermalink: cur.id ? `${String(process.env.BASE_URL || '').replace(/\/+$/, '')}/moment/${encodeURIComponent(String(cur.id))}` : null,
            twitchUrl: `https://www.twitch.tv/${encodeURIComponent(streamer)}`,
            watchAt,
            backUrl: `/tools/${encodeURIComponent(streamer)}/moments`,
            apiBase: '/api/tools',
            toolsMode: true,
        });
    });

    // ======================================================================
    // Chat (read-only page, single channel)
    // ======================================================================

    router.get('/tools/:streamer/chat', requirePage, async (req, res) => {
        const streamer = normalizeChannel(req.params.streamer);
        if (!guardOwnerPage(req, res, streamer)) return;
        const before = req.query.before ? Number(req.query.before) : null;
        const limit = 50;
        const messages = streamer
            ? await stateRepo.getChatMessages({ channel: streamer, limit, beforeRowId: before, q: null }).catch(() => [])
            : [];
        res.render('admin/chat-history', {
            env: getEnv(),
            active: 'tools',
            pageTitle: `Chat · @${streamer} | Streamer Tools`,
            ...umamiLocals(),
            bodyAttrs: ' data-loaded="true" data-route="tools-chat"',
            toolsMode: true,
            streamer,
            chatChannels: [streamer],
            channel: streamer,
            q: '',
            messages,
            nextBefore: messages.length === limit ? messages[messages.length - 1].id : null,
            hasBefore: Boolean(before),
            // Point the "✂ cut here" flow at the scoped tools resolver + editor.
            adminChatApiBase: '/api/tools',
            adminChatOpen: `/tools/${encodeURIComponent(streamer)}/moments/editor`,
        });
    });

    // ---------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------

    async function findVodAt(channel: string, atMs: number): Promise<{ ok: boolean; vod?: any; startSeconds?: number; error?: string }> {
        const users = (await twitch?.getUsers?.([channel]).catch(() => []) || []) as any[];
        const uid = users[0]?.id;
        if (!uid) return { ok: false, error: `No Twitch channel for "${channel}"` };
        const seen = new Map<string, any>();
        let cursor: string | null = null;
        for (let page = 0; page < 4; page += 1) {
            const data: any = (await twitch?.getVideos?.(uid, { first: 25, cursor }).catch(() => ({}))) || {};
            const videos: any[] = data.videos || [];
            const nextCursor: string | null = data.cursor || null;
            for (const v of videos) if (v?.id && !seen.has(String(v.id))) seen.set(String(v.id), v);
            cursor = nextCursor;
            if (!cursor) break;
        }
        const videos = [...seen.values()].map(mkVideo);
        const match = (videos || []).find((v: any) => {
            if (!v?.created_at) return false;
            const start = new Date(String(v.created_at)).getTime();
            if (!Number.isFinite(start)) return false;
            return atMs >= start && atMs <= start + (Number(v.duration_s) || 0) * 1000;
        });
        if (!match) {
            return {
                ok: false,
                error: `No Twitch VOD covers @${channel} at ${new Date(atMs).toISOString()} — outside archive retention, private, or between streams`,
            };
        }
        const startMs = new Date(String(match.created_at)).getTime();
        const startSeconds = Math.max(0, Math.floor((atMs - startMs) / 1000));
        return { ok: true, vod: match, startSeconds };
    }

    async function tryDeleteCopypartyFolder(folderUrl: string): Promise<boolean> {
        const url = String(folderUrl || '').trim();
        if (!url) return false;
        const user = String(process.env.COPYPARTY_USERNAME || '').trim();
        const pw = String(process.env.COPYPARTY_PASSWORD || '').trim();
        if (!pw) return false;
        try {
            const r = await axios.delete(url, {
                headers: user ? { PW: pw, 'PW-USER': user } : { PW: pw },
                timeout: 15000,
                validateStatus: () => true,
            });
            return r.status >= 200 && r.status < 300;
        } catch {
            return false;
        }
    }

    return router;
}
