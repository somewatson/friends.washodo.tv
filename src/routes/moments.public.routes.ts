import { Router } from 'express';
import { csrfMiddleware, ensureCsrfCookie, requireUserApi } from '../services/auth.middleware';
import { rateLimitAllow } from '../utils/rateLimit';
import { getMomentPageviews } from '../services/umami.service';

/**
 * Public "Moments" library — internal VOD clips the operator chose to publish.
 * Page shape + comment thread mirror the clip library (/clip): post-card,
 * pager, share link, comments (logged-in writers, public readers). The player
 * differs by design (inline Copyparty <video>, not a Twitch embed) and the
 * card leads with provenance ("cut from <stream> · window") + captured chat.
 * Only rows with public_visible = 1 are ever served.
 */

export function createMomentsPublicRouter(deps: { mainApp?: any }): Router {
    const router = Router();
    const llmRepo = () => (deps.mainApp as any)?.llmRepo;
    const userRepo = () => (deps.mainApp as any)?.userRepo;
    const getEnv = () => process.env.APP_ENV || 'development';
    const base = (): string => String(process.env.BASE_URL || 'https://friends.washodo.tv').replace(/\/+$/, '');
    const publicUser = (id: number) => (userRepo()?.getPublicUserById ? userRepo().getPublicUserById(Number(id)) : undefined);
    const umami = () => process.env.UMAMI_WEBSITE_ID || '';

    router.get('/moments', async (req, res) => {
        const channel = String((req.query || {}).channel || '').toLowerCase().replace(/^#/, '').slice(0, 40).trim();
        let moments = (llmRepo()?.listPublicMoments?.(200) || []) as Array<Record<string, any>>;
        if (channel) moments = moments.filter((m) => String(m.channel || '').toLowerCase() === channel);
        // Pageviews are a nice-to-have (Umami); missing data just means no pill.
        const main = deps.mainApp as any;
        const viewsMap = await getMomentPageviews(main?.umamiAdminClient, main?.umamiSettingsService?.getWebsiteId?.()).catch(() => null);
        const withViews = moments.map((m) => ({ ...m, views: viewsMap?.get(String(m.id || '')) ?? null }));
        res.render('moments', {
            env: getEnv(),
            title: 'Moments | Washodo Friends',
            description: 'Moments cut from the Washodo Friends crew’s streams — see what happened, and when chat reacted.',
            umamiWebsiteId: umami(),
            moments: withViews.slice(0, 60),
            channel,
        });
    });

    router.get('/moment/:id', async (req, res) => {
        const row = llmRepo()?.getInternalClip?.(String(req.params.id || '')) || null;
        if (!row || Number(row.public_visible) !== 1) {
            return res.status(404).redirect('/moments');
        }
        // Make @name mentions link to the streamer's profile page here.
        const linkMentions = (text: string): string => {
            const esc = (s: string) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
            return String(text || '').replace(/@([A-Za-z0-9_]{2,30})/g, (_all, uname) => {
                const u = String(uname).toLowerCase();
                return `<a href="/streamer/${encodeURIComponent(u)}" class="post-link">@${esc(String(uname))}</a>`;
            });
        };
        // Twitch "watch the VOD at this exact moment" deep link (?t=HhMmSs).
        const watchAt = (() => {
            const secs = Math.max(0, Math.floor(Number(row.start_seconds) || 0));
            const h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60), s = secs % 60;
            const vodId = String(row.vod_id || '');
            return vodId ? { url: `https://www.twitch.tv/videos/${vodId}?t=${h}h${m}m${s}s`, label: `⏱ Watch the VOD at ${h ? `${h}h ` : ''}${m}m ${s}s` } : null;
        })();
        let chat: Array<{ u: string | null, m: string, html: string }> = [];
        const wallStart = row ? (row.wall_clock_start || null) : null;
        const wallEnd = row ? (row.wall_clock_end || null) : null;
        // Live window first: the moment's wall-clock span, skipping messages a
        // channel mod removed (deleted_at) so the panel mirrors what's still in
        // chat — the clip page uses the same query + filter.
        if (wallStart && wallEnd && llmRepo()?.listMessagesBetween) {
            try {
                const rows = llmRepo()!.listMessagesBetween!(
                    String(row.channel || ''), String(wallStart), String(wallEnd), 10, { excludeDeleted: true }
                ) as Array<Record<string, any>>;
                // Newest-first from the store → old-to-new for display (parity
                // with the clip page's context block).
                chat = rows.slice().reverse().map((x: any) => {
                    const u = x.username != null ? String(x.username) : null;
                    const m = String(x.message || '').slice(0, 200);
                    return { u, m, html: linkMentions(m) };
                });
            } catch { /* fall back to the stored snippet below */ }
        }
        // Fallback: old moments without a wall-clock window keep the frozen
        // chat_snippet captured at cut time.
        if (!chat.length) {
            try {
                const sn = JSON.parse(String(row.chat_snippet || '[]'));
                if (Array.isArray(sn)) {
                    chat = sn.slice(0, 10).map((x: any) => {
                        const u = x?.u || null;
                        const m = String(x?.m || '').slice(0, 200);
                        return { u, m, html: linkMentions(m) };
                    });
                }
            } catch { /* none */ }
        }
        let captions: Array<{ s: number, e: number, text: string }> = [];
        try {
            const tr = JSON.parse(String(row.transcript || '{}'));
            if (Array.isArray(tr.segments)) {
                for (const seg of tr.segments) {
                    const text = String(seg?.text || '').trim();
                    if (!text) continue;
                    const s = Number(seg?.start), e = Number(seg?.end);
                    if (Number.isFinite(s) && Number.isFinite(e) && e > s) {
                        captions.push({ s, e, text });
                    }
                }
            }
        } catch { /* none */ }
        const csrf = ensureCsrfCookie(req, res);
        const permalinkUrl = `${base()}/moment/${encodeURIComponent(String(row.id || ''))}`;
        const main = deps.mainApp as any;
        const viewsMap = await getMomentPageviews(main?.umamiAdminClient, main?.umamiSettingsService?.getWebsiteId?.()).catch(() => null);
        const views = viewsMap?.get(String(row.id || '')) ?? null;
        const commentData = llmRepo()?.listMomentComments?.(String(row.id || ''), { limit: 20 }) || { items: [], nextBefore: null };
        const commentTotal = llmRepo()?.countMomentComments?.(String(row.id || '')) || 0;
        const comments = ((commentData.items || []) as any[]).map((c) => ({ ...c, authorName: publicUser(c.user_id)?.displayName || 'Member' }));
        const allMoments = (llmRepo()?.listPublicMoments?.(200) || []) as Array<Record<string, any>>;
        const idx = allMoments.findIndex((x: any) => String(x.id) === String(row.id));
        const prev = idx > 0 ? allMoments[idx - 1] : null;
        const nextM = (idx >= 0 && idx < allMoments.length - 1) ? allMoments[idx + 1] : null;
        const navPrev = prev
            ? { href: `/moment/${encodeURIComponent(String(prev.id || ''))}`, label: String(prev.title || 'Previous').slice(0, 40) } : null;
        const navNext = nextM
            ? { href: `/moment/${encodeURIComponent(String(nextM.id || ''))}`, label: String(nextM.title || 'Next').slice(0, 40) } : null;
        res.render('moment', {
            env: getEnv(),
            title: `${String(row.title || 'Moment')} | Washodo Friends`,
            description: String(row.caption || row.caption_desc || `#${String(row.channel || '')} — a moment the crew cut from a stream`).slice(0, 200),
            ogTitle: String(row.title || 'Moment').slice(0, 100),
            ogDescription: String(row.caption || row.caption_desc || '').slice(0, 200),
            ogImage: String(row.poster_url || ''),
            ogUrl: permalinkUrl,
            umamiWebsiteId: umami(),
            bodyAttrs: ' data-loaded="true" data-route="moment"',
            m: row,
            channel: String(row.channel || '').replace(/^#/, '').toLowerCase(),
            views,
            profileUrl: `/streamer/${encodeURIComponent(String(row.channel || '').replace(/^#/, '').toLowerCase())}`,
            twitchUrl: `https://www.twitch.tv/${encodeURIComponent(String(row.channel || '').replace(/^#/, '').toLowerCase())}`,
            watchAt,
            chat,
            captions,
            csrf,
            permalink: permalinkUrl,
            comments,
            commentTotal,
            nextBefore: (commentData.nextBefore != null && commentData.nextBefore !== undefined) ? Number(commentData.nextBefore) : null,
            navPrev,
            navNext,
        });
    });

    // ----- comments (mirror the clip library thread) ---------------------------

    router.get('/api/moments/:id/comments', (req, res) => {
        const id = String(req.params.id || '');
        if (!llmRepo()?.getInternalClip?.(id)) return res.status(404).json({ error: 'Moment not found.' });
        const beforeId = Number.isFinite(Number(req.query.before)) ? Number(req.query.before) : null;
        const { items, nextBefore } = llmRepo()?.listMomentComments?.(id, { beforeId, limit: 20 }) || { items: [], nextBefore: null };
        res.json({
            items: (items as any[]).map((c) => ({ ...c, authorName: publicUser(c.user_id)?.displayName || 'Member' })),
            nextBefore,
        });
    });

    router.post('/api/moments/:id/comments', requireUserApi, csrfMiddleware, (req, res) => {
        const id = String(req.params.id || '');
        const userId = Number((req as any).user?.id) || 0;
        if (!rateLimitAllow(`moment-comment:${userId}`, 20, 60 * 1000)) {
            return res.status(429).json({ error: "You're commenting a lot — take a breath and try again in a minute." });
        }
        const body = String((req.body || {}).body || '').trim();
        if (!body) return res.status(400).json({ error: "Comment can't be empty." });
        if (body.length > 500) return res.status(400).json({ error: 'Comments are capped at 500 characters.' });
        if (!llmRepo()?.getInternalClip?.(id)) return res.status(404).json({ error: 'Moment not found.' });
        const comment = llmRepo()?.addMomentComment?.(id, userId, body);
        if (!comment) return res.status(500).json({ error: 'Could not save the comment.' });
        res.json({ ok: true, comment: { ...comment, authorName: publicUser(userId)?.displayName || 'Member' } });
    });

    router.post('/api/moments/:id/comments/:commentId/delete', requireUserApi, csrfMiddleware, (req, res) => {
        const comment = llmRepo()?.getMomentCommentById?.(Number(req.params.commentId));
        if (!comment || String(comment.moment_id || '') !== String(req.params.id || '')) {
            return res.status(404).json({ error: 'Comment not found.' });
        }
        if (Number(comment.user_id) !== Number((req as any).user?.id)) {
            return res.status(403).json({ error: 'You can only delete your own comments.' });
        }
        if (llmRepo()?.hideMomentComment) llmRepo().hideMomentComment(Number(comment.id));
        res.json({ ok: true });
    });

    return router;
}
