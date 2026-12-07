import { Router, Request, Response } from 'express';
import { AuthError, AuthService, SESSION_COOKIE } from '../services/auth.service';
import { csrfMiddleware, csrfTokenFor, requireUserApi, requireUserPage } from '../services/auth.middleware';
import { OAuthProvider } from '../services/oauth.service';
import { UMAMI_WEBSITE_ID, UMAMI_SCRIPT_URL } from '../services/umami.service';

/**
 * The signed-in user's account area: profile, email verification state,
 * password management and connected sign-in methods. Session-guarded
 * (redirects to /login when signed out).
 */
export function createAccountRouter(deps: { auth: AuthService }): Router {
    const { auth } = deps;
    const router = Router();

    const env = () => process.env.APP_ENV || 'development';

    // CSRF cookie on every request; validate on every POST.
    router.use(csrfMiddleware);

    router.get('/account', requireUserPage, async (req: Request, res: Response) => {
        const user = (req as any).user;
        const connections = auth.getConnectedProviders(user.id);
        const connectedSet = new Set(connections.map((c) => c.provider));
        const oauthConnections = auth.oauthConfiguredProviders().map(({ provider, label }) => {
            const detail = connections.find((c) => c.provider === provider);
            return {
                provider,
                label,
                connected: connectedSet.has(provider),
                providerEmail: detail?.providerEmail || '',
                avatarUrl: detail?.avatarUrl || '',
            };
        });
        const flash = {
            verified: req.query.verified === '1',
            connected: req.query.connected === '1',
            justSignedUp: req.query.justSignedUp === '1',
        };
        res.render('account', {
            env: env(),
            umamiWebsiteId: UMAMI_WEBSITE_ID,
            umamiScriptUrl: UMAMI_SCRIPT_URL,
            bodyAttrs: ' data-loaded="true" data-route="account"',
            activeNav: 'account',
            user,
            oauthConnections,
            csrf: csrfTokenFor(req),
            flash,
        });
    });

    router.post('/api/account/profile', requireUserApi, async (req: Request, res: Response) => {
        try {
            const user = await auth.updateDisplayName((req as any).user.id, String(req.body?.displayName || ''));
            res.json({ ok: true, user });
        } catch (err) {
            res.status(400).json({ error: err instanceof AuthError ? err.message : 'Could not update your profile.' });
        }
    });

    router.post('/api/account/password', requireUserApi, async (req: Request, res: Response) => {
        try {
            await auth.changePassword(
                (req as any).user.id,
                String(req.body?.currentPassword || ''),
                String(req.body?.newPassword || ''),
                String(req.cookies?.[SESSION_COOKIE] || ''),
            );
            res.json({ ok: true, message: 'Password updated. Other devices have been signed out.' });
        } catch (err) {
            res.status(400).json({ error: err instanceof AuthError ? err.message : 'Could not change your password.' });
        }
    });

    router.post('/api/account/email/resend', requireUserApi, async (req: Request, res: Response) => {
        try {
            await auth.resendVerification((req as any).user.id);
            res.json({ ok: true });
        } catch (err) {
            res.status(400).json({ error: err instanceof AuthError ? err.message : 'Could not resend verification.' });
        }
    });

    router.post('/api/account/oauth/:provider/disconnect', requireUserApi, async (req: Request, res: Response) => {
        const provider = String(req.params.provider || '') as OAuthProvider;
        try {
            await auth.oauthUnlink((req as any).user.id, provider);
            res.json({ ok: true, message: `${auth.oauthLabel(provider)} disconnected.` });
        } catch (err) {
            res.status(400).json({ error: err instanceof AuthError ? err.message : 'Could not disconnect that sign-in method.' });
        }
    });

    return router;
}
