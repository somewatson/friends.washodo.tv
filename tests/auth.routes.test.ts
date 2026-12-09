import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { UserRepository } from '../src/repositories/userRepository';
import { AuthService } from '../src/services/auth.service';
import { sessionMiddleware } from '../src/services/auth.middleware';
import { createAuthRouter } from '../src/routes/auth.routes';
import { createAccountRouter } from '../src/routes/account.routes';
import * as emailService from '../src/services/email.service';

let tmpPath: string;
let repo: UserRepository;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `auth-routes-test-${Date.now()}.db`);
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

function buildApp(onSignup?: (user: { displayName: string; email: string }) => void) {
    const auth = new AuthService(repo);
    const app = express();
    app.set('views', path.join(__dirname, '../views'));
    app.set('view engine', 'ejs');
    app.use(cookieParser());
    app.use(express.urlencoded({ extended: true }));
    app.use(express.json());
    app.use(sessionMiddleware(auth));
    app.use(createAuthRouter({ auth, onSignup }));
    app.use(createAccountRouter({
        auth,
        userRepo: repo,
        getTrackedStreamers: async () => [],
        getVapidPublicKey: () => '',
        getTiers: () => [{ slug: 'free', name: 'Free', price_cents: 0, daily_post_limit: 0 }],
        isBillingEnabled: () => false,
    }));
    return app;
}

function csrfFromHtml(html: string): string {
    const m = html.match(/name="_csrf" value="([^"]+)"/);
    if (!m || !m[1]) throw new Error('No _csrf field in the page');
    return m[1];
}

describe('auth routes (integration)', () => {
    it('serves the login + signup pages and enforces CSRF on POSTs', async () => {
        const agent = request.agent(buildApp());

        const login = await agent.get('/login');
        expect(login.status).toBe(200);
        expect(login.text).toContain('Sign in');

        // A state-changing POST without the CSRF token is rejected.
        const noCsrf = await agent.post('/api/auth/signup').type('form').send({ email: 'x@example.com', password: 'long-enough' });
        expect(noCsrf.status).toBe(403);
    });

    it('signs up → verifies → reaches the account page → signs out', async () => {
        const agent = request.agent(buildApp());

        // Get the CSRF cookie + token from the signup page.
        const signupPage = await agent.get('/signup');
        expect(signupPage.status).toBe(200);
        const csrf = csrfFromHtml(signupPage.text);

        // Sign up (form POST).
        const signup = await agent.post('/api/auth/signup').type('form').send({
            _csrf: csrf,
            email: 'route-user@example.com',
            password: 'long-enough-password',
            displayName: 'Route User',
        });
        expect(signup.status).toBe(302);
        expect(signup.headers.location).toContain('/verify-email?sent=1');

        // Session cookie present; verification email captured for the token.
        expect(signup.headers['set-cookie'] || []).toEqual(expect.arrayContaining([expect.stringContaining('user_session=')]));
        const verifyUrl = String((emailService.sendEmail as jest.Mock).mock.calls.at(-1)?.[0]?.html?.match(/href="([^"]+)"/)?.[1] || '');
        expect(verifyUrl).toContain('/verify-email?token=');
        const token = verifyUrl.split('token=')[1];

        // Verify by visiting the emailed link.
        const verify = await agent.get(`/verify-email?token=${encodeURIComponent(token)}`);
        expect(verify.status).toBe(200);
        expect(verify.text).toContain('Email verified');

        // The account page is reachable and shows the profile.
        const account = await agent.get('/account');
        expect(account.status).toBe(200);
        expect(account.text).toContain('Route User');
        expect(account.text).toContain('route-user@example.com');
        expect(account.text).toContain('verified');

        // Sign out → the account page bounces to the login page.
        const logout = await agent.get('/logout');
        expect(logout.status).toBe(302);
        const after = await agent.get('/account').redirects(1);
        expect(after.status).toBe(200);
        expect(after.text).toContain('Sign in');
    });

    it('redirects signed-out visitors away from /account and open redirects are blocked', async () => {
        const app = buildApp();
        const direct = await request(app).get('/login?next=https://evil.example/steal');
        expect(direct.text).toContain('Sign in');
        expect(direct.text).not.toContain('name="next" value="https://evil.example/steal"');

        const bounced = await request(app).get('/account');
        expect(bounced.status).toBe(302);
        expect(String(bounced.headers.location || '')).toContain('/login?next=%2Faccount');
    });

    it('notifies the crew channel when a new account signs up', async () => {
        const onSignup = jest.fn();
        const agent = request.agent(buildApp(onSignup));
        const signupPage = await agent.get('/signup');
        const csrf = csrfFromHtml(signupPage.text);
        await agent.post('/api/auth/signup').type('form').send({
            _csrf: csrf,
            email: 'crew-notice@example.com',
            password: 'long-enough-password',
            displayName: 'Crew Friend',
        });
        expect(onSignup).toHaveBeenCalledTimes(1);
        expect(onSignup).toHaveBeenCalledWith(expect.objectContaining({ email: 'crew-notice@example.com', displayName: 'Crew Friend' }));
    });
});
