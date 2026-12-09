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
import { createAccountRouter } from '../src/routes/account.routes';
import { createOAuthRouter } from '../src/routes/oauth.routes';
import { OAuthGateway, OAuthProfile, OAuthProvider } from '../src/services/oauth.service';
import * as emailService from '../src/services/email.service';

/** Deterministic provider gateway — no real HTTP in the flow tests. */
class FakeOAuth implements OAuthGateway {
    failOn?: { provider: OAuthProvider; code: string };

    constructor(public profiles: Partial<Record<OAuthProvider, OAuthProfile>> = {}) {}

    isConfigured(): boolean { return true; }
    configuredProviders(): OAuthProvider[] { return ['twitch', 'discord', 'google']; }
    providerLabel(p: OAuthProvider): string { return { twitch: 'Twitch', discord: 'Discord', google: 'Google' }[p]; }
    authorizeUrl(p: OAuthProvider, state: string): string { return `https://provider.test/${p}/authorize?state=${state}`; }
    async exchange(p: OAuthProvider, code: string): Promise<OAuthProfile> {
        if (this.failOn && this.failOn.provider === p && this.failOn.code === code) {
            throw new Error('provider exploded');
        }
        const profile = this.profiles[p];
        if (!profile) throw new Error(`no profile for ${p}`);
        return profile;
    }
}

const twitchCarol: OAuthProfile = { provider: 'twitch', providerUserId: 'tw-1', displayName: 'carol_twitch', email: 'carol@example.com', emailVerified: true, avatarUrl: 'https://pic/twitch' };
const googleCarol: OAuthProfile = { provider: 'google', providerUserId: 'go-1', displayName: 'Carol', email: 'carol@example.com', emailVerified: true, avatarUrl: 'https://pic/go' };

let tmpPath: string;
let repo: UserRepository;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `oauth-routes-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    process.env.BASE_URL = 'http://localhost:3000';
    delete process.env.SMTP_HOST;
    jest.spyOn(emailService, 'sendEmail').mockResolvedValue(true);
    repo = new UserRepository();
    await repo.init();
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

function buildApp(gateway: OAuthGateway, onSignup?: (user: { displayName: string; email: string }) => void) {
    const auth = new AuthService(repo, gateway);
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
        userRepo: repo,
        getTrackedStreamers: async () => [],
        getVapidPublicKey: () => '',
        getTiers: () => [{ slug: 'free', name: 'Free', price_cents: 0, daily_post_limit: 0 }],
        isBillingEnabled: () => false,
    }));
    app.use(createOAuthRouter({ auth, onSignup }));
    return app;
}

function oauthStateFromLocation(location: string): string {
    const u = new URL(location);
    const state = u.searchParams.get('state');
    if (!state) throw new Error('No state in redirect location');
    return state;
}

function csrfFromAccountPage(html: string): string {
    const m = html.match(/data-account data-csrf="([^"]+)"/);
    if (!m || !m[1]) throw new Error('No csrf on the account page');
    return m[1];
}

/** Run the whole sign-in sequence for a provider against an agent. */
async function oauthSignIn(agent: ReturnType<typeof request.agent>, provider: OAuthProvider) {
    const start = await agent.get(`/api/auth/oauth/${provider}/start`);
    const state = oauthStateFromLocation(String(start.headers.location));
    return agent.get(`/api/auth/oauth/${provider}/callback?code=abc&state=${encodeURIComponent(state)}`);
}

beforeEach(async () => {
    const cleaner = new DatabaseSync(tmpPath);
    cleaner.exec('DELETE FROM user_oauth_identities');
    cleaner.exec('DELETE FROM auth_tokens');
    cleaner.exec('DELETE FROM user_sessions');
    cleaner.exec('DELETE FROM users');
    cleaner.close();
});

describe('OAuth sign-in flow', () => {
    it('signs in a brand-new visitor via Google and shows the account', async () => {
        const gateway = new FakeOAuth({ google: googleCarol });
        const agent = request.agent(buildApp(gateway));

        const start = await agent.get('/api/auth/oauth/google/start');
        expect(start.status).toBe(302);
        expect(String(start.headers.location)).toContain('https://provider.test/google/authorize?state=');
        expect(String(start.headers['set-cookie'] || '')).toContain('oauth_state=');

        const callback = await oauthSignIn(agent, 'google');
        expect(callback.status).toBe(302);
        expect(String(callback.headers.location)).toBe('/account');
        expect(String(callback.headers['set-cookie'] || '')).toContain('user_session=');

        const account = await agent.get('/account');
        expect(account.status).toBe(200);
        expect(account.text).toContain('Carol');
        expect(account.text).toContain('carol@example.com');
        expect(account.text).toContain('Sign-in methods');
        expect(account.text).toContain('>Google<');
        expect(account.text).toContain('connected');

        // One account, one identity.
        const row = repo.getUserByEmail('carol@example.com')!;
        expect(repo.getOAuthIdentitiesForUser(row.id)).toHaveLength(1);
    });

    it('collates the same verified email across providers onto one account', async () => {
        const gateway = new FakeOAuth({ twitch: twitchCarol, google: googleCarol });
        const agent = request.agent(buildApp(gateway));

        await oauthSignIn(agent, 'google');
        await oauthSignIn(agent, 'twitch');

        const account = await agent.get('/account');
        expect(account.status).toBe(200);
        // Both providers connected to the SAME account (email match collation).
        expect(account.text).toContain('connected');
        const row = repo.getUserByEmail('carol@example.com')!;
        expect(repo.getOAuthIdentitiesForUser(row.id)).toHaveLength(2);
    });

    it('rejects a state mismatch and does not create a session', async () => {
        const gateway = new FakeOAuth({ google: googleCarol });
        const agent = request.agent(buildApp(gateway));

        await agent.get('/api/auth/oauth/google/start');
        const bad = await agent.get('/api/auth/oauth/google/callback?code=abc&state=wrong-state');
        expect(bad.status).toBe(302);
        expect(String(bad.headers.location)).toContain('/login?error=');
        expect(String(bad.headers['set-cookie'] || '')).not.toContain('user_session=');
    });

    it('treats a provider denial as a clean cancel', async () => {
        const agent = request.agent(buildApp(new FakeOAuth({})));
        const denied = await agent.get('/api/auth/oauth/google/callback?error=access_denied');
        expect(String(denied.headers.location)).toContain('/login?error=');
        expect(String(denied.headers.location)).toContain('cancelled');
    });

    it('rejects unknown providers', async () => {
        const agent = request.agent(buildApp(new FakeOAuth({})));
        const bad = await agent.get('/api/auth/oauth/github/start');
        expect(String(bad.headers.location)).toContain('/login?error=');
    });

    it('links a provider to the signed-in user and refuses an unsafe unlink', async () => {
        const gateway = new FakeOAuth({ google: googleCarol, twitch: twitchCarol });
        const agent = request.agent(buildApp(gateway));
        await oauthSignIn(agent, 'google');
        // Connect a second method from the signed-in account page.
        const before = await agent.get('/api/auth/oauth/twitch/start');
        const state2 = oauthStateFromLocation(String(before.headers.location));
        const conn = await agent.get(`/api/auth/oauth/twitch/callback?code=abc&state=${encodeURIComponent(state2)}`);
        expect(String(conn.headers.location)).toBe('/account?connected=1');

        // Disconnect one provider (still fine — the other stays).
        const account = await agent.get('/account');
        expect(account.status).toBe(200);
        const csrf = csrfFromAccountPage(account.text);
        const disc1 = await agent.post('/api/account/oauth/google/disconnect').type('form').send({ _csrf: csrf });
        expect(disc1.status).toBe(200);
        expect(disc1.body.ok).toBe(true);

        // Disconnecting the last method without a password must be refused.
        const account2 = await agent.get('/account');
        const csrf2 = csrfFromAccountPage(account2.text);
        const disc2 = await agent.post('/api/account/oauth/twitch/disconnect').type('form').send({ _csrf: csrf2 });
        expect(disc2.status).toBe(400);
        expect(disc2.body.error).toContain('password');
    });

    it('pings the crew for a brand-new OAuth account but not a returning one', async () => {
        const onSignup = jest.fn();
        const gateway = new FakeOAuth({ google: googleCarol, twitch: twitchCarol });
        const agent = request.agent(buildApp(gateway, onSignup));

        // First sign-in creates the account → ping (email is shared, not synthetic).
        await oauthSignIn(agent, 'google');
        expect(onSignup).toHaveBeenCalledTimes(1);
        expect(onSignup).toHaveBeenCalledWith(expect.objectContaining({ email: 'carol@example.com', displayName: 'Carol' }));

        // Same account, second provider → linked, NOT created → no second ping.
        onSignup.mockClear();
        await oauthSignIn(agent, 'twitch');
        expect(onSignup).not.toHaveBeenCalled();
    });
});
