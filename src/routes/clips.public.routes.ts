import { Router, Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import { Logger } from '../services/logger.service';
import { csrfMiddleware, ensureCsrfCookie, requireUserApi } from '../services/auth.middleware';
import { rateLimitAllow } from '../utils/rateLimit';
import { LlmRepository } from '../repositories/llmRepository';

/**
 * Public clip library: the shareable per-clip page, the collection, and the
 * comment thread — all reachable without any session (read side), with
 * logged-in comment writing guarded by the member session + CSRF.
 *
 *  - GET /clips                     collection of saved clips (thumbnail grid)
 *  - GET /clip/:clipId              the clip landing page (embed/frames/details/comments)
 *  - GET /clip/:clipId/frames/:name serves a captured frame image
 *  - GET/POST /api/clips/:clipId/comments           (read public / write logged-in)
 *  - POST /api/clips/:clipId/comments/:id/delete    (owner only)
 *
 * Note: the saved-clip MP4 (Copyparty) is intentionally NOT exposed here — the
 * public page plays the official Twitch embed only. The saved file is served
 * to the crew on the internal warden surface (see warden.routes.ts).
 */

const FRAME_RE = /^frame-\d+\.(png|jpg)$/i;

export function createClipsPublicRouter(deps: { llmRepo: any, userRepo: any, stateRepo: any, env: string, umamiLocals: () => Record<string, unknown> }): Router {
    const { llmRepo, userRepo } = deps;
    const router = Router();

    const base = (): string => String(process.env.BASE_URL || 'https://friends.washodo.tv').replace(/\/+$/, '');
    const permalink = (clipId: string): string => `${base()}/clip/${encodeURIComponent(String(clipId || ''))}`;

    /** Official Twitch clip embed URL — the ONLY public player for saved clips
     *  (the saved file itself is internal-only). Twitch requires the `parent`
     *  query param to match the domain that hosts the iframe, so derive it from
     *  the request host (works for production, staging and localhost dev alike).
     *  Playing the embed counts as a real view on Twitch. autoplay muted
     *  (YouTube-style): the clip starts playing silently on load so the page
     *  feels alive and every visit counts a view; the Twitch player's unmute
     *  button restores sound on click. Browsers block unmuted autoplay anyway,
     *  so muted is the only viable start. */
    const twitchEmbedUrl = (req: Request, clipId: string): string => {
        const slug = encodeURIComponent(String(clipId || '').trim());
        const parent = encodeURIComponent(String(req.hostname || 'localhost').toLowerCase());
        return slug ? `https://clips.twitch.tv/embed?clip=${slug}&parent=${parent}&autoplay=true&muted=true` : '';
    };
    const safeClipId = (clipId: string): string => String(clipId || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
    const publicUser = (id: number): any => (userRepo?.getPublicUserById ? userRepo.getPublicUserById(Number(id)) : undefined);
    const notFound = (req: Request, res: Response): void => {
        res.status(404).render('message', {
            title: 'Clip not found', description: 'This clip isn\'t available.', body: 'It may have been removed.',
            env: deps.env, ...deps.umamiLocals(), bodyAttrs: '',
        });
    };

    router.get('/clips', async (req: Request, res: Response) => {
        try {
            // Sort and tag are whitelisted/normalized so they can never reach
            // SQL as raw text.
            const rawSort = String((req.query || {}).sort || 'newest').toLowerCase();
            const sort = LlmRepository.CLIP_SORT_OPTIONS.some((o) => o.value === rawSort) ? rawSort : 'newest';
            const rawTag = String((req.query || {}).tag || '').toLowerCase().replace(/^#/, '').slice(0, 32).trim();
            const channel = String((req.query || {}).channel || '').toLowerCase().replace(/^#/, '').slice(0, 40).trim();
            const saved = (llmRepo?.listClips ? llmRepo.listClips({ limit: 60, savedOnly: true, visibleOnly: true, sort, tag: rawTag, channel, withCounts: true }) : []) as Array<Record<string, any>>;
            const clips = saved.map((c) => ({
                ...c,
                tags: parseTags(c.tags),
                permalink: permalink(String(c.clip_id || '')),
                clippedAt: c.clipped_at || c.created_at || null,
                viewCount: Number(c.views) || 0,
                commentCount: Number(c.comment_count) || 0,
            }));
            res.render('clips', {
                title: 'Clips | Washodo Friends',
                description: 'Saved clips from the Washodo Friends community.',
                env: deps.env,
                ...deps.umamiLocals(),
                bodyAttrs: ' data-loaded="true" data-route="clips"',
                activeNav: 'clips',
                clips,
                sort,
                sortOptions: LlmRepository.CLIP_SORT_OPTIONS,
                tag: rawTag,
                tags: (llmRepo?.distinctTags ? llmRepo.distinctTags() : []) as string[],
                channel,
            });
        } catch (err: any) {
            Logger.warn('ClipsPublic', `GET /clips failed | Context: ${err?.message || err}`);
            res.status(500).render('message', {
                title: 'Error', description: 'Something went wrong.', body: 'An unexpected error occurred.',
                env: deps.env, ...deps.umamiLocals(), bodyAttrs: '',
            });
        }
    });

    // ----- clip landing page ---------------------------------------------------

    /** Neighbours within the public library (same order as /clips: saved,
     *  newest first, wrapping so browsing never dead-ends). Clips reached by a
     *  direct permalink that aren't in the saved set get neighbours from the
     *  full captured list instead, so arrow/pager navigation always has a peer. */
    const clipNeighbours = (clipId: string): { prev: { href: string, label: string } | null, next: { href: string, label: string } | null } => {
        const project = (rows: Array<Record<string, any>>): Array<{ id: string, label: string }> =>
            (rows || []).map((c) => ({
                id: String(c.clip_id || ''),
                label: `#${String(c.channel || '')}${String(c.title || '').trim() ? ' · ' + String(c.title).trim().slice(0, 42) : ''}`,
            }));
        let list = project((llmRepo?.listClips ? llmRepo.listClips({ limit: 60, savedOnly: true, visibleOnly: true, sort: 'newest' }) : []) as Array<Record<string, any>>);
        let idx = list.findIndex((x) => x.id === clipId);
        if (idx === -1) {
            list = project((llmRepo?.listClips ? llmRepo.listClips({ limit: 300, sort: 'newest' }) : []) as Array<Record<string, any>>);
            idx = list.findIndex((x) => x.id === clipId);
        }
        if (idx === -1 || list.length < 2) return { prev: null, next: null };
        const wrap = (i: number) => list[(i + list.length) % list.length];
        const prevClip = wrap(idx - 1);
        const nextClip = wrap(idx + 1);
        return {
            prev: prevClip ? { href: permalink(prevClip.id), label: prevClip.label } : null,
            next: nextClip ? { href: permalink(nextClip.id), label: nextClip.label } : null,
        };
    };

    router.get('/clip/:clipId', async (req: Request, res: Response) => {
        try {
            const clipId = String(req.params.clipId || '');
            const row = llmRepo?.getClip ? llmRepo.getClip(clipId) : null;
            if (!row) return notFound(req, res);
            const frames = listSavedFrames(safeClipId(clipId)).map((n) => `/clip/${encodeURIComponent(clipId)}/frames/${encodeURIComponent(n)}`);
            const tags = parseTags(row.tags);
            const { items: comments, nextBefore } = llmRepo?.listClipComments ? llmRepo.listClipComments(clipId, { limit: 20 }) : { items: [] as any[], nextBefore: null };
            const commentTotal = llmRepo?.countClipComments ? llmRepo.countClipComments(clipId) : comments.length;
            const decorated = comments.map((c: any) => ({ ...c, authorName: publicUser(c.user_id)?.displayName || 'Member' }));
            const { prev: navPrev, next: navNext } = clipNeighbours(clipId);

            // Chat chatter around this clip (mirrors the moment page's "what
            // chat said around this moment" block and the MM caption-thread
            // reply): the ~10-min window before the clip was cut, newest-first
            // from the store, then displayed oldest→newest. @mentions link to
            // streamer profiles. This is public Twitch chat, quoted in context
            // — the same surface the moments page already ships.
            const clipChatWindowMs = 10 * 60 * 1000;
            const clipChatLines = 10;
            const linkMentions = (text: string): string => {
                const esc = (s: string) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
                return String(text || '').replace(/@([A-Za-z0-9_]{2,30})/g, (_all, uname) => {
                    const u = String(uname).toLowerCase();
                    return `<a href="/streamer/${encodeURIComponent(u)}" class="post-link">@${esc(String(uname))}</a>`;
                });
            };
            const clippedMs = new Date(String(row.clipped_at || row.created_at || '')).getTime() || Date.now();
            const chatRows = (llmRepo?.listMessagesBetween
                ? llmRepo.listMessagesBetween(String(row.channel || ''), new Date(clippedMs - clipChatWindowMs).toISOString(), new Date(clippedMs).toISOString(), clipChatLines, { excludeDeleted: true })
                : []) as Array<Record<string, any>>;
            const clipChat = chatRows.slice().reverse().map((m) => ({
                username: m.username != null ? String(m.username) : null,
                message: String(m.message || '').slice(0, 200),
                html: linkMentions(String(m.message || '').slice(0, 200)),
            }));

            res.render('clip', {
                title: `${String(row.title || 'A clip')} | Washodo Friends`,
                description: String(row.caption || row.description || `A clip from #${String(row.channel || '')}.`).slice(0, 140),
                ogTitle: String(row.title || 'A clip'),
                ogDescription: String(row.caption || row.description || '').slice(0, 200),
                ogImage: String(row.thumbnail || ''),
                ogUrl: permalink(clipId),
                env: deps.env,
                ...deps.umamiLocals(),
                bodyAttrs: ' data-loaded="true" data-route="clip"',
                activeNav: 'clips',
                csrf: ensureCsrfCookie(req, res),
                clip: { ...row, clipId },
                tags,
                permalink: permalink(clipId),
                twitchEmbedUrl: twitchEmbedUrl(req, clipId),
                frames,
                navPrev,
                navNext,
                clipChat,
                comments: decorated,
                nextBefore,
                commentTotal,
                twitchUrl: String(row.url || ''),
            });
        } catch (err: any) {
            Logger.warn('ClipsPublic', `GET /clip failed | Context: ${err?.message || err}`);
            res.status(500).render('message', {
                title: 'Error', description: 'Something went wrong.', body: 'An unexpected error occurred.',
                env: deps.env, ...deps.umamiLocals(), bodyAttrs: '',
            });
        }
    });

    // ----- captured frames (served from data/clip-frames) -----------------------

    router.get('/clip/:clipId/frames/:name', (req: Request, res: Response) => {
        const name = String(req.params.name || '');
        if (!FRAME_RE.test(name)) return res.status(404).end();
        const id = safeClipId(String(req.params.clipId || ''));
        const dir = path.join(process.cwd(), 'data', 'clip-frames', id);
        const file = path.resolve(dir, name);
        if (!file.startsWith(path.resolve(dir) + path.sep) || !fs.existsSync(file)) return res.status(404).end();
        res.setHeader('Cache-Control', 'public, max-age=3600');
        res.sendFile(file);
    });

    // ----- comments ------------------------------------------------------------

    router.get('/api/clips/:clipId/comments', (req: Request, res: Response) => {
        const clipId = String(req.params.clipId || '');
        if (llmRepo?.getClip && !llmRepo.getClip(clipId)) return res.status(404).json({ error: 'Clip not found.' });
        const beforeId = Number.isFinite(Number(req.query.before)) ? Number(req.query.before) : null;
        const { items, nextBefore } = llmRepo?.listClipComments ? llmRepo.listClipComments(clipId, { beforeId, limit: 20 }) : { items: [], nextBefore: null };
        res.json({ items: (items as any[]).map((c) => ({ ...c, authorName: publicUser(c.user_id)?.displayName || 'Member' })), nextBefore });
    });

    router.post('/api/clips/:clipId/comments', requireUserApi, csrfMiddleware, (req: Request, res: Response) => {
        const clipId = String(req.params.clipId || '');
        const userId = Number((req as any).user?.id) || 0;
        if (!rateLimitAllow(`clip-comment:${userId}`, 20, 60 * 1000)) {
            return res.status(429).json({ error: "You're commenting a lot — take a breath and try again in a minute." });
        }
        const body = String((req.body || {}).body || '').trim();
        if (!body) return res.status(400).json({ error: "Comment can't be empty." });
        if (body.length > 500) return res.status(400).json({ error: 'Comments are capped at 500 characters.' });
        if (llmRepo?.getClip && !llmRepo.getClip(clipId)) return res.status(404).json({ error: 'Clip not found.' });
        const comment = llmRepo?.addClipComment ? llmRepo.addClipComment(clipId, userId, body) : null;
        if (!comment) return res.status(500).json({ error: 'Could not save the comment.' });
        res.json({ ok: true, comment: { ...comment, authorName: publicUser(userId)?.displayName || 'Member' } });
    });

    router.post('/api/clips/:clipId/comments/:commentId/delete', requireUserApi, csrfMiddleware, (req: Request, res: Response) => {
        const comment = llmRepo?.getClipCommentById ? llmRepo.getClipCommentById(Number(req.params.commentId)) : undefined;
        if (!comment || String(comment.clip_id || '') !== String(req.params.clipId || '')) {
            return res.status(404).json({ error: 'Comment not found.' });
        }
        if (Number(comment.user_id) !== Number((req as any).user?.id)) {
            return res.status(403).json({ error: 'You can only delete your own comments.' });
        }
        if (llmRepo?.hideClipComment) llmRepo.hideClipComment(Number(comment.id));
        res.json({ ok: true });
    });

    return router;
}

/** Names of frames saved by the last grab/caption (data/clip-frames/<id>/*). */
function listSavedFrames(id: string): string[] {
    const dir = path.join(process.cwd(), 'data', 'clip-frames', id);
    try {
        return fs.readdirSync(dir).filter((n) => FRAME_RE.test(n)).sort();
    } catch {
        return [];
    }
}

/** Parse the clip_entries `tags` JSON column into a plain string array. */
function parseTags(raw: string | null): string[] {
    try {
        const parsed = JSON.parse(String(raw || '[]'));
        return Array.isArray(parsed) ? parsed.map((t: any) => String(t)).filter(Boolean) : [];
    } catch {
        return [];
    }
}
