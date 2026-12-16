import { Router } from 'express';
import axios from 'axios';
import { ScribeClient } from '../services/scribe.client';
import { parseTwitchDuration } from '../utils/twitchTime';
import { reconcileScribeJob, maybePostInternalClipCard } from '../services/clip.studio.service';
import { retranscribeInternalClip, transcriptLinesToSegments } from '../services/clip.studio.service';

/**
 * Warden "VOD Clips" — cut internal (Washodo Friends) clips from a streamer's
 * VODs via the Scribe worker. The app owns the UX + metadata; Scribe cuts and
 * pushes the files to Copyparty; the DB keeps only permalinks.
 *
 * Warden-cookie auth (same as warden.routes): pages redirect to /warden-gate,
 * /api/admin/* returns 401 without the cookie. Both paths are already in the
 * API-key bypass list (/warden/ and /api/admin prefixes in server.ts).
 */

export interface VodClipsDeps { stateRepo: any; twitch: any; mainApp: any; }

const requireAuth = (fn: (req: any, res: any) => Promise<void> | void) =>
    (req: any, res: any) => {
        if (!req.cookies['warden_auth']) return res.redirect('/warden-gate');
        return fn(req, res);
    };

const rand8 = () => Math.random().toString(36).slice(2, 10);

function num(v: any): number | null {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

/** Turn a Scribe job status into a warden pill color + label. */
function statusStyle(status: string): { color: string; label: string } {
    switch (String(status || '')) {
        case 'completed': return { color: '#16a34a', label: 'ready' };
        case 'failed': return { color: '#b60076', label: 'error' };
        case 'cancelled': return { color: '#6b7280', label: 'cancelled' };
        case 'uploading': return { color: '#38bdf8', label: 'uploading' };
        default: return { color: '#f59e0b', label: status || 'queued' };
    }
}

/** In-memory progress for the "catch up on transcriptions" batch (mirrors the
 *  crawl/caption job maps): one sequential queue, polled by the page. */
interface TranscribeBatchJob {
    runId: string;
    status: 'running' | 'done';
    startedAt: number;
    updatedAt: number;
    total: number;
    done: number;
    transcribed: number;
    quiet: number;
    failed: Array<{ id: string, error: string }>;
    currentId: string | null;
}
const transcribeBatches = new Map<string, TranscribeBatchJob>();

async function startTranscribeBatch(ids: string[], llmRepo: any): Promise<{ ok: boolean, runId?: string, error?: string }> {
    if (!Array.isArray(ids) || !ids.length) return { ok: false, error: 'no clips to transcribe' };
    const sc = new ScribeClient();
    if (!sc.isConfigured()) return { ok: false, error: 'Scribe is not configured (SCRIBE_URL / SCRIBE_API_KEY)' };
    const runId = `tb_${Date.now()}_${rand8()}`;
    const job: TranscribeBatchJob = {
        runId, status: 'running', startedAt: Date.now(), updatedAt: Date.now(),
        total: ids.length, done: 0, transcribed: 0, quiet: 0, failed: [], currentId: null,
    };
    transcribeBatches.set(runId, job);
    (async () => {
        for (const id of ids) {
            job.currentId = id;
            job.updatedAt = Date.now();
            const row = llmRepo?.getInternalClip?.(id);
            if (!row) {
                job.failed.push({ id, error: 'clip not found' });
            } else {
                const out = await retranscribeInternalClip(sc, llmRepo, row)
                    .catch((err: any) => ({ ok: false as const, error: String(err?.message || err).slice(0, 200) }));
                if (out.ok) {
                    if (Number(out.segments) > 0) job.transcribed += 1;
                    else job.quiet += 1;
                } else {
                    job.failed.push({ id, error: String(out.error || 'transcribe failed').slice(0, 200) });
                }
            }
            job.done += 1;
            job.updatedAt = Date.now();
        }
        job.status = 'done';
        job.currentId = null;
        job.updatedAt = Date.now();
    })();
    return { ok: true, runId };
}

/** Human labels/enrichment for the view (non-secret). */
function scribeSummary(sc: ScribeClient, health: any): Record<string, any> {
    return {
        configured: sc.isConfigured(),
        url: sc.descriptor(),
        version: health?.version || null,
        whisperReady: Boolean(health?.whisper_ready),
        copypartyEnabled: Boolean(health?.copyparty_enabled),
        cookiesEnabled: Boolean(health?.cookies_enabled),
        ytdlpVersion: health?.ytdlp_version || null,
        uploadPrefix: String(process.env.SCRIBE_UPLOAD_PREFIX || 'Dev').replace(/^\/+|\/+$/g, '') || 'Dev',
    };
}

export function createVodClipsRouter(deps: VodClipsDeps): Router {
    const { stateRepo, twitch, mainApp } = deps;
    const router = Router();
    const llmRepo = () => (mainApp as any)?.llmRepo;
    const scribe = () => new ScribeClient();
    const getEnv = () => process.env.APP_ENV || 'development';

    // Umami pageview map for /moment/<id> paths. Non-critical + cached: the
    // Moments page must never wait on or fail from Umami.
    const umamiPageviewsCache: { at: number; map: Map<string, number> | null } = { at: 0, map: null };
    const UMAMI_CACHE_TTL = 5 * 60 * 1000;
    async function fetchUmamiMomentViews(main: any, websiteId: string): Promise<Map<string, number> | null> {
        const now = Date.now();
        if (umamiPageviewsCache.map && now - umamiPageviewsCache.at < UMAMI_CACHE_TTL) return umamiPageviewsCache.map;
        const client = main?.umamiAdminClient;
        if (!client?.getTopPageviewUrls) return null;
        try {
            const rows = await client.getTopPageviewUrls(String(websiteId));
            const map = new Map<string, number>();
            for (const r of rows || []) {
                const url = String(r?.url || '');
                if (!url.startsWith('/moment/')) continue;
                const id = url.slice('/moment/'.length).split(/[?#]/)[0];
                if (id) map.set(id, Number(r?.pageviews) || 0);
            }
            umamiPageviewsCache.at = now;
            umamiPageviewsCache.map = map;
            return map;
        } catch {
            // Unreachable/unauthorized Umami → treat as "no view data", not an error.
            umamiPageviewsCache.at = now;
            umamiPageviewsCache.map = null;
            return null;
        }
    }

    router.use('/api/admin/vod-clips', (req: any, res: any, next: any) => {
        if (req.cookies['warden_auth']) return next();
        return res.status(401).json({ error: 'Unauthorized' });
    });

    // ----- the page ----------------------------------------------------------

    // Detail / edit view for one moment (mirrors the clip edit page).
    router.get('/warden/vod-clips/:id', requireAuth(async (req, res) => {
        const repo = llmRepo();
        const row = repo?.getInternalClip(String(req.params.id || '')) || null;
        if (!row) return res.status(404).send('Moment not found.');
        await reconcileScribeJob(scribe(), repo, row).catch(() => null);
        const cur = repo?.getInternalClip(String(row.id || '')) || row;

        let chatLines: Array<{ u: string, m: string }> = [];
        try {
            const sn = JSON.parse(String(cur.chat_snippet || '[]'));
            if (Array.isArray(sn)) chatLines = sn.slice(0, 30).map((x: any) => ({ u: String(x?.u || ''), m: String(x?.m || '') }));
        } catch { /* none */ }
        let transcriptLines: Array<{ stamp: string, text: string }> = [];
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
                    .filter(Boolean) as Array<{ stamp: string, text: string }>;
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
            env: getEnv(), active: 'vod-clips', pageTitle: 'Edit Moment | Washodo Ward',
            m: cur,
            momentId: String(cur.id || ''),
            channel: String(cur.channel || '').replace(/^#/, '').toLowerCase(),
            chatLines,
            transcriptLines,
            captionRows: rowsFor(capLen, 2, 10),
            descRows: rowsFor(descLen, 3, 14),
            transcriptRows: rowsFor(trLen, 5, 18),
            publicPermalink: cur.id ? `${String(process.env.BASE_URL || '').replace(/\/+$/, '')}/moment/${encodeURIComponent(String(cur.id))}` : null,
            twitchUrl: cur.channel ? `https://www.twitch.tv/${encodeURIComponent(String(cur.channel).replace(/^#/, '').toLowerCase())}` : null,
            watchAt,
            backUrl: '/warden/vod-clips',
        });
    }));

    router.get('/warden/vod-clips', requireAuth(async (req, res) => {
        const repo = llmRepo();
        let streamers: Array<{ username: string }> = [];
        try {
            const rows = (await stateRepo?.getStreamers?.().catch(() => []) || []) as any[];
            streamers = (rows || []).map((r: any) => ({ username: String(r.username || '').replace(/^#/, '').toLowerCase() })).filter((s) => s.username);
        } catch { /* best-effort */ }

        const sc = scribe();
        const health = await sc.healthz().catch(() => null);
        const stats = (repo?.internalClipStats?.() || { total: 0, needs: 0, transcribed: 0, quiet: 0, ready: 0 }) as Record<string, number>;
        const filterRaw = String(req.query.filter || '');
        const filter = ['needs', 'transcribed', 'quiet', 'ready'].includes(filterRaw) ? filterRaw : 'all';
        const sortViews = String(req.query.sort || '') === 'views';
        const clips = (repo?.listInternalClips?.({ limit: 120, transcriptState: filter === 'all' ? null : (filter as any) }) || []) as Array<Record<string, any>>;
        // Reconcile any row that still has a live Scribe job (cheap, bounded).
        for (const row of clips) {
            const st = String(row.status || '');
            if (row.job_id && st !== 'completed' && st !== 'failed' && st !== 'cancelled') {
                await reconcileScribeJob(sc, repo, row).catch(() => null);
                if (String((row as any).status || '') === 'completed') {
                    const fresh = repo?.getInternalClip(String(row.id || '')) || row;
                    await maybePostInternalClipCard({ notifier: (mainApp as any)?.mattermostNotifier, llmRepo: repo, row: fresh }).catch(() => null);
                }
            }
        }

        // Umami pageviews per moment (non-critical; cached; never blocks the page).
        const main = mainApp as any;
        const umamiKey = Boolean(String(process.env.UMAMI_API_KEY || '').trim());
        const umamiWebsite = String(main?.umamiSettingsService?.getWebsiteId?.() || '');
        let viewsByMoment: Map<string, number> | null = null;
        if (umamiKey && umamiWebsite) {
            viewsByMoment = await fetchUmamiMomentViews(main, umamiWebsite).catch(() => null);
        }
        let totalViews = 0;
        let withViews = 0;
        let topTitle: string | null = null;
        let topViews = 0;
        const shown = clips.map((c: any) => {
            const views = viewsByMoment?.get(String(c.id || '')) ?? null;
            const v = Number(views) || 0;
            if (v > 0) {
                totalViews += v;
                withViews += 1;
                if (v > topViews) {
                    topViews = v;
                    topTitle = String(c?.title || c?.vod_title || c?.id || '');
                }
            }
            return { ...c, views };
        });
        const displayClips = sortViews
            ? shown.slice().sort((a: any, b: any) =>
                ((Number(b.views) || 0) - (Number(a.views) || 0)) ||
                (new Date(String(b.created_at || '')).getTime() - new Date(String(a.created_at || '')).getTime()))
            : shown;

        res.render('admin/vod-clips', {
            env: getEnv(),
            active: 'vod-clips',
            pageTitle: 'Moments | Washodo Ward',
            streamers,
            clips: displayClips,
            clipsFilter: filter,
            clipsStats: stats,
            scribe: scribeSummary(sc, health),
            sortViews,
            umamiViewsOk: viewsByMoment !== null,
            viewsStats: { total: totalViews, withViews, topTitle, topViews },
        });
    }));

    // ----- the dedicated cutter page -------------------------------------------

    // /warden/moment-editor?channel=X&vod=ID&start=S — the workspace as its own
    // page. VOD meta is resolved server-side so the page renders instantly; the
    // client builds the Twitch embed and owns the two-way time control.
    router.get('/warden/moment-editor', requireAuth(async (req, res) => {
        const sc = scribe();
        const health = await sc.healthz().catch(() => null);

        const channel = String(req.query.channel || '').replace(/^#/, '').trim().toLowerCase();
        let start = Number(req.query.start);
        if (!Number.isFinite(start)) start = 30;
        start = Math.max(0, Math.floor(start));
        const vid = String(req.query.vod || '').trim();

        let vod: any = null;
        let vodError: string | null = null;
        let effectiveChannel = channel;
        if (vid) {
            const vids = await twitch?.getVideosById?.([vid]).catch(() => []) || [];
            const v = vids[0];
            if (!v) {
                vodError = 'VOD not found — it may be private, deleted, or sub-only';
            } else {
                vod = mkVideo(v);
                if (!effectiveChannel) {
                    effectiveChannel = String(v?.user_login || '').toLowerCase();
                }
                const dur = Number(vod.duration_s) || 0;
                if (dur > 0) start = Math.min(start, Math.max(0, dur - 5));
            }
        }

        const backUrl = '/warden/vod-clips' + (effectiveChannel ? '?channel=' + encodeURIComponent(effectiveChannel) : '');
        res.render('admin/moment-editor', {
            env: getEnv(),
            active: 'vod-clips',
            pageTitle: 'Cut a moment | Washodo Ward',
            channel: effectiveChannel,
            host: String(req.get('host') || ''),
            scribe: scribeSummary(sc, health),
            vod,
            vodError,
            start,
            backUrl,
        });
    }));;

    // ----- VOD picker --------------------------------------------------------

    // ----- Twitch VOD lookups -------------------------------------------------

    // Shared shape for a VOD card (id, meta, window). Both the picker and the
    // "cut here from chat history" resolver use it.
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

    // Merged newest-first archive + highlight list for a channel. `opts`:
    //   - maxPages: how many archive pages (25 each) to walk (default 1; the
    //     "cut here" resolver walks more because chat spans up to 30 days),
    //   - stopWhen: early exit — a page whose newest video already satisfies
    //     this predicate means older pages can't match either (list is
    //     newest-first),
    //   - startCursor: where to begin (the picker's paging).
    async function listChannelVideos(channel: string, opts: { maxPages?: number; stopWhen?: (v: any) => boolean; startCursor?: string | null } = {}): Promise<{ videos: any[]; nextCursor: string | null; error?: string }> {
        const ch = String(channel || '').replace(/^#/, '').trim().toLowerCase();
        if (!ch) return { videos: [], nextCursor: null, error: 'channel is required' };
        const users = await twitch?.getUsers?.([ch]).catch(() => []) || [];
        const uid = users[0]?.id;
        if (!uid) return { videos: [], nextCursor: null, error: `No Twitch channel for "${ch}"` };
        const maxPages = Math.max(1, Math.min(6, Number(opts.maxPages) || 1));
        const seen = new Map<string, any>();
        let cursor: string | null = opts.startCursor || null;
        for (let page = 0; page < maxPages; page += 1) {
            const { videos: archive, cursor: next } = await twitch?.getVideos?.(uid, { first: 25, cursor }).catch(() => ({ videos: [], cursor: null })) || { videos: [], cursor: null };
            for (const v of archive || []) if (v?.id && !seen.has(String(v.id))) seen.set(String(v.id), v);
            cursor = next || null;
            if (!cursor) break;
            if (opts.stopWhen && (archive || []).some((v: any) => opts.stopWhen!(v) === true)) break;
        }
        // Highlights are Twitch's DURABLE videos (they never auto-expire), so
        // merge them in — without them the picker only shows what survived
        // the ~14–60 day archive retention. Archive paging stays on `cursor`.
        const { videos: highlights } = await twitch?.getVideos?.(uid, { first: 25, type: 'highlight' }).catch(() => ({ videos: [], cursor: null })) || { videos: [], cursor: null };
        for (const v of highlights || []) if (v?.id && !seen.has(String(v.id))) seen.set(String(v.id), v);
        const merged = [...seen.values()].sort(
            (a: any, b: any) => new Date(String(b.published_at || b.created_at || '')).getTime() - new Date(String(a.published_at || a.created_at || '')).getTime()
        );
        return { videos: merged.map(mkVideo), nextCursor: cursor };
    }

    router.get('/api/admin/vod-clips/vods', requireAuth(async (req, res) => {
        const channel = String(req.query.channel || '').replace(/^#/, '').trim().toLowerCase();
        if (!channel) return res.status(400).json({ ok: false, error: 'channel is required' });
        const cursor = String(req.query.cursor || '').trim() || null;
        const { videos, nextCursor, error } = await listChannelVideos(channel, { maxPages: 1, startCursor: cursor });
        if (error) return res.json({ ok: true, videos: [], cursor: null, error });
        res.json({ ok: true, videos, cursor: nextCursor });
    }));

    // ----- capture-by-link resolution ----------------------------------------

    // Resolve a twitch.tv/videos/<id> link (from the "Capture a moment" box) to
    // a channel + VOD meta so the workspace opens pre-loaded.
    router.get('/api/admin/vod-clips/resolve', requireAuth(async (req, res) => {
        const vid = String(req.query.id || '').trim();
        if (!vid) return res.status(400).json({ ok: false, error: 'id is required' });
        const vids = await twitch?.getVideosById?.([vid]).catch(() => []) || [];
        const v = vids[0];
        if (!v) return res.status(404).json({ ok: false, error: 'VOD not found — it may be private, deleted, or sub-only' });
        res.json({ ok: true, channel: String(v.user_login || '').toLowerCase(), vod: mkVideo(v) });
    }));

    // Find the VOD whose stream window contains a wall-clock instant — the
    // "✂️ cut here" resolver for chat history. A message's tmi_sent_ts lands
    // inside exactly one archive/highlight; we return the newest match and the
    // offset from its start in seconds.
    router.get('/api/admin/vod-clips/vod-at', requireAuth(async (req, res) => {
        const channel = String(req.query.channel || '').replace(/^#/, '').trim().toLowerCase();
        const atRaw = String(req.query.at || '').trim();
        if (!channel || !atRaw) return res.status(400).json({ ok: false, error: 'channel and at are required' });
        let atMs = Number(atRaw);
        if (!Number.isFinite(atMs)) {
            const d = new Date(atRaw);
            atMs = Number.isNaN(d.getTime()) ? NaN : d.getTime();
        }
        if (!Number.isFinite(atMs)) return res.status(400).json({ ok: false, error: 'at must be epoch ms or an ISO timestamp' });
        try {
            // Walk a few archive pages (chat retention is ~30 days, archives can
            // be sparse); stop once even the newest video on a page already ENDED
            // before `at` — older pages can't cover it either.
            const { videos, error } = await listChannelVideos(channel, {
                maxPages: 4,
                stopWhen: (v: any) => {
                    const start = new Date(String(v?.published_at || v?.created_at || '')).getTime();
                    return Number.isFinite(start) && (start + parseTwitchDuration(v?.duration) * 1000) < atMs;
                },
            });
            if (error) return res.json({ ok: false, channel, error });
            const match = (videos || []).find((v: any) => {
                if (!v?.created_at) return false;
                const start = new Date(String(v.created_at)).getTime();
                if (!Number.isFinite(start)) return false;
                return atMs >= start && atMs <= start + (Number(v.duration_s) || 0) * 1000;
            });
            if (!match) {
                return res.json({
                    ok: false,
                    channel,
                    error: `No Twitch VOD covers @${channel} at ${new Date(atMs).toISOString()} — outside archive retention, private, or between streams`,
                });
            }
            const startMs = new Date(String(match.created_at)).getTime();
            const startSeconds = Math.max(0, Math.floor((atMs - startMs) / 1000));
            res.json({ ok: true, channel, vod: match, startSeconds });
        } catch (e: any) {
            res.status(500).json({ ok: false, error: 'could not resolve a VOD for that time', details: e?.message });
        }
    }));

    // "Know before you cut": how many captured chat messages fall inside the
    // window's wall-clock range, plus the channel's capture coverage span so a
    // zero count honestly says "before capture began / captured but quiet".
    router.get('/api/admin/vod-clips/chat-check', requireAuth(async (req, res) => {
        const channel = String(req.query.channel || '').replace(/^#/, '').trim().toLowerCase();
        const from = new Date(String(req.query.from || '')).getTime();
        const to = new Date(String(req.query.to || '')).getTime();
        if (!channel || !Number.isFinite(from) || !Number.isFinite(to) || to < from) {
            return res.status(400).json({ ok: false, error: 'channel, from and to (ISO) are required, to >= from' });
        }
        const repo = llmRepo();
        if (!repo?.countMessagesBetween) return res.status(500).json({ ok: false, error: 'repo not ready' });
        try {
            const count = repo.countMessagesBetween(channel, new Date(from).toISOString(), new Date(to).toISOString());
            const capture = repo.chatCaptureSpan?.(channel) || null;
            res.json({ ok: true, channel, from, to, count, capture });
        } catch (e: any) {
            res.status(500).json({ ok: false, error: 'chat check failed', details: e?.message });
        }
    }));

    // ----- create / recut ----------------------------------------------------

    async function submitCut(req: any, res: any, base: { channel: string; vodId: string } | null): Promise<void> {
        const repo = llmRepo();
        const sc = scribe();
        if (!sc.isConfigured()) return res.status(503).json({ ok: false, error: 'Scribe is not configured (SCRIBE_URL / SCRIBE_API_KEY in .env)' });

        const start = num(req.body?.start);
        const end = num(req.body?.end);
        const quality = String(req.body?.quality || '720p');
        const precise = Boolean(req.body?.precise);
        const title = String(req.body?.title || '').trim().slice(0, 120) || null;

        const channel = base ? base.channel : String(req.body?.channel || '').replace(/^#/, '').trim().toLowerCase();
        const vodId = base ? base.vodId : String(req.body?.vodId || '').trim();
        if (!channel || !vodId) return res.status(400).json({ ok: false, error: 'channel and vodId are required' });
        if (start == null || end == null || end <= start) return res.status(400).json({ ok: false, error: 'Need a valid start < end (seconds)' });

        const id = `ic_${Date.now()}_${rand8()}`;
        const uploadFolder = `${id}_${rand8()}`;
        const transcribe = !(req.body?.transcribe === false || req.body?.transcribe === 'false');
        repo?.upsertInternalClip({
            id, channel, vodId, vodUrl: `https://www.twitch.tv/videos/${vodId}`,
            startSeconds: start, endSeconds: end, durationSeconds: end - start,
            title, status: 'submitting', createdBy: 'warden',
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
        return res.status(202).json({ ok: true, id, jobId: sub.job.id });
    }

    router.post('/api/admin/vod-clips', requireAuth(async (req, res) => submitCut(req, res, null)));

    router.post('/api/admin/vod-clips/:id/recut', requireAuth(async (req, res) => {
        const repo = llmRepo();
        const row = repo?.getInternalClip(String(req.params.id || ''));
        if (!row) return res.status(404).json({ ok: false, error: 'internal clip not found' });
        return submitCut(req, res, { channel: String(row.channel), vodId: String(row.vod_id) });
    }));

    router.post('/api/admin/vod-clips/:id/cancel', requireAuth(async (req, res) => {
        const repo = llmRepo();
        const row = repo?.getInternalClip(String(req.params.id || ''));
        if (!row?.job_id) return res.json({ ok: true, cancelled: false });
        const ok = await scribe().cancelJob(String(row.job_id)).catch(() => false);
        repo?.upsertInternalClip({ id: String(row.id), channel: String(row.channel), status: 'cancelled' });
        return res.json({ ok, cancelled: ok });
    }));

    router.delete('/api/admin/vod-clips/:id', requireAuth(async (req, res) => {
        const repo = llmRepo();
        const row = repo?.getInternalClip(String(req.params.id || ''));
        let remoteDeleted = false;
        if (row?.job_id) await scribe().deleteJob(String(row.job_id)).catch(() => false);
        if (row && Number(row.public_visible) === 1 && row.folder_url) {
            // Published: also remove the Copyparty folder so the file doesn't stay
            // publicly reachable after the row is gone.
            remoteDeleted = await tryDeleteCopypartyFolder(String(row.folder_url));
        }
        const removed = repo?.deleteInternalClip(String(req.params.id || '')) || false;
        return res.json({ ok: removed, remoteDeleted });
    }));

    // Public /moments visibility toggle (the "show on public page" switch).
    router.post('/api/admin/vod-clips/:id/public', requireAuth(async (req, res) => {
        const repo = llmRepo();
        const row = repo?.getInternalClip(String(req.params.id || ''));
        if (!row) return res.status(404).json({ ok: false, error: 'internal clip not found' });
        if (!row.video_url) return res.status(400).json({ ok: false, error: 'no video yet — wait for the cut to finish' });
        const visible = (req.body?.value === true) || String(req.body?.value) === '1';
        const ok = repo?.setInternalClipPublic(String(row.id), visible) || false;
        return res.json({
            ok,
            visible,
            url: visible && ok ? `${String(process.env.BASE_URL || '').replace(/\/+$/, '')}/moment/${encodeURIComponent(String(row.id))}` : null,
        });
    }));

    // Manual caption/description edit (marks the row hand_reviewed, like clips).
    router.post('/api/admin/vod-clips/:id/edit', requireAuth(async (req, res) => {
        const repo = llmRepo();
        const body = (req.body || {}) as any;
        const updated = repo?.updateInternalClipEditable(String(req.params.id || ''), {
            title: body.title !== undefined ? String(body.title) : undefined,
            caption: body.caption !== undefined ? String(body.caption) : undefined,
            captionDesc: body.captionDesc !== undefined ? String(body.captionDesc) : undefined,
        }) || null;
        if (!updated) return res.status(404).json({ ok: false, error: 'internal clip not found' });
        return res.json({ ok: true, row: updated });
    }));

    // ----- progress / status -------------------------------------------------

    // Best-effort Copyparty folder deletion for published moments: the app's
    // row delete removes the DB row + Scribe job, but Copyparty files are a
    // separate server — those files would stay publicly reachable after the
    // moment is unpublished/deleted. Attempt a DELETE (PW header like uploads);
    // when the server refuses, report remoteDeleted:false so the operator knows
    // the file survives (the unguessable folder URL is still the only way in).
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

    router.get('/api/admin/vod-clips/jobs/:id', requireAuth(async (req, res) => {
        const repo = llmRepo();
        const row = repo?.getInternalClip(String(req.params.id || ''));
        if (!row) return res.status(404).json({ ok: false, error: 'internal clip not found' });
        await reconcileScribeJob(scribe(), repo, row).catch(() => null);
        const fresh = repo?.getInternalClip(String(req.params.id || '')) || row;
        await maybePostInternalClipCard({ notifier: (mainApp as any)?.mattermostNotifier, llmRepo: repo, row: fresh }).catch(() => null);
        const job = fresh?.job_id ? await scribe().getJob(String(fresh.job_id)).catch(() => null) : null;
        const st = statusStyle(String(fresh.status || ''));
        return res.json({ ok: true, row: fresh, job, pillColor: st.color, pillLabel: st.label });
    }));

    router.get('/api/admin/scribe/status', requireAuth(async (req, res) => {
        const sc = scribe();
        const health = await sc.healthz().catch(() => null);
        return res.json({ ok: true, ...scribeSummary(sc, health) });
    }));

    // LLM caption/description for an internal clip, grounded in its whisper
    // transcript + captured chat (the "✨ Add caption" button on the card).
    // Optional `hint` (operator guidance) is woven into the prompt, like the
    // clips re-caption-with-a-hint flow.
    router.post('/api/admin/vod-clips/:id/caption', requireAuth(async (req, res) => {
        const ci = (mainApp as any)?.chatIntelligence;
        if (!ci?.internalClipCaption) return res.status(503).json({ ok: false, error: 'Chat intelligence not initialized' });
        const hint = String((req.body || {}).hint || '').trim() || undefined;
        const out = await ci.internalClipCaption(String(req.params.id || ''), hint);
        if (!out.ok) return res.status(400).json(out);
        return res.json(out);
    }));

    // (Re-)transcribe on demand: a button on the card, exactly like the clips
    // page's re-caption — audio-only, overwrites the stored transcript.
    router.post('/api/admin/vod-clips/:id/retranscribe', requireAuth(async (req, res) => {
        const repo = llmRepo();
        const row = repo?.getInternalClip(String(req.params.id || ''));
        if (!row) return res.status(404).json({ ok: false, error: 'internal clip not found' });
        const out = await retranscribeInternalClip(scribe(), repo, row)
            .catch((err: any) => ({ ok: false, error: String(err?.message || err).slice(0, 300) }));
        return out.ok ? res.json(out) : res.status(400).json(out);
    }));

    // Manual transcript edit: save the editor's "[mm:ss] text" lines.
    router.post('/api/admin/vod-clips/:id/transcript', requireAuth(async (req, res) => {
        const repo = llmRepo();
        const row = repo?.getInternalClip(String(req.params.id || ''));
        if (!row) return res.status(404).json({ ok: false, error: 'internal clip not found' });
        const lines = Array.isArray((req.body || {}).lines) ? (req.body as any).lines.map(String) : [];
        let language: string | null = null;
        try {
            const cur = JSON.parse(String(row.transcript || '{}'));
            language = cur?.language || null;
        } catch { /* keep null */ }
        const segments = transcriptLinesToSegments(lines);
        const ok = repo?.setInternalClipTranscript(String(row.id), JSON.stringify({ language, duration: null, segments }));
        return res.json({ ok: Boolean(ok), segments: segments.length });
    }));

    // ----- catch-up: batch-transcribe everything missing / selected ----------

    router.post('/api/admin/vod-clips/transcribe-missing', requireAuth(async (req, res) => {
        const repo = llmRepo();
        const limit = Math.min(25, Math.max(1, Number((req.body || {}).limit) || 20));
        const rows = (repo?.listInternalClips?.({ limit: 200, transcriptState: 'needs' }) || []) as Array<Record<string, any>>;
        const ids = rows.filter((r) => String(r.status) === 'completed').slice(0, limit).map((r) => String(r.id));
        if (!ids.length) return res.json({ ok: false, error: 'no completed clips need a transcription' });
        const out = await startTranscribeBatch(ids, repo);
        if (!out.ok) return res.status(400).json(out);
        return res.status(202).json({ ok: true, runId: out.runId, total: ids.length });
    }));

    router.post('/api/admin/vod-clips/transcribe-batch', requireAuth(async (req, res) => {
        const repo = llmRepo();
        const ids = Array.isArray((req.body || {}).ids) ? ((req.body as any).ids || []).map(String).filter(Boolean) as string[] : [];
        const valid = ids.filter((id) => {
            const r = repo?.getInternalClip(id);
            return r && String(r.status) === 'completed';
        });
        if (!valid.length) return res.status(400).json({ ok: false, error: 'none of the selected clips are cut & ready' });
        const out = await startTranscribeBatch(valid.slice(0, 25), repo);
        if (!out.ok) return res.status(400).json(out);
        return res.status(202).json({ ok: true, runId: out.runId, total: valid.slice(0, 25).length });
    }));

    router.get('/api/admin/vod-clips/transcribe-batch/:runId', requireAuth(async (req, res) => {
        const job = transcribeBatches.get(String(req.params.runId || '')) || null;
        if (!job) return res.status(404).json({ ok: false, error: 'batch job not found' });
        return res.json({ ok: true, job });
    }));

    return router;
}
