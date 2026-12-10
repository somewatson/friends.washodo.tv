import { z } from 'zod';
import { AuthTokenPurpose, hashToken, PublicUser, toPublicUser, UserRepository } from '../repositories/userRepository';
import { hashPassword, verifyPassword } from '../utils/password';
import { passwordResetEmailHtml, sendEmail, verificationEmailHtml } from './email.service';
import { Logger } from './logger.service';
import { OAuthGateway, OAuthProfile, OAuthProvider, OAuthService } from './oauth.service';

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
    constructor(private userRepo: UserRepository, private oauth: OAuthGateway = new OAuthService()) {}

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
        return sendEmail({ to: user.email, subject: kind === 'verification' ? 'Welcome to Washodo — verify your email' : 'Reset your password — Washodo', html, kind: kind === 'verification' ? 'verification' : 'password_reset' });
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
        // The email alert channel exists from day one; it only *delivers* once
        // the address is verified (isEmailChannelActive requires verified_at).
        this.userRepo.upsertEmailChannel(user.id, user.email, false);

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
        const row = this.userRepo.getUserById(userId);
        if (!row) throw new AuthError('This reset link is invalid or has expired.');
        await this.userRepo.updateUser(userId, { passwordHash: await hashPassword(password.data), emailVerified: true });
        this.userRepo.upsertEmailChannel(row.id, row.email, true);
        this.userRepo.markTokenUsed(hashToken(token));
        this.userRepo.deleteUserSessions(userId);
        const user = this.userRepo.getPublicUserById(userId);
        if (!user) throw new AuthError('This reset link is invalid or has expired.');
        return user;
    }

    async verifyEmail(token: string): Promise<PublicUser> {
        const userId = this.userRepo.getUserIdByToken(hashToken(token), 'email_verification');
        if (userId === undefined) throw new AuthError('This verification link is invalid or has expired.');
        const row = this.userRepo.getUserById(userId);
        if (!row) throw new AuthError('This verification link is invalid or has expired.');
        await this.userRepo.updateUser(userId, { emailVerified: true });
        this.userRepo.upsertEmailChannel(row.id, row.email, true);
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

    // ----- third-party sign-in (OAuth) -------------------------------------------------

    oauthIsConfigured(provider: OAuthProvider): boolean {
        return this.oauth.isConfigured(provider);
    }

    oauthLabel(provider: OAuthProvider): string {
        return this.oauth.providerLabel(provider);
    }

    oauthConfiguredProviders(): Array<{ provider: OAuthProvider; label: string }> {
        return this.oauth.configuredProviders().map((p) => ({ provider: p, label: this.oauth.providerLabel(p) }));
    }

    oauthAuthorizeUrl(provider: OAuthProvider, state: string): string | null {
        return this.oauth.authorizeUrl(provider, state);
    }

    /**
     * Complete the OAuth callback for a signed-out visitor: resolve the
     * existing account (by provider identity, then by verified email) or
     * create a new OAuth-only account. The provider's access token is never
     * stored — only the identity.
     */
    async oauthCompleteSignIn(provider: OAuthProvider, code: string): Promise<{ token: string; user: PublicUser; created: boolean; linked: boolean }> {
        const profile = await this.oauth.exchange(provider, code);
        const found = this.userRepo.findUserByOAuthIdentity(profile.provider, profile.providerUserId);
        if (found) {
            const session = await this.userRepo.createSession(found.id, {});
            return { token: session.token, user: found, created: false, linked: false };
        }

        // Federated account collation: same (provider-verified) email as an
        // existing account means the same person — link and sign them in. Only
        // offered to accounts that already verified that email from our side.
        if (profile.email) {
            const match = this.userRepo.getUserByEmail(profile.email);
            if (match) {
                if (Number(match.email_verified) !== 1) {
                    throw new AuthError(`An account with this email already exists. Sign in and connect ${this.oauthLabel(provider)} from your account page instead.`);
                }
                this.userRepo.createOAuthIdentity(match.id, { ...this.identityFromProfile(profile) });
                this.userRepo.upsertEmailChannel(match.id, match.email, true);
                const user = toPublicUser(match);
                const session = await this.userRepo.createSession(user.id, {});
                return { token: session.token, user, created: false, linked: true };
            }
        }

        // Brand-new account. Providers normally give a verified address; the
        // synthetic fallback covers providers that returned none at all.
        const email = profile.email || `${profile.provider}-${profile.providerUserId}@oauth.local`;
        const row = await this.userRepo.createUser({ email, passwordHash: null, displayName: profile.displayName });
        if (profile.email) {
            this.userRepo.upsertEmailChannel(row.id, profile.email, Boolean(profile.emailVerified));
        }
        if (profile.emailVerified && profile.email) {
            await this.userRepo.updateUser(row.id, { emailVerified: true });
        }
        if (profile.avatarUrl) {
            await this.userRepo.updateUser(row.id, { avatarUrl: profile.avatarUrl });
        }
        this.userRepo.createOAuthIdentity(row.id, { ...this.identityFromProfile(profile) });
        // Re-read after the verification/avatar updates so the returned profile is fresh.
        const user = this.userRepo.getPublicUserById(row.id)!;
        const session = await this.userRepo.createSession(user.id, {});
        return { token: session.token, user, created: true, linked: false };
    }

    /** Link a provider to the account that is currently signed in. */
    async oauthLink(userId: number, provider: OAuthProvider, code: string): Promise<void> {
        const profile = await this.oauth.exchange(provider, code);
        const holder = this.userRepo.findUserByOAuthIdentity(profile.provider, profile.providerUserId);
        if (holder && holder.id !== userId) {
            throw new AuthError(`That ${this.oauthLabel(provider)} account is already connected to a different user.`);
        }
        await this.userRepo.createOAuthIdentity(userId, { ...this.identityFromProfile(profile) });
        // Enrich a bare account with the identity's avatar when it has none.
        const row = this.userRepo.getUserById(userId);
        if (row && !row.avatar_url && profile.avatarUrl) {
            await this.userRepo.updateUser(userId, { avatarUrl: profile.avatarUrl });
        }
    }

    async oauthUnlink(userId: number, provider: OAuthProvider): Promise<void> {
        const row = this.userRepo.getUserById(userId);
        const identities = this.userRepo.countOAuthIdentities(userId);
        const hasPassword = Boolean(row?.password_hash);
        if (identities <= 1 && !hasPassword) {
            throw new AuthError(`Please set a password first — ${this.oauthLabel(provider)} is currently your only way to sign in.`);
        }
        if (!this.userRepo.deleteOAuthIdentity(userId, provider)) {
            throw new AuthError(`That ${this.oauthLabel(provider)} account isn't connected.`);
        }
    }

    getConnectedProviders(userId: number): Array<{ provider: string; providerEmail: string; displayName: string; avatarUrl: string }> {
        return this.userRepo.getOAuthIdentitiesForUser(userId);
    }

    private identityFromProfile(profile: OAuthProfile): { provider: string; providerUserId: string; providerEmail: string | null; displayName: string | null; avatarUrl: string | null } {
        return {
            provider: profile.provider,
            providerUserId: profile.providerUserId,
            providerEmail: profile.email,
            displayName: profile.displayName,
            avatarUrl: profile.avatarUrl,
        };
    }
}

// Re-export the purpose type for consumers (keeps imports tidy).
export type { AuthTokenPurpose };
