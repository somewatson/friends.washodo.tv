import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { DatabaseSync } from 'node:sqlite';
import { UserRepository } from '../src/repositories/userRepository';
import { PostRepository } from '../src/repositories/postRepository';
import { FeedRepository } from '../src/feedRepository';
import { resetRateLimits } from '../src/utils/rateLimit';
import { AuthService } from '../src/services/auth.service';
import { PostService } from '../src/services/post.service';
import { sessionMiddleware } from '../src/services/auth.middleware';
import { createAuthRouter } from '../src/routes/auth.routes';
import { createAccountRouter } from '../src/routes/account.routes';
import { createPostRouter } from '../src/routes/post.routes';
import * as emailService from '../src/services/email.service';

let tmpPath: string;
let userRepo: UserRepository;
let postRepo: PostRepository;
let feedRepo: FeedRepository;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `posts-routes-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    process.env.BASE_URL = 'http://localhost:3000';
    delete process.env.SMTP_HOST;
    jest.spyOn(emailService, 'sendEmail').mockResolvedValue(true);

    userRepo = new UserRepository();
    await userRepo.init();
    postRepo = new PostRepository();
    await postRepo.init();
    feedRepo = new FeedRepository();
    await feedRepo.init();
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

beforeEach(async () => {
    const cleaner = new DatabaseSync(tmpPath);
    cleaner.exec('DELETE FROM feed_events');
    cleaner.exec('DELETE FROM posts');
    cleaner.exec('DELETE FROM user_follows');
    cleaner.exec('DELETE FROM notification_channels');
    cleaner.exec('DELETE FROM user_oauth_identities');
    cleaner.exec('DELETE FROM auth_tokens');
    cleaner.exec('DELETE FROM user_sessions');
    cleaner.exec('DELETE FROM users');
    cleaner.close();
    resetRateLimits();
});

function buildApp() {
    const auth = new AuthService(userRepo);
    const app = express();
    app.set('views', path.join(__dirname, '../views'));
    app.set('view engine', 'ejs');
    app.use(cookieParser());
    app.use(express.urlencoded({ extended: true }));
    app.use(express.json());
    app.use(sessionMiddleware(auth));
    app.use(createAuthRouter({ auth }));
    app.use(createAccountRouter({
        auth,
        userRepo,
        getTrackedStreamers: async () => [],
        getVapidPublicKey: () => '',
        getTiers: () => [{ slug: 'free', name: 'Free', price_cents: 0, daily_post_limit: 0 }],
        isBillingEnabled: () => false,
    }));
    app.use(createPostRouter({ userRepo, postRepo, postService: new PostService(postRepo, feedRepo) }));
    return app;
}

async function signup(agent: ReturnType<typeof request.agent>, email: string) {
    const page = await agent.get('/signup');
    const csrf = String(page.text.match(/name="_csrf" value="([^"]+)"/)?.[1] || '');
    await agent.post('/api/auth/signup').type('form').send({ _csrf: csrf, email, password: 'long-enough-password', displayName: 'Poster' });
    return agent;
}

function csrfFrom(html: string): string {
    const m = html.match(/data-account data-csrf="([^"]+)"/);
    if (!m || !m[1]) throw new Error('No csrf on the account page');
    return m[1];
}

describe('posts routes (integration)', () => {
    it('posts live within a supporter daily limit and emits a member_post feed event', async () => {
        const agent = await signup(request.agent(buildApp()), 'supporter@example.com');
        const user = userRepo.getUserByEmail('supporter@example.com')!;
        userRepo.updateUser(user.id, { tier: 'supporter' });
        const csrf = csrfFrom((await agent.get('/account')).text);

        const limit = await agent.get('/api/posts/limit');
        expect(limit.body).toMatchObject({ tier: 'supporter', dailyLimit: 1, usedToday: 0, remaining: 1 });

        const res = await agent.post('/api/posts').type('form').send({ _csrf: csrf, text: 'First post of the day!', url: '' });
        expect(res.status).toBe(200);
        expect(res.body.ok).toBe(true);
        expect(res.body.status).toBe('live');
        expect(res.body.limit.remaining).toBe(0);

        // A member_post feed event was recorded for the live post.
        const { items } = await feedRepo.getFeed({ types: ['member_post'] });
        expect(items).toHaveLength(1);
        expect(items[0].actor).toBe(`u${user.id}`);
        expect((items[0].payload as any).text).toBe('First post of the day!');

        // The second post of the day is queued for tomorrow's digest.
        const overflow = await agent.post('/api/posts').type('form').send({ _csrf: csrf, text: 'Over the limit.' });
        expect(overflow.status).toBe(200);
        expect(overflow.body.status).toBe('digest');
        expect(overflow.body.message).toContain('tomorrow');

        // Nothing else landed on the feed.
        const after = await feedRepo.getFeed({ types: ['member_post'] });
        expect(after.items).toHaveLength(1);
    });

    it('rejects posts from free accounts and empty bodies', async () => {
        const agent = await signup(request.agent(buildApp()), 'free@example.com');
        const csrf = csrfFrom((await agent.get('/account')).text);

        const denied = await agent.post('/api/posts').type('form').send({ _csrf: csrf, text: 'I want to post' });
        expect(denied.status).toBe(400);
        expect(denied.body.error).toMatch(/supporter/i);

        // Give them supporter tier, then try an empty body.
        const user = userRepo.getUserByEmail('free@example.com')!;
        userRepo.updateUser(user.id, { tier: 'supporter' });
        const empty = await agent.post('/api/posts').type('form').send({ _csrf: csrf, text: '   ' });
        expect(empty.status).toBe(400);
    });

    it('requires a valid CSRF token', async () => {
        const agent = await signup(request.agent(buildApp()), 'csrf@example.com');
        const user = userRepo.getUserByEmail('csrf@example.com')!;
        userRepo.updateUser(user.id, { tier: 'supporter' });

        const noCsrf = await agent.post('/api/posts').type('form').send({ text: 'no token' });
        expect(noCsrf.status).toBe(403);
    });

    it('lets VIPs pin their own live post (and only VIPs)', async () => {
        // Supporter (not pin-eligible) → pin refused.
        const supporter = await signup(request.agent(buildApp()), 'pin-supporter@example.com');
        const supporterUser = userRepo.getUserByEmail('pin-supporter@example.com')!;
        userRepo.updateUser(supporterUser.id, { tier: 'supporter' });
        let csrf = csrfFrom((await supporter.get('/account')).text);
        const supporterPost = await supporter.post('/api/posts').type('form').send({ _csrf: csrf, text: 'I wish I could pin this' });
        const denied = await supporter.post(`/api/posts/${supporterPost.body.post.id}/pin`).type('form').send({ _csrf: csrf, pin: 1 });
        expect(denied.status).toBe(400);
        expect(denied.body.error).toMatch(/VIP/i);

        // VIP → pin works and the event is pinned; repinning keeps one pin.
        const vip = await signup(request.agent(buildApp()), 'pin-vip@example.com');
        const vipUser = userRepo.getUserByEmail('pin-vip@example.com')!;
        userRepo.updateUser(vipUser.id, { tier: 'vip' });
        csrf = csrfFrom((await vip.get('/account')).text);
        const one = await vip.post('/api/posts').type('form').send({ _csrf: csrf, text: 'Pinned one' });
        const two = await vip.post('/api/posts').type('form').send({ _csrf: csrf, text: 'Pinned two' });
        const pin1 = await vip.post(`/api/posts/${one.body.post.id}/pin`).type('form').send({ _csrf: csrf, pin: 1 });
        expect(pin1.status).toBe(200);
        const pin2 = await vip.post(`/api/posts/${two.body.post.id}/pin`).type('form').send({ _csrf: csrf, pin: 1 });
        expect(pin2.status).toBe(200);

        const pinned = await feedRepo.getFeed({ types: ['member_post'], pinnedOnly: true });
        expect(pinned.items).toHaveLength(1);
        expect((pinned.items[0].payload as any).post_id).toBe(two.body.post.id);

        // Unpin clears it.
        const unpin = await vip.post(`/api/posts/${two.body.post.id}/pin`).type('form').send({ _csrf: csrf, pin: 0 });
        expect(unpin.status).toBe(200);
        expect((await feedRepo.getFeed({ types: ['member_post'], pinnedOnly: true })).items).toHaveLength(0);
    });

    it('exposes the admin user listing with post counts', async () => {
        const agent = await signup(request.agent(buildApp()), 'listed@example.com');
        const csrf = csrfFrom((await agent.get('/account')).text);
        const user = userRepo.getUserByEmail('listed@example.com')!;
        userRepo.updateUser(user.id, { tier: 'supporter' });
        await agent.post('/api/posts').type('form').send({ _csrf: csrf, text: 'Counted' });

        const rows = userRepo.listUsersForAdmin();
        expect(rows).toHaveLength(1);
        expect(rows[0].postCount).toBe(1);
        expect(rows[0].tier).toBe('supporter');
    });

    it('enriches a posted link with preview metadata (async, off the publish path)', async () => {
        const agent = await signup(request.agent(buildApp()), 'preview@example.com');
        const user = userRepo.getUserByEmail('preview@example.com')!;
        userRepo.updateUser(user.id, { tier: 'supporter' });
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const linkMeta = require('../src/services/link-metadata.service');
        const spy = jest.spyOn(linkMeta, 'fetchLinkMetadata').mockResolvedValue({ title: 'Preview!', url: 'https://example.com/x', description: 'A preview' } as any);

        const csrf = csrfFrom((await agent.get('/account')).text);
        const res = await agent.post('/api/posts').type('form').send({ _csrf: csrf, text: 'Look at this link', url: 'https://example.com/x' });
        expect(res.status).toBe(200);
        expect(res.body.status).toBe('live');

        // The event is recorded instantly; the metadata patch lands right after.
        let meta = null;
        for (let i = 0; i < 20; i++) {
            const { items } = await feedRepo.getFeed({ types: ['member_post'] });
            const item = items[0];
            if (item && (item.payload as any).meta) { meta = (item.payload as any).meta; break; }
            await new Promise((r) => setTimeout(r, 10));
        }
        expect(meta).toBeTruthy();
        expect(meta.title).toBe('Preview!');
        spy.mockRestore();
    });
});
