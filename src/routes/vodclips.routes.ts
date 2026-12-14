import { Router } from 'express';
import { ScribeClient } from '../services/scribe.client';
import { parseTwitchDuration } from '../utils/twitchTime';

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

/**
 * Write-through reconcile: pull the live Scribe job for a row, persist status
 * transitions, and on first completion store the Copyparty permalinks + the
 * wall-clock/chat snapshot. Called on reads (page render + job poll) so no
 * background finisher is needed; Scribe's own retention is never referenced.
 */
async function reconcile(scribe: ScribeClient, llmRepo: any, row: Record<string, any>): Promise<void> {
    if (!row?.job_id) return;
    const job = await scribe.getJob(String(row.job_id));
    if (!job) return;
    const update: Record<string, string | number | null> = { id: String(row.id), channel: String(row.channel), jobId: String(row.job_id) };
    if (String(job.status || '') !== String(row.status || '')) update.status = String(job.status || '');
    if (typeof job.progress === 'number') update.progress = job.progress;
    if (job.status === 'failed') {
        update.errorCode = job.error_code || null;
        update.error = job.error || null;
    }
    if (job.status === 'completed') {
        const files = Array.isArray(job.result?.files) ? job.result.files : [];
        const video = files.find((f: any) => f.kind === 'video');
        const poster = files.find((f: any) => f.kind === 'image');
        if (!row.video_url) update.videoUrl = video?.remote_url || video?.url || null;
        if (!row.poster_url) update.posterUrl = poster?.remote_url || poster?.url || null;
        if (!row.folder_url) update.folderUrl = job.result?.upload?.folder_url || null;

        // Wall-clock anchor + chat context around the cut (once).
        if (!row.wall_clock_start && llmRepo?.listMessagesBetween) {
            const src = job.result?.source || {};
            const anchor = src.published_at || (src.timestamp ? new Date(Number(src.timestamp) * 1000).toISOString() : null);
            const startSec = Number(row.start_seconds) || 0;
            const endSec = Number(row.end_seconds) || startSec + 30;
            if (anchor) {
                const anchorMs = new Date(anchor).getTime();
                const fromMs = anchorMs + startSec * 1000;
                const toMs = anchorMs + endSec * 1000 + 60000; // include the moment's reaction
                const fromIso = new Date(fromMs).toISOString();
                const toIso = new Date(toMs).toISOString();
                const msgs = llmRepo.listMessagesBetween(String(row.channel), fromIso, toIso, 30);
                update.wallClockStart = fromIso;
                update.wallClockEnd = toIso;
                update.chatCount = msgs.length;
                update.chatSnippet = JSON.stringify(msgs.map((m: any) => ({
                    u: m.username, m: String(m.message || '').slice(0, 200), t: m.tmi_sent_ts,
                })));
            }
        }
    }
    const keys = Object.keys(update).filter((k) => k !== 'id' && k !== 'channel' && k !== 'jobId');
    if (keys.length) llmRepo.upsertInternalClip(update);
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

    router.use('/api/admin/vod-clips', (req: any, res: any, next: any) => {
        if (req.cookies['warden_auth']) return next();
        return res.status(401).json({ error: 'Unauthorized' });
    });

    // ----- the page ----------------------------------------------------------

    router.get('/warden/vod-clips', requireAuth(async (req, res) => {
        const repo = llmRepo();
        let streamers: Array<{ username: string }> = [];
        try {
            const rows = (await stateRepo?.getStreamers?.().catch(() => []) || []) as any[];
            streamers = (rows || []).map((r: any) => ({ username: String(r.username || '').replace(/^#/, '').toLowerCase() })).filter((s) => s.username);
        } catch { /* best-effort */ }

        const sc = scribe();
        const health = await sc.healthz().catch(() => null);
        const clips = (repo?.listInternalClips?.({ limit: 60 }) || []) as Array<Record<string, any>>;
        // Reconcile any row that still has a live Scribe job (cheap, bounded).
        for (const row of clips) {
            const st = String(row.status || '');
            if (row.job_id && st !== 'completed' && st !== 'failed' && st !== 'cancelled') {
                await reconcile(sc, repo, row).catch(() => null);
            }
        }
        res.render('admin/vod-clips', {
            env: getEnv(),
            active: 'vod-clips',
            pageTitle: 'VOD Clips | Washodo Ward',
            streamers,
            clips,
            scribe: scribeSummary(sc, health),
            host: String(req.get('host') || ''),
        });
    }));

    // ----- VOD picker --------------------------------------------------------

    router.get('/api/admin/vod-clips/vods', requireAuth(async (req, res) => {
        const channel = String(req.query.channel || '').replace(/^#/, '').trim().toLowerCase();
        const cursor = String(req.query.cursor || '').trim() || null;
        if (!channel) return res.status(400).json({ ok: false, error: 'channel is required' });
        const users = await twitch?.getUsers?.([channel]).catch(() => []) || [];
        const uid = users[0]?.id;
        if (!uid) return res.json({ ok: true, videos: [], cursor: null, error: `No Twitch channel for "${channel}"` });
        const { videos, cursor: nextCursor } = await twitch?.getVideos?.(uid, { first: 25, cursor }).catch(() => ({ videos: [], cursor: null })) || { videos: [], cursor: null };
        res.json({
            ok: true,
            videos: (videos || []).map((v: any) => ({
                id: String(v.id || ''),
                title: String(v.title || '(untitled)'),
                duration_s: parseTwitchDuration(v.duration),
                duration_label: String(v.duration || ''),
                created_at: v.published_at || v.created_at || null,
                url: v.url || null,
                thumbnail: v.thumbnail_url || null,
            })),
            cursor: nextCursor,
        });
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
        repo?.upsertInternalClip({
            id, channel, vodId, vodUrl: `https://www.twitch.tv/videos/${vodId}`,
            startSeconds: start, endSeconds: end, durationSeconds: end - start,
            title, status: 'submitting', createdBy: 'warden',
        });
        const sub = await sc.submitJob({
            url: `https://www.twitch.tv/videos/${vodId}`,
            start, end,
            media: 'video', quality, precise_cuts: precise,
            transcribe: false, poster: true,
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
        if (row?.job_id) await scribe().deleteJob(String(row.job_id)).catch(() => false);
        const removed = repo?.deleteInternalClip(String(req.params.id || '')) || false;
        return res.json({ ok: removed });
    }));

    // ----- progress / status -------------------------------------------------

    router.get('/api/admin/vod-clips/jobs/:id', requireAuth(async (req, res) => {
        const repo = llmRepo();
        const row = repo?.getInternalClip(String(req.params.id || ''));
        if (!row) return res.status(404).json({ ok: false, error: 'internal clip not found' });
        await reconcile(scribe(), repo, row).catch(() => null);
        const fresh = repo?.getInternalClip(String(req.params.id || '')) || row;
        const job = fresh?.job_id ? await scribe().getJob(String(fresh.job_id)).catch(() => null) : null;
        const st = statusStyle(String(fresh.status || ''));
        return res.json({ ok: true, row: fresh, job, pillColor: st.color, pillLabel: st.label });
    }));

    router.get('/api/admin/scribe/status', requireAuth(async (req, res) => {
        const sc = scribe();
        const health = await sc.healthz().catch(() => null);
        return res.json({ ok: true, ...scribeSummary(sc, health) });
    }));

    return router;
}
