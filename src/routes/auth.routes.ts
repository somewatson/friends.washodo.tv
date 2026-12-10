import { Router, Request, Response } from 'express';
import { AuthError, AuthService, SESSION_COOKIE } from '../services/auth.service';
import { rateLimitAllow } from '../utils/rateLimit';
import { clearSessionCookie, csrfMiddleware, csrfTokenFor, setSessionCookie } from '../services/auth.middleware';
import { Logger } from '../services/logger.service';
import { UMAMI_WEBSITE_ID, UMAMI_SCRIPT_URL } from '../services/umami.service';
import { getSupportEmail, getSupportDiscordUrl } from '../services/kofiSettings.service';

const ttlDays = () => Number(process.env.SESSION_TTL_DAYS) || 30;

/** Only allow same-site relative redirects (no open-redirect via `?next=`). */
function safeNext(raw: unknown): string {
    const value = String(raw || '');
    if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return '';
    return value;
}

/**
 * Sign-up / sign-in / verification / password reset, as plain server-rendered
 * forms (works without JS, like the warden login). All POSTs are CSRF-guarded;
 * abuse is bounded by the in-memory limiter.
 */
export function createAuthRouter(deps: { auth: AuthService; onSignup?: (user: { displayName: string; email: string }) => void }): Router {
    const { auth, onSignup } = deps;
    const router = Router();

    const env = () => process.env.APP_ENV || 'development';
    const umami = () => ({ umamiWebsiteId: UMAMI_WEBSITE_ID, umamiScriptUrl: UMAMI_SCRIPT_URL });
    const pageLocals = (req: Request, extra: Record<string, unknown> = {}) => ({
        env: env(),
        ...umami(),
        bodyAttrs: '',
        activeNav: '',
        csrf: csrfTokenFor(req),
        ...extra,
    });
    const ip = (req: Request) => String(req.ip || req.socket?.remoteAddress || 'unknown');

    // Sets the CSRF cookie on GETs, validates it on POSTs — before any page or API route.
    router.use(csrfMiddleware);

    // ----- pages ---------------------------------------------------------------

    router.get('/login', (req: Request, res: Response) => {
        res.render('auth/login', pageLocals(req, {
            error: String(req.query.error || ''),
            reset: req.query.reset === '1',
            next: safeNext(req.query.next),
            oauthProviders: auth.oauthConfiguredProviders(),
        }));
    });

    router.get('/signup', (req: Request, res: Response) => {
        res.render('auth/signup', pageLocals(req, {
            error: String(req.query.error || ''),
            oauthProviders: auth.oauthConfiguredProviders(),
            supportEmail: getSupportEmail(),
            supportDiscordUrl: getSupportDiscordUrl(),
        }));
    });

    router.get('/logout', async (req: Request, res: Response) => {
        await auth.logout(String(req.cookies?.[SESSION_COOKIE] || '')).catch(() => { /* non-critical */ });
        clearSessionCookie(res);
        res.redirect('/');
    });

    router.get('/verify-email', async (req: Request, res: Response) => {
        const token = String(req.query.token || '');
        const emailConfigured = Boolean(process.env.SMTP_HOST);
        if (token) {
            try {
                await auth.verifyEmail(token);
                return res.render('auth/verify-email', pageLocals(req, { verified: true }));
            } catch (err) {
                return res.render('auth/verify-email', pageLocals(req, {
                    error: err instanceof AuthError ? err.message : 'That verification link is invalid or has expired.',
                }));
            }
        }
        res.render('auth/verify-email', pageLocals(req, { sent: req.query.sent === '1', emailConfigured }));
    });

    router.get('/reset-password', (req: Request, res: Response) => {
        res.render('auth/reset-password', pageLocals(req, {
            sent: req.query.sent === '1',
            error: String(req.query.error || ''),
        }));
    });

    router.get('/reset-password/confirm', (req: Request, res: Response) => {
        const token = String(req.query.token || '');
        if (!token) return res.redirect('/reset-password');
        res.render('auth/reset-password-confirm', pageLocals(req, { token, error: String(req.query.error || '') }));
    });

    // ----- sign up / sign in -----------------------------------------------------

    router.post('/api/auth/signup', async (req: Request, res: Response) => {
        if (!rateLimitAllow(`signup:${ip(req)}`, 5, 60 * 60 * 1000)) {
            return res.status(429).json({ error: 'Too many signup attempts. Please wait a while and try again.' });
        }
        try {
            const { user } = await auth.register({
                email: String(req.body?.email || ''),
                password: String(req.body?.password || ''),
                displayName: String(req.body?.displayName || ''),
            });
            // Sign them straight in; the verification email tells them what to do next.
            const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 300) : '';
            const session = await auth.login({ email: user.email, password: String(req.body?.password || ''), userAgent: ua });
            setSessionCookie(res, session.token, ttlDays());
            // Crew ping (Mattermost, same channel as the homepage join form) —
            // fire-and-forget; a down target must never fail the signup.
            if (onSignup) {
                void Promise.resolve(onSignup(user)).catch((err: any) => {
                    Logger.warn('AUTH', `Signup notification failed | Context: ${err?.message || err}`);
                });
            }
            res.redirect('/verify-email?sent=1');
        } catch (err) {
            res.redirect(`/signup?error=${encodeURIComponent(err instanceof AuthError ? err.message : 'Signup failed. Please try again.')}`);
        }
    });

    router.post('/api/auth/login', async (req: Request, res: Response) => {
        if (!rateLimitAllow(`login:${ip(req)}:${String(req.body?.email || '').toLowerCase()}`, 10, 15 * 60 * 1000) ||
            !rateLimitAllow(`login-ip:${ip(req)}`, 30, 15 * 60 * 1000)) {
            return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' });
        }
        try {
            const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 300) : '';
            const { token, user } = await auth.login({
                email: String(req.body?.email || ''),
                password: String(req.body?.password || ''),
                userAgent: ua,
            });
            setSessionCookie(res, token, ttlDays());
            res.redirect(safeNext(req.body?.next) || '/account');
        } catch (err) {
            Logger.warn('AUTH', `Login failed (${ip(req)}) | Context: ${err instanceof AuthError ? err.message : 'unknown error'}`);
            res.redirect(`/login?error=${encodeURIComponent(err instanceof AuthError ? err.message : 'Sign in failed. Please try again.')}`);
        }
    });

    router.post('/api/auth/logout', async (req: Request, res: Response) => {
        await auth.logout(String(req.cookies?.[SESSION_COOKIE] || '')).catch(() => { /* non-critical */ });
        clearSessionCookie(res);
        res.json({ ok: true });
    });

    // ----- email verification ------------------------------------------------------

    router.post('/api/auth/verify-email', async (req: Request, res: Response) => {
        try {
            await auth.verifyEmail(String(req.body?.token || ''));
            res.redirect('/account?verified=1');
        } catch (err) {
            res.redirect(`/verify-email?error=${encodeURIComponent(err instanceof AuthError ? err.message : 'Verification failed.')}`);
        }
    });

    router.post('/api/auth/verify-email/resend', async (req: Request, res: Response) => {
        const user = (req as any).user;
        if (!user) return res.status(401).json({ error: 'Please sign in first.' });
        try {
            await auth.resendVerification(user.id);
            res.json({ ok: true });
        } catch (err) {
            res.status(400).json({ error: err instanceof AuthError ? err.message : 'Could not resend verification.' });
        }
    });

    // ----- password reset ------------------------------------------------------------

    router.post('/api/auth/reset-password/request', async (req: Request, res: Response) => {
        if (!rateLimitAllow(`reset:${ip(req)}`, 5, 15 * 60 * 1000)) {
            return res.status(429).json({ error: 'Too many requests. Please wait a few minutes.' });
        }
        // Generic path for both known and unknown addresses (no account enumeration).
        await auth.initiatePasswordReset(String(req.body?.email || '')).catch(() => { /* non-critical */ });
        res.redirect('/reset-password?sent=1');
    });

    router.post('/api/auth/reset-password/confirm', async (req: Request, res: Response) => {
        const token = String(req.body?.token || '');
        try {
            await auth.resetPassword(token, String(req.body?.password || ''));
            res.redirect('/login?reset=1');
        } catch (err) {
            res.redirect(`/reset-password/confirm?token=${encodeURIComponent(token)}&error=${encodeURIComponent(err instanceof AuthError ? err.message : 'Password reset failed.')}`);
        }
    });

    return router;
}
