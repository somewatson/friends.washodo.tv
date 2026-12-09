import { Router, Request, Response } from 'express';
import { csrfMiddleware, requireUserApi, requireUserPage } from '../services/auth.middleware';
import { PostRepository } from '../repositories/postRepository';
import { PostError, PostService } from '../services/post.service';
import { UserRepository } from '../repositories/userRepository';
import { InteractionsRepository } from '../repositories/interactionsRepository';
import { rateLimitAllow } from '../utils/rateLimit';

/**
 * User posts: the signed-in composer (tier + daily-limit enforcement behind it)
 * and read-only endpoints used by the feed/account pages. Also the free-tier
 * interactions around posts — reactions (emoji + ❤ like) and comment threads.
 */
export function createPostRouter(deps: { userRepo: UserRepository; postRepo: PostRepository; postService?: PostService; interactions?: InteractionsRepository }): Router {
    const { userRepo, postRepo, interactions } = deps;
    const router = Router();

    // Limit state for the composer on /feed (and the account "my posts" box).
    router.get('/api/posts/limit', requireUserPage, (req: Request, res: Response) => {
        const user = (req as any).user;
        const tier = postRepo.getTier(user.tier) || postRepo.getTier('free')!;
        const dailyLimit = tier.daily_post_limit;
        const usedToday = dailyLimit > 0 ? postRepo.countLivePostsOnDay(user.id, new Date().toISOString().slice(0, 10)) : 0;
        res.json({
            tier: tier.slug,
            label: tier.name,
            dailyLimit,
            usedToday,
            remaining: Math.max(0, dailyLimit - usedToday),
            digestQueued: postRepo.getPostsForUser(user.id, 5).filter((p) => p.status === 'digest').length,
        });
    });

    router.get('/api/posts/mine', requireUserApi, (_req: Request, res: Response) => {
        const user = (_req as any).user;
        res.json({ ok: true, posts: postRepo.getPostsForUser(user.id, 20) });
    });

    router.post('/api/posts', requireUserApi, async (req: Request, res: Response) => {
        const user = (req as any).user;
        const service = deps.postService || new PostService(postRepo);
        try {
            const row = userRepo.getUserById(user.id);
            if (!row) throw new PostError('Account not found.');
            const result = await service.createUserPost(
                { id: user.id, displayName: row.display_name || user.displayName, tier: row.tier },
                { text: String(req.body?.text || ''), url: req.body?.url ? String(req.body.url) : '' },
            );
            res.json({
                ok: true,
                post: result.post,
                status: result.status,
                message: result.status === 'digest'
                    ? `You've used all ${result.dailyLimit} featured post${result.dailyLimit === 1 ? '' : 's'} today — this one is queued for tomorrow's digest.`
                    : 'Your post is live on the feed.',
                limit: { tier: result.tier, dailyLimit: result.dailyLimit, usedToday: result.usedToday, remaining: result.remaining },
            });
        } catch (err) {
            res.status(err instanceof PostError ? 400 : 500).json({ error: err instanceof PostError ? err.message : 'Could not post right now.' });
        }
    });

    router.post('/api/posts/:id/pin', requireUserApi, async (req: Request, res: Response) => {
        const user = (req as any).user;
        const postId = Number(req.params.id);
        const pin = Number((req.body || {}).pin) === 1;
        const service = deps.postService || new PostService(postRepo);
        try {
            const row = userRepo.getUserById(user.id);
            if (!row) throw new PostError('Account not found.');
            await service.setPostPinned({ id: user.id, displayName: row.display_name || user.displayName, tier: row.tier }, postId, pin);
            res.json({ ok: true, pinned: pin });
        } catch (err) {
            res.status(err instanceof PostError ? 400 : 500).json({ error: err instanceof PostError ? err.message : 'Could not update the pin.' });
        }
    });

    // ----- free-tier interactions (reactions + comments) -----------------------------------

    router.post('/api/posts/:id/react', requireUserApi, async (req: Request, res: Response) => {
        if (!interactions) return res.status(500).json({ error: 'Interactions are not available.' });
        const postId = Number(req.params.id);
        const emoji = String((req.body || {}).emoji || '').trim().slice(0, 16);
        if (!emoji) return res.status(400).json({ error: 'Missing emoji.' });
        const post = postRepo.getPost(postId);
        if (!post || Number(post.hidden) !== 0) return res.status(404).json({ error: 'Post not found.' });
        const { added, counts } = await interactions.toggleReaction(postId, (req as any).user.id, emoji);
        res.json({ ok: true, added, emoji, counts });
    });

    router.get('/api/posts/:id/comments', async (req: Request, res: Response) => {
        if (!interactions) return res.json({ items: [], nextBefore: null });
        const post = postRepo.getPost(Number(req.params.id));
        if (!post || Number(post.hidden) !== 0) return res.status(404).json({ error: 'Post not found.' });
        const beforeId = req.query.before ? Number(req.query.before) : null;
        const { items, nextBefore } = await interactions.getComments(post.id, {
            ...(beforeId && Number.isFinite(beforeId) ? { beforeId } : {}),
            limit: 20,
        });
        res.json({ items, nextBefore });
    });

    router.post('/api/posts/:id/comments', requireUserApi, async (req: Request, res: Response) => {
        if (!interactions) return res.status(500).json({ error: 'Comments are not available.' });
        const userId = (req as any).user.id;
        if (!rateLimitAllow(`comment:${userId}`, 20, 60 * 1000)) {
            return res.status(429).json({ error: "You're commenting a lot — take a breath and try again in a minute." });
        }
        const body = String((req.body || {}).body || '').trim();
        if (!body) return res.status(400).json({ error: "Comment can't be empty." });
        if (body.length > 500) return res.status(400).json({ error: 'Comments are capped at 500 characters.' });
        const post = postRepo.getPost(Number(req.params.id));
        if (!post || Number(post.hidden) !== 0) return res.status(404).json({ error: 'Post not found.' });
        const comment = await interactions.addComment(post.id, userId, body);
        res.json({ ok: true, comment });
    });

    router.post('/api/posts/:postId/comments/:commentId/delete', requireUserApi, async (req: Request, res: Response) => {
        if (!interactions) return res.status(500).json({ error: 'Comments are not available.' });
        const comment = await interactions.getCommentById(Number(req.params.commentId));
        if (!comment || comment.user_id !== (req as any).user.id) {
            return res.status(403).json({ error: 'You can only delete your own comments.' });
        }
        await interactions.hideComment(comment.id);
        res.json({ ok: true });
    });

    return router;
}
