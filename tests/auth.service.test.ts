import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { UserRepository } from '../src/repositories/userRepository';
import { AuthError, AuthService } from '../src/services/auth.service';
import * as emailService from '../src/services/email.service';

let tmpPath: string;
let repo: UserRepository;
let auth: AuthService;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `auth-service-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    process.env.BASE_URL = 'http://localhost:3000';
    delete process.env.SMTP_HOST; // force the dev transport (no network)
    repo = new UserRepository();
    await repo.init();
    auth = new AuthService(repo);
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

const seededEmail = 'seed@example.com';

beforeEach(async () => {
    const cleaner = new DatabaseSync(tmpPath);
    cleaner.exec('DELETE FROM auth_tokens');
    cleaner.exec('DELETE FROM user_sessions');
    cleaner.exec('DELETE FROM users');
    cleaner.close();
    // Re-create the seed account used by cross-test helpers.
    await auth.register({ email: seededEmail, password: 'long-enough-password', displayName: 'Seed' });
});

/** Grab the most recent verification/reset URL from the email (dev transport logs it). */
function lastEmailUrl(): string {
    const calls = emailSendSpy.mock.calls;
    const last = calls[calls.length - 1];
    if (!last || !last[0]) throw new Error('No email was sent');
    const html = String((last[0] as { html?: string }).html || '');
    const href = html.match(/href="([^"]+)"/);
    if (!href || !href[1]) throw new Error(`No link in email: ${html}`);
    return href[1];
}

let emailSendSpy: jest.SpyInstance;

beforeAll(() => {
    emailSendSpy = jest.spyOn(emailService, 'sendEmail').mockResolvedValue(true);
});

afterAll(() => {
    emailSendSpy.mockRestore();
});

describe('register', () => {
    it('creates the account and emails a verification link', async () => {
        const emailSendSpyCalls = emailSendSpy.mock.calls.length;
        const { user, verificationEmailSent } = await auth.register({ email: 'New.User@Example.com', password: 'supersecret', displayName: 'Newbie' });
        expect(user.email).toBe('new.user@example.com'); // normalized + lowercased
        expect(verificationEmailSent).toBe(true);

        const url = lastEmailUrl();
        expect(url).toContain('/verify-email?token=');
        const token = url.split('token=')[1];

        // The verification link actually verifies.
        const verified = await auth.verifyEmail(token);
        expect(verified.emailVerified).toBe(true);
        expect(emailSendSpy.mock.calls.length).toBe(emailSendSpyCalls + 1);
    });

    it('rejects duplicates with a generic message', async () => {
        await expect(auth.register({ email: seededEmail, password: 'another-long-password' })).rejects.toThrow(AuthError);
        await expect(auth.register({ email: seededEmail, password: 'another-long-password' })).rejects.toThrow(/already exists/i);
    });

    it('rejects a bad email or short password', async () => {
        await expect(auth.register({ email: 'not-an-email', password: 'longenough' })).rejects.toThrow(AuthError);
        await expect(auth.register({ email: 'ok@example.com', password: 'short' })).rejects.toThrow(AuthError);
    });

    it('derives a display name from the email prefix when omitted', async () => {
        const { user } = await auth.register({ email: 'nameless@example.com', password: 'longenough' });
        expect(user.displayName).toBe('nameless');
    });
});

describe('login / logout', () => {
    it('returns a session token for correct credentials', async () => {
        const { token, user } = await auth.login({ email: seededEmail, password: 'long-enough-password' });
        expect(token.length).toBeGreaterThan(20);
        expect(user.email).toBe(seededEmail);
        expect(auth.getUserFromSession(token).then((u) => u?.email)).resolves.toBe(seededEmail);
    });

    it('rejects a wrong password with a generic error', async () => {
        await expect(auth.login({ email: seededEmail, password: 'wrong-password' })).rejects.toThrow(/Invalid email or password/i);
    });

    it('rejects login for an unknown email', async () => {
        await expect(auth.login({ email: 'ghost@example.com', password: 'whatever' })).rejects.toThrow(/Invalid email or password/i);
    });

    it('logout invalidates the session', async () => {
        const { token } = await auth.login({ email: seededEmail, password: 'long-enough-password' });
        expect(await auth.getUserFromSession(token)).not.toBeNull();
        await auth.logout(token);
        expect(await auth.getUserFromSession(token)).toBeNull();
    });
});

describe('password reset', () => {
    it('emails a reset link for a known address', async () => {
        const sent = await auth.initiatePasswordReset(seededEmail);
        expect(sent).toBe(true);
        expect(lastEmailUrl()).toContain('/reset-password/confirm?token=');
    });

    it('does not email unknown addresses (and reports false)', async () => {
        const before = emailSendSpy.mock.calls.length;
        const sent = await auth.initiatePasswordReset('nobody@example.com');
        expect(sent).toBe(false);
        expect(emailSendSpy.mock.calls.length).toBe(before);
    });

    it('resets the password and invalidates old sessions', async () => {
        const { token } = await auth.login({ email: seededEmail, password: 'long-enough-password' });
        const sent = await auth.initiatePasswordReset(seededEmail);
        expect(sent).toBe(true);
        const resetToken = lastEmailUrl().split('token=')[1];

        const user = await auth.resetPassword(resetToken, 'brand-new-password');
        expect(user.email).toBe(seededEmail);

        // Old password gone, new password works, old session gone.
        await expect(auth.login({ email: seededEmail, password: 'long-enough-password' })).rejects.toThrow(AuthError);
        await expect(auth.login({ email: seededEmail, password: 'brand-new-password' })).resolves.toBeTruthy();
        expect(await auth.getUserFromSession(token)).toBeNull();
    });

    it('rejects an already-used reset token', async () => {
        const sent = await auth.initiatePasswordReset(seededEmail);
        expect(sent).toBe(true);
        const resetToken = lastEmailUrl().split('token=')[1];
        await auth.resetPassword(resetToken, 'first-password-123');
        await expect(auth.resetPassword(resetToken, 'second-password-123')).rejects.toThrow(AuthError);
    });
});

describe('changePassword', () => {
    it('requires the current password', async () => {
        const seedId = repo.getUserByEmail(seededEmail)!.id;
        await expect(auth.changePassword(seedId, 'totally-wrong', 'somenewpass123', 'sess')).rejects.toThrow(/current password/i);
    });

    it('swaps the password and keeps the current session', async () => {
        const { token } = await auth.login({ email: seededEmail, password: 'long-enough-password' });
        const { user } = await auth.login({ email: seededEmail, password: 'long-enough-password', userAgent: 'ua' });
        const other = await auth.login({ email: seededEmail, password: 'long-enough-password' });

        await auth.changePassword(user.id, 'long-enough-password', 'changed-password-1', token);

        await expect(auth.login({ email: seededEmail, password: 'long-enough-password' })).rejects.toThrow(AuthError);
        expect(await auth.getUserFromSession(token)).not.toBeNull();       // current session survives
        expect(await auth.getUserFromSession(other.token)).toBeNull();     // other device signed out
    });
});

describe('updateDisplayName + resendVerification', () => {
    it('updates the display name', async () => {
        await auth.register({ email: 'named@example.com', password: 'long-enough', displayName: 'Old' });
        const user = await auth.updateDisplayName(repo.getUserByEmail('named@example.com')!.id, 'New Name');
        expect(user.displayName).toBe('New Name');
    });

    it('rejects an empty display name', async () => {
        await expect(auth.updateDisplayName(repo.getUserByEmail(seededEmail)!.id, '   ')).rejects.toThrow(AuthError);
    });

    it('resends verification only while unverified', async () => {
        await auth.register({ email: 'unverified@example.com', password: 'long-enough', displayName: 'U' });
        const uid = repo.getUserByEmail('unverified@example.com')!.id;

        // Unverified: resend allowed.
        expect(await auth.resendVerification(uid)).toBe(true);

        // Verify with the link from the resend email.
        const verifyUrl = lastEmailUrl();
        const token = verifyUrl.split('token=')[1];
        await auth.verifyEmail(token);

        // Verified: resend refused.
        await expect(auth.resendVerification(uid)).rejects.toThrow(AuthError);
    });
});
