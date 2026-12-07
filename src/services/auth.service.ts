import { z } from 'zod';
import { AuthTokenPurpose, hashToken, PublicUser, toPublicUser, UserRepository } from '../repositories/userRepository';
import { hashPassword, verifyPassword } from '../utils/password';
import { passwordResetEmailHtml, sendEmail, verificationEmailHtml } from './email.service';
import { Logger } from './logger.service';

export const SESSION_COOKIE = 'user_session';

const VERIFY_TTL_MS = 24 * 3600 * 1000; // email links allow a full day
const RESET_TTL_MS = 60 * 60 * 1000;    // password resets stay fresh for an hour

const emailSchema = z.string().trim().toLowerCase().max(254).email();
const passwordSchema = z.string().min(8).max(128);
const displayNameSchema = z.string().trim().min(1).max(60);

/** A user-facing auth failure (mapped to a page error, never a 500). */
export class AuthError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'AuthError';
    }
}

export class AuthService {
    constructor(private userRepo: UserRepository) {}

    private baseUrl(): string {
        return process.env.BASE_URL || 'http://localhost:3000';
    }

    private async sendOrLog(kind: 'verification' | 'reset', user: PublicUser, token: string): Promise<boolean> {
        const url = kind === 'verification'
            ? `${this.baseUrl()}/verify-email?token=${encodeURIComponent(token)}`
            : `${this.baseUrl()}/reset-password/confirm?token=${encodeURIComponent(token)}`;
        const html = kind === 'verification'
            ? verificationEmailHtml(user.displayName || user.email, url)
            : passwordResetEmailHtml(user.displayName || user.email, url);
        return sendEmail({ to: user.email, subject: kind === 'verification' ? 'Verify your email — Washodo' : 'Reset your password — Washodo', html });
    }

    async register(input: { email: string; password: string; displayName?: string }): Promise<{ user: PublicUser; verificationEmailSent: boolean }> {
        const email = emailSchema.safeParse(input.email);
        if (!email.success) throw new AuthError('Please enter a valid email address.');
        const password = passwordSchema.safeParse(input.password);
        if (!password.success) throw new AuthError('Password must be 8–128 characters.');
        let displayName = String((input.displayName || '').trim()).slice(0, 60);
        if (!displayName) displayName = email.data.split('@')[0] || 'friend';
        if (displayName.length > 60) displayName = displayName.slice(0, 60);

        if (this.userRepo.getUserByEmail(email.data)) {
            // Same generic message whether the mail is used or not (no enumeration).
            throw new AuthError('An account with this email already exists. Try signing in.');
        }

        const passwordHash = await hashPassword(password.data);
        const row = await this.userRepo.createUser({ email: email.data, passwordHash, displayName });
        const user = toPublicUser(row);

        let verificationEmailSent = false;
        try {
            const { token } = await this.userRepo.createAuthToken(user.id, 'email_verification', VERIFY_TTL_MS);
            verificationEmailSent = await this.sendOrLog('verification', user, token);
        } catch (err: any) {
            Logger.error('AUTH', `Verification email failed for ${user.email} | Context: ${err?.message}`, err);
        }
        return { user, verificationEmailSent };
    }

    async login(input: { email: string; password: string; userAgent?: string }): Promise<{ token: string; user: PublicUser; expiresAt: string }> {
        const email = String(input.email || '').trim().toLowerCase();
        const row = this.userRepo.getUserByEmail(email);
        if (!row || !(await verifyPassword(row.password_hash, input.password))) {
            throw new AuthError('Invalid email or password.');
        }
        const session = await this.userRepo.createSession(
            row.id,
            input.userAgent !== undefined ? { userAgent: input.userAgent } : {},
        );
        return { token: session.token, user: toPublicUser(row), expiresAt: session.expiresAt };
    }

    /** Resolve the signed-in user from the session cookie value ('' = signed out). */
    async getUserFromSession(sessionToken: string): Promise<PublicUser | null> {
        if (!sessionToken) return null;
        const tokenHash = hashToken(sessionToken);
        const user = this.userRepo.getUserFromSession(tokenHash);
        if (user) this.userRepo.touchSession(tokenHash);
        return user;
    }

    async logout(sessionToken: string): Promise<void> {
        if (!sessionToken) return;
        this.userRepo.deleteSession(hashToken(sessionToken));
    }

    /** Returns false when the email is unknown — callers should still show a generic message. */
    async initiatePasswordReset(email: string): Promise<boolean> {
        const row = this.userRepo.getUserByEmail(String(email || '').trim().toLowerCase());
        if (!row) return false;
        const { token } = await this.userRepo.createAuthToken(row.id, 'password_reset', RESET_TTL_MS);
        await this.sendOrLog('reset', toPublicUser(row), token);
        return true;
    }

    async resetPassword(token: string, newPassword: string): Promise<PublicUser> {
        const password = passwordSchema.safeParse(newPassword);
        if (!password.success) throw new AuthError('Password must be 8–128 characters.');
        const userId = this.userRepo.getUserIdByToken(hashToken(token), 'password_reset');
        if (userId === undefined) throw new AuthError('This reset link is invalid or has expired.');
        await this.userRepo.updateUser(userId, { passwordHash: await hashPassword(password.data), emailVerified: true });
        this.userRepo.markTokenUsed(hashToken(token));
        this.userRepo.deleteUserSessions(userId);
        const user = this.userRepo.getPublicUserById(userId);
        if (!user) throw new AuthError('This reset link is invalid or has expired.');
        return user;
    }

    async verifyEmail(token: string): Promise<PublicUser> {
        const userId = this.userRepo.getUserIdByToken(hashToken(token), 'email_verification');
        if (userId === undefined) throw new AuthError('This verification link is invalid or has expired.');
        await this.userRepo.updateUser(userId, { emailVerified: true });
        this.userRepo.markTokenUsed(hashToken(token));
        const user = this.userRepo.getPublicUserById(userId);
        if (!user) throw new AuthError('This verification link is invalid or has expired.');
        return user;
    }

    async resendVerification(userId: number): Promise<boolean> {
        const row = this.userRepo.getUserById(userId);
        if (!row) throw new AuthError('Account not found.');
        const user = toPublicUser(row);
        if (user.emailVerified) throw new AuthError('This email is already verified.');
        const { token } = await this.userRepo.createAuthToken(user.id, 'email_verification', VERIFY_TTL_MS);
        return this.sendOrLog('verification', user, token);
    }

    async changePassword(userId: number, currentPassword: string, newPassword: string, keepSessionToken: string): Promise<void> {
        const row = this.userRepo.getUserById(userId);
        if (!row) throw new AuthError('Account not found.');
        if (!(await verifyPassword(row.password_hash, currentPassword))) {
            throw new AuthError('Your current password is incorrect.');
        }
        const password = passwordSchema.safeParse(newPassword);
        if (!password.success) throw new AuthError('New password must be 8–128 characters.');
        await this.userRepo.updateUser(userId, { passwordHash: await hashPassword(password.data) });
        // Log out every other device; keep the current session alive.
        this.userRepo.deleteUserSessions(userId, hashToken(keepSessionToken));
    }

    async updateDisplayName(userId: number, displayName: string): Promise<PublicUser> {
        const parsed = displayNameSchema.safeParse(displayName);
        if (!parsed.success) throw new AuthError('Display name must be 1–60 characters.');
        await this.userRepo.updateUser(userId, { displayName: parsed.data });
        const user = this.userRepo.getPublicUserById(userId);
        if (!user) throw new AuthError('Account not found.');
        return user;
    }
}

// Re-export the purpose type for consumers (keeps imports tidy).
export type { AuthTokenPurpose };
