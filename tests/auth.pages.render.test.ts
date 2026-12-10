import * as ejs from 'ejs';
import * as path from 'path';

const viewsDir = path.join(__dirname, '../views');

function render(view: string, locals: any): Promise<string> {
    return ejs.renderFile(path.join(viewsDir, view), locals);
}

describe('Account pages render without error', () => {
    const base = {
        env: 'development',
        umamiWebsiteId: 'test-id',
        umamiScriptUrl: 'https://test.local/script.js',
        bodyAttrs: ' data-loaded="true"',
        activeNav: '',
        csrf: 'test-csrf-token',
    };

    it('auth/login.ejs', async () => {
        const html = await render('auth/login.ejs', { ...base, error: '', reset: false, next: '' });
        expect(html).toContain('Sign in');
        expect(html).toContain('action="/api/auth/login"');
        expect(html).toContain('name="_csrf"');
        expect(html).toContain('href="/signup"');
        expect(html).toContain('href="/reset-password"');
    });

    it('auth/login.ejs with error + reset flash', async () => {
        const html = await render('auth/login.ejs', { ...base, error: 'Invalid email or password.', reset: true, next: '/feed' });
        expect(html).toContain('Invalid email or password.');
        expect(html).toContain('password has been reset');
        expect(html).toContain('name="next" value="/feed"');
    });

    it('auth/signup.ejs', async () => {
        const html = await render('auth/signup.ejs', { ...base, error: '' });
        expect(html).toContain('Create your account');
        expect(html).toContain('action="/api/auth/signup"');
        expect(html).toContain('name="displayName"');
        expect(html).toContain('name="password"');
    });

    it('auth/signup.ejs — hides OAuth buttons when no provider is configured', async () => {
        const html = await render('auth/signup.ejs', { ...base, error: '', oauthProviders: [] });
        expect(html).not.toContain('Continue with');
    });

    it('auth/login.ejs — renders only the configured OAuth providers', async () => {
        const html = await render('auth/login.ejs', { ...base, error: '', reset: false, next: '', oauthProviders: [{ provider: 'twitch', label: 'Twitch' }] });
        expect(html).toContain('Continue with Twitch');
        expect(html).not.toContain('Continue with Discord');
        expect(html).not.toContain('Continue with Google');
    });

    it('auth/verify-email.ejs — sent state', async () => {
        const html = await render('auth/verify-email.ejs', { ...base, sent: true });
        expect(html).toContain('Check your email');
        expect(html).toContain('data-csrf="test-csrf-token"');
    });

    it('auth/verify-email.ejs — verified state', async () => {
        const html = await render('auth/verify-email.ejs', { ...base, verified: true });
        expect(html).toContain('Email verified');
        expect(html).toContain('href="/account"');
    });

    it('auth/verify-email.ejs — error state', async () => {
        const html = await render('auth/verify-email.ejs', { ...base, error: 'That verification link is invalid or has expired.' });
        expect(html).toContain('invalid or has expired');
    });

    it('auth/reset-password.ejs', async () => {
        const html = await render('auth/reset-password.ejs', { ...base, sent: false, error: '' });
        expect(html).toContain('Reset your password');
        expect(html).toContain('action="/api/auth/reset-password/request"');
    });

    it('auth/reset-password.ejs — sent state', async () => {
        const html = await render('auth/reset-password.ejs', { ...base, sent: true, error: '' });
        expect(html).toContain('Check your email');
    });

    it('auth/reset-password-confirm.ejs', async () => {
        const html = await render('auth/reset-password-confirm.ejs', { ...base, token: 'abc123', error: '' });
        expect(html).toContain('Choose a new password');
        expect(html).toContain('name="token" value="abc123"');
        expect(html).toContain('action="/api/auth/reset-password/confirm"');
    });

    it('account.ejs', async () => {
        const user = {
            id: 1,
            email: 'alice@example.com',
            displayName: 'Alice',
            avatarUrl: '',
            tier: 'free',
            emailVerified: false,
            isAdmin: false,
            createdAt: '2026-12-07T00:00:00.000Z',
        };
        const html = await render('account.ejs', {
            ...base,
            activeNav: 'account',
            bodyAttrs: ' data-loaded="true" data-route="account"',
            user,
            flash: { verified: false, justSignedUp: false },
        });
        expect(html).toContain('My account');
        expect(html).toContain('data-route="account"');
        expect(html).toContain('Alice');
        expect(html).toContain('alice@example.com');
        expect(html).toContain('Resend verification');
        expect(html).toContain('data-csrf="test-csrf-token"');
        expect(html).toContain('Change password');
        expect(html).toContain('href="/logout"');
        expect(html).toContain('/js/account.js');
    });

    it('account.ejs — verified user shows the badge + coming-next box', async () => {
        const html = await render('account.ejs', {
            ...base,
            activeNav: 'account',
            user: { id: 2, email: 'bob@example.com', displayName: 'Bob', avatarUrl: '', tier: 'support', emailVerified: true, isAdmin: false, createdAt: '2026-12-07T00:00:00.000Z' },
            flash: { verified: true, justSignedUp: false },
        });
        expect(html).toContain('verified');
        expect(html).toContain('Coming next');
        expect(html).toContain('email is verified');
    });
});
