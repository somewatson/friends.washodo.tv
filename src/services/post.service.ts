import { z } from 'zod';
import { PostRepository, PostRow, utcDay } from '../repositories/postRepository';
import { FeedRepository } from '../feedRepository';
import { extractMentions } from '../utils/feedText';
import { fetchLinkMetadata } from './link-metadata.service';
import { Logger } from './logger.service';

export interface UserForPost {
    id: number;
    displayName: string;
    tier: string;
}

export interface CreatePostResult {
    post: any;
    status: 'live' | 'digest';
    tier: string;
    dailyLimit: number;
    usedToday: number;
    remaining: number;
}

/** A user-facing posting failure (mapped to a 4xx, never a 500). */
export class PostError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'PostError';
    }
}

const postBodySchema = z.string().trim().min(1).max(1400);

const urlSchema = z
    .string()
    .trim()
    .max(2000)
    .refine((v) => /^https?:\/\/.+/i.test(v), { message: 'Invalid URL.' })
    .optional();

/**
 * Posting policy: a user's tier grants a number of feed-visible ("live") posts
 * per UTC day. Anything beyond the limit is queued (`status='digest'`) for the
 * next day's digest instead of being dropped. `live` posts also emit a
 * `member_post` feed event so the existing feed UI/RSS/moderation pick them up.
 */
export class PostService {
    constructor(private postRepo: PostRepository, private feedRepo?: FeedRepository) {}

    async createUserPost(user: UserForPost, input: { text: string; url?: string }): Promise<CreatePostResult> {
        const body = postBodySchema.safeParse(input.text);
        if (!body.success) throw new PostError('Post must be 1–1400 characters.');
        const url = (input.url && urlSchema.safeParse(input.url).success) ? String(input.url).trim() : undefined;

        const tier = this.postRepo.getTier(user.tier) || this.postRepo.getTier('free')!;
        const dailyLimit = tier.daily_post_limit;
        if (dailyLimit <= 0) {
            throw new PostError('Posting is for supporters. Upgrade your account to share notes with the community.');
        }

        const usedToday = this.postRepo.countLivePostsOnDay(user.id, utcDay());
        const remaining = Math.max(0, dailyLimit - usedToday);
        const status: 'live' | 'digest' = remaining > 0 ? 'live' : 'digest';

        const post = this.postRepo.addPost(user.id, {
            body: body.data,
            url: url || null,
            status,
            digestDate: status === 'digest' ? new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10) : null,
        });

        if (status === 'live') {
            await this.emitFeedEvent(post.id, user, { text: body.data, url: url || '' });
        }
        const usedAfter = usedToday + (status === 'live' ? 1 : 0);
        return { post, status, tier: tier.slug, dailyLimit, usedToday: usedAfter, remaining: Math.max(0, dailyLimit - usedAfter) };
    }

    private async emitFeedEvent(postId: number, user: UserForPost, payload: { text: string; url: string }): Promise<void> {
        if (!this.feedRepo?.recordEvent) return;
        try {
            await this.feedRepo.recordEvent({
                type: 'member_post',
                actor: `u${user.id}`,
                payload: {
                    text: payload.text,
                    url: payload.url || '',
                    author: user.displayName || 'Community member',
                    user_id: user.id,
                    post_id: postId,
                    mentions: extractMentions(payload.text),
                },
                dedupKey: `post-${postId}`,
            });
            // Enrich the link preview off the critical path — a slow/unreachable
            // URL must never delay the publish.
            if (payload.url && this.feedRepo) {
                void this.enrichLinkPreview(`u${user.id}`, payload.url).catch((err: any) => {
                    Logger.debug('MEMBER_POST', `Link preview failed for post ${postId} | Context: ${err?.message || err}`);
                });
            }
        } catch (err: any) {
            // A feed write failure must never fail the post itself.
            Logger.warn('MEMBER_POST', `Feed event failed for post ${postId} | Context: ${err?.message}`);
        }
    }

    /** Fetch page metadata and attach it to the newest member post for the author. */
    private async enrichLinkPreview(actor: string, url: string): Promise<void> {
        const meta = await fetchLinkMetadata(url, 5000);
        if (!meta || !this.feedRepo) return;
        const latest = await this.feedRepo.getLatestEvent(actor, 'member_post');
        if (latest?.id) {
            await this.feedRepo.updateEventPayload(latest.id, { meta });
        }
    }

    /**
     * VIP pinning: pin/unpin one of the author's own live posts to the top of
     * the feed. Pinning a new post unpins their others (max one active pin).
     */
    async setPostPinned(user: UserForPost, postId: number, pin: boolean): Promise<PostRow> {
        const post = this.postRepo.getPost(postId);
        if (!post || post.user_id !== user.id) throw new PostError('Post not found.');
        if (Number(post.hidden) !== 0 || post.status !== 'live') throw new PostError('Only live posts can be pinned.');
        const tier = this.postRepo.getTier(user.tier) || this.postRepo.getTier('free')!;
        if (pin && !tier.pin_eligible) throw new PostError('Pinning is a VIP perk.');

        if (!this.feedRepo) return post;
        try {
            const actor = `u${user.id}`;
            // When pinning: clear the author's other pins first (one per member).
            if (pin) {
                const pinned = await this.feedRepo.getFeed({ types: ['member_post'], actors: [actor], pinnedOnly: true, limit: 20 });
                for (const ev of pinned.items) {
                    if (Number((ev.payload as any)?.post_id) !== postId) {
                        await this.feedRepo.setPinned(ev.id, false);
                    }
                }
            }
            const events = await this.feedRepo.getFeed({ types: ['member_post'], actors: [actor], limit: 50 });
            const target = events.items.find((ev) => Number((ev.payload as any)?.post_id) === postId);
            if (target?.id) {
                await this.feedRepo.setPinned(target.id, pin);
            }
        } catch (err: any) {
            Logger.warn('MEMBER_POST', `Pin update failed | Context: ${err?.message || err}`);
            throw new PostError('Could not update the pin.');
        }
        return post;
    }
}
