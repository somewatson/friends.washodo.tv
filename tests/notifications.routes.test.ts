import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { DatabaseSync } from 'node:sqlite';
import { UserRepository } from '../src/repositories/userRepository';
import { AuthService } from '../src/services/auth.service';
import { sessionMiddleware } from '../src/services/auth.middleware';
import { createAuthRouter } from '../src/routes/auth.routes';
import { createOAuthRouter } from '../src/routes/oauth.routes';
import { createAccountRouter } from '../src/routes/account.routes';
import { createNotificationRouter } from '../src/routes/notification.routes';
import { OAuthGateway, OAuthProfile, OAuthProvider } from '../src/services/oauth.service';
import { PushGateway, PushPayload, PushSubscriptionRow } from '../src/services/push.service';
import * as emailService from '../src/services/email.service';

class FakeOAuth implements OAuthGateway {
    constructor(private profiles: Partial<Record<OAuthProvider, OAuthProfile>>) {}
    isConfigured(): boolean { return true; }
    configuredProviders(): OAuthProvider[] { return ['twitch', 'discord', 'google']; }
    providerLabel(p: OAuthProvider): string { return { twitch: 'Twitch', discord: 'Discord', google: 'Google' }[p]; }
    authorizeUrl(p: OAuthProvider, state: string): string { return `https://provider.test/${p}/authorize?state=${state}`; }
    async exchange(p: OAuthProvider, code: string): Promise<OAuthProfile> {
        const profile = this.profiles[p];
        if (!profile) throw new Error(`no profile for ${p}`);
        return profile;
    }
}

class FakePush implements PushGateway {
    sent: PushPayload[] = [];
    isConfigured = true;
    publicKey = 'test-vapid-key';
    async sendToSubscriptions(subs: PushSubscriptionRow[], payload: PushPayload): Promise<number> {
        if (subs.length) this.sent.push(payload);
        return subs.length;
    }
}

const googleCarol: OAuthProfile = { provider: 'google', providerUserId: 'go-1', displayName: 'Carol', email: 'carol@example.com', emailVerified: true, avatarUrl: null };

let tmpPath: string;
let repo: UserRepository;
let push: FakePush;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `notify-routes-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    process.env.BASE_URL = 'http://localhost:3000';
    delete process.env.SMTP_HOST;
    jest.spyOn(emailService, 'sendEmail').mockResolvedValue(true);
    repo = new UserRepository();
    await repo.init();
    push = new FakePush();
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

beforeEach(async () => {
    const cleaner = new DatabaseSync(tmpPath);
    cleaner.exec('DELETE FROM user_notification_log');
    cleaner.exec('DELETE FROM push_subscriptions');
    cleaner.exec('DELETE FROM notification_channels');
    cleaner.exec('DELETE FROM user_follows');
    cleaner.exec('DELETE FROM user_oauth_identities');
    cleaner.exec('DELETE FROM auth_tokens');
    cleaner.exec('DELETE FROM user_sessions');
    cleaner.exec('DELETE FROM users');
    cleaner.close();
    push.sent.length = 0;
});

function buildApp() {
    const auth = new AuthService(repo, new FakeOAuth({ google: googleCarol }));
    const app = express();
    app.set('views', path.join(__dirname, '../views'));
    app.set('view engine', 'ejs');
    app.use(cookieParser());
    app.use(express.urlencoded({ extended: true }));
    app.use(express.json());
    app.use(sessionMiddleware(auth));
    app.use(createAuthRouter({ auth }));
    app.use(createOAuthRouter({ auth }));
    app.use(createAccountRouter({
        auth,
        userRepo: repo,
        getTrackedStreamers: async () => [{ username: 'alice' }, { username: 'shodesu' }],
        getVapidPublicKey: () => push.publicKey,
        getTiers: () => [{ slug: 'free', name: 'Free', price_cents: 0, daily_post_limit: 0 }],
        isBillingEnabled: () => false,
    }));
    app.use(createNotificationRouter({ auth, push, userRepo: repo }));
    return app;
}

async function signedInAgent() {
    const agent = request.agent(buildApp());
    const start = await agent.get('/api/auth/oauth/google/start');
    const state = new URL(String(start.headers.location)).searchParams.get('state')!;
    await agent.get(`/api/auth/oauth/google/callback?code=abc&state=${encodeURIComponent(state)}`);
    return agent;
}

function csrfFrom(html: string): string {
    const m = html.match(/data-account data-csrf="([^"]+)"/);
    if (!m || !m[1]) throw new Error('No csrf on the account page');
    return m[1];
}

describe('notification routes (integration)', () => {
    it('shows the notification + following cards on /account', async () => {
        const agent = await signedInAgent();
        const page = await agent.get('/account');
        expect(page.status).toBe(200);
        expect(page.text).toContain('Notifications');
        expect(page.text).toContain('Browser push');
        expect(page.text).toContain('Email alerts');
        expect(page.text).toContain('Following');
        expect(page.text).toContain('test-vapid-key');
    });

    it('subscribes/unsubscribes a push endpoint (with validation)', async () => {
        const agent = await signedInAgent();
        const csrf = csrfFrom((await agent.get('/account')).text);

        const bad = await agent.post('/api/notifications/push/subscribe').type('form').send({ _csrf: csrf, endpoint: 'ftp://nope', keys: { p256dh: 'x', auth: 'y' } });
        expect(bad.status).toBe(400);

        const ok = await agent.post('/api/notifications/push/subscribe').type('form').send({ _csrf: csrf, endpoint: 'https://push.example/1', keys: { p256dh: 'pk', auth: 'ak' } });
        expect(ok.status).toBe(200);
        const uid = repo.getUserByEmail('carol@example.com')!.id;
        expect(repo.countPushSubscriptions(uid)).toBe(1);

        await agent.post('/api/notifications/push/unsubscribe').type('form').send({ _csrf: csrf, endpoint: 'https://push.example/1' });
        expect(repo.countPushSubscriptions(uid)).toBe(0);
    });

    it('toggles the email channel', async () => {
        const agent = await signedInAgent();
        const csrf = csrfFrom((await agent.get('/account')).text);
        const uid = repo.getUserByEmail('carol@example.com')!.id;
        expect(repo.isEmailChannelActive(uid)).toBe(true);

        const off = await agent.post('/api/notifications/email/toggle').type('form').send({ _csrf: csrf, enabled: 0 });
        expect(off.status).toBe(200);
        expect(repo.isEmailChannelActive(uid)).toBe(false);
    });

    it('manages follows (add, validate, flag, remove)', async () => {
        const agent = await signedInAgent();
        const csrf = csrfFrom((await agent.get('/account')).text);
        const uid = repo.getUserByEmail('carol@example.com')!.id;

        const stranger = await agent.post('/api/account/follows/add').type('form').send({ _csrf: csrf, streamer: 'not-tracked' });
        expect(stranger.status).toBe(400);

        const add = await agent.post('/api/account/follows/add').type('form').send({ _csrf: csrf, streamer: 'Shodesu' });
        expect(add.status).toBe(200);
        expect(repo.hasFollow(uid, 'shodesu')).toBe(true);

        const settings = await agent.post('/api/account/follows/shodesu/settings').type('form').send({ _csrf: csrf, notifyTwitch: 0 });
        expect(settings.status).toBe(200);
        expect(repo.getFollowsForStreamer('shodesu')[0].notifyTwitch).toBe(false);

        const page = await agent.get('/account');
        expect(page.text).toContain('Following');
        expect(page.text).toContain('shodesu');

        const remove = await agent.post('/api/account/follows/remove').type('form').send({ _csrf: csrf, streamer: 'shodesu' });
        expect(remove.status).toBe(200);
        expect(repo.hasFollow(uid, 'shodesu')).toBe(false);
    });

    it('sends a test notification through push + email', async () => {
        const agent = await signedInAgent();
        let csrf = csrfFrom((await agent.get('/account')).text);
        await agent.post('/api/notifications/push/subscribe').type('form').send({ _csrf: csrf, endpoint: 'https://push.example/t', keys: { p256dh: 'pk', auth: 'ak' } });
        csrf = csrfFrom((await agent.get('/account')).text);

        const test = await agent.post('/api/notifications/test').type('form').send({ _csrf: csrf });
        expect(test.status).toBe(200);
        expect(test.body.ok).toBe(true);
        expect(test.body.pushSent).toBe(1);
        expect(test.body.emailSent).toBe(true);
        expect(push.sent.length).toBe(1);
        expect(push.sent[0].title).toContain('Test notification');
    });

    it('toggles a follow from anywhere on the site', async () => {
        const agent = await signedInAgent();
        const csrf = csrfFrom((await agent.get('/account')).text);
        const uid = repo.getUserByEmail('carol@example.com')!.id;

        const on = await agent.post('/api/account/follows/toggle').type('form').send({ _csrf: csrf, streamer: 'alice' });
        expect(on.status).toBe(200);
        expect(on.body).toMatchObject({ ok: true, following: true });
        expect(repo.hasFollow(uid, 'alice')).toBe(true);

        // Unknown streamers are refused.
        const bad = await agent.post('/api/account/follows/toggle').type('form').send({ _csrf: csrf, streamer: 'not-tracked' });
        expect(bad.status).toBe(400);

        const off = await agent.post('/api/account/follows/toggle').type('form').send({ _csrf: csrf, streamer: 'alice' });
        expect(off.body.following).toBe(false);
        expect(repo.hasFollow(uid, 'alice')).toBe(false);
    });
});
