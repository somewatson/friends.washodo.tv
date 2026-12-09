import { Router, Request, Response } from 'express';
import { randomBytes } from 'node:crypto';
import { AuthError, AuthService } from '../services/auth.service';
import { cookieOptions, setSessionCookie } from '../services/auth.middleware';
import { OAuthProvider, OAUTH_PROVIDERS } from '../services/oauth.service';
import { Logger } from '../services/logger.service';

const OAUTH_STATE_COOKIE = 'oauth_state';
const STATE_TTL_MS = 10 * 60 * 1000;

const ttlDays = () => Number(process.env.SESSION_TTL_DAYS) || 30;

function parseProvider(raw: string): OAuthProvider | null {
    return (OAUTH_PROVIDERS as readonly string[]).includes(raw) ? (raw as OAuthProvider) : null;
}

/**
 * Third-party sign-in / account-linking (Twitch, Discord, Google).
 *
 * GET  /api/auth/oauth/:provider/start    - issue a `state` cookie + redirect to
 *                                           the provider's consent screen.
 * GET  /api/auth/oauth/:provider/callback - verify state, exchange the code, then
 *                                           sign in (or link to the current
 *                                           session's user).
 *
 * The callback decides between "link to the signed-in user" and "sign in a new
 * visitor" purely from the session cookie, so no intent needs encoding in state.
 */
export function createOAuthRouter(deps: { auth: AuthService; onSignup?: (user: { displayName: string; email: string }) => void }): Router {
    const { auth, onSignup } = deps;
    const router = Router();

    const fail = (res: Response, message: string) => res.redirect(`/login?error=${encodeURIComponent(message)}`);

    router.get('/api/auth/oauth/:provider/start', (req: Request, res: Response) => {
        const provider = parseProvider(String(req.params.provider || ''));
        if (!provider) return fail(res, 'That sign-in option is not supported.');
        if (!auth.oauthIsConfigured(provider)) return fail(res, `${auth.oauthLabel(provider)} sign-in is not configured yet.`);

        const state = randomBytes(24).toString('base64url');
        res.cookie(OAUTH_STATE_COOKIE, state, cookieOptions({ maxAge: STATE_TTL_MS }));

        const url = auth.oauthAuthorizeUrl(provider, state);
        if (!url) return fail(res, `${auth.oauthLabel(provider)} sign-in is not configured yet.`);
        return res.redirect(url);
    });

    router.get('/api/auth/oauth/:provider/callback', async (req: Request, res: Response) => {
        const provider = parseProvider(String(req.params.provider || ''));
        const { code, state, error } = req.query as { code?: string; state?: string; error?: string };
        const clearStateCookie = () => res.clearCookie(OAUTH_STATE_COOKIE, cookieOptions());

        if (!provider) {
            clearStateCookie();
            return fail(res, 'That sign-in option is not supported.');
        }
        if (error) {
            clearStateCookie();
            Logger.warn('OAuth', `Provider returned an error for ${provider} | Context: ${error}`);
            return fail(res, 'You cancelled the sign-in. Nothing was changed.');
        }
        if (!code || typeof state !== 'string' || state !== req.cookies?.[OAUTH_STATE_COOKIE]) {
            clearStateCookie();
            return fail(res, 'That sign-in link was invalid or expired. Please try again.');
        }
        clearStateCookie();

        try {
            const signedInUser = (req as any).user;
            if (signedInUser) {
                await auth.oauthLink(signedInUser.id, provider, code);
                return res.redirect('/account?connected=1');
            }

            const { token, user, created } = await auth.oauthCompleteSignIn(provider, code);
            setSessionCookie(res, token, ttlDays());
            // New OAuth accounts ping the crew channel too (fire-and-forget).
            if (created && onSignup) {
                void Promise.resolve(onSignup(user)).catch((err: any) => {
                    Logger.warn('AUTH', `OAuth signup notification failed | Context: ${err?.message || err}`);
                });
            }
            return res.redirect('/account');
        } catch (err) {
            const message = err instanceof AuthError
                ? err.message
                : err instanceof Error ? err.message : 'Sign-in failed. Please try again.';
            Logger.warn('OAuth', `Callback failed for ${provider} | Context: ${message}`);
            return fail(res, message);
        }
    });

    return router;
}
