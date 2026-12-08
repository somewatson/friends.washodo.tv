import { Router, Request, Response } from 'express';
import { csrfMiddleware, requireUserApi, requireUserPage } from '../services/auth.middleware';
import { PostRepository } from '../repositories/postRepository';
import { PostError, PostService } from '../services/post.service';
import { UserRepository } from '../repositories/userRepository';

/**
 * User posts: the signed-in composer (tier + daily-limit enforcement behind it)
 * and read-only endpoints used by the feed/account pages.
 */
export function createPostRouter(deps: { userRepo: UserRepository; postRepo: PostRepository; postService?: PostService }): Router {
    const { userRepo, postRepo } = deps;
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

    return router;
}
