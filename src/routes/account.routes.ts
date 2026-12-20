import { Router, Request, Response } from 'express';
import { AuthError, AuthService, SESSION_COOKIE } from '../services/auth.service';
import { csrfMiddleware, csrfTokenFor, requireUserApi, requireUserPage } from '../services/auth.middleware';
import { OAuthProvider } from '../services/oauth.service';
import { UserRepository } from '../repositories/userRepository';
import { UMAMI_WEBSITE_ID, UMAMI_SCRIPT_URL } from '../services/umami.service';
import { getSupportEmail, getSupportDiscordUrl } from '../services/kofiSettings.service';

/**
 * The signed-in user's account area: profile, email verification, password,
 * sign-in methods, streamer follows and notification prefs. Session-guarded
 * (redirects to /login when signed out).
 */
export function createAccountRouter(deps: {
    auth: AuthService;
    userRepo: UserRepository;
    getTrackedStreamers: () => Promise<Array<{ username: string }>>;
    getVapidPublicKey: () => string;
    getTiers: () => Array<{ slug: string; name: string; price_cents: number; daily_post_limit: number }>;
    isBillingEnabled: () => boolean;
    streamerAccessRepo?: any;
}): Router {
    const { auth, userRepo, getTrackedStreamers, getVapidPublicKey, getTiers, isBillingEnabled } = deps;
    const router = Router();

    const env = () => process.env.APP_ENV || 'development';

    const trackedSet = async () => new Set((await getTrackedStreamers()).map((s) => String(s.username || '').toLowerCase()));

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

        const [follows, trackedStreamers] = await Promise.all([
            userRepo.getFollowsForUser(user.id),
            getTrackedStreamers(),
        ]);

        // Creator tools: which pages this user operates, and which tracked
        // channels they could claim (their Twitch login matching or not).
        const accessRepo = deps.streamerAccessRepo;
        let creatorTools = { enabled: Boolean(accessRepo), hasTwitch: false, pages: [] as Array<{ username: string; verifiedAt: string }>, claimable: [] as Array<{ username: string; mayClaim: boolean; pending: boolean }> };
        if (accessRepo?.getVerificationsForUser) {
            const identities = userRepo.getOAuthIdentitiesForUser(user.id) || [];
            const twitchLogins = identities.filter((i: any) => i.provider === 'twitch').map((i: any) => String(i.displayName || '').toLowerCase()).filter(Boolean);
            creatorTools.hasTwitch = twitchLogins.length > 0;
            creatorTools.pages = (accessRepo.getVerificationsForUser(user.id) || []).map((v: any) => ({ username: String(v.username || ''), verifiedAt: String(v.verifiedAt || '') }));
            const ownedSet = new Set(creatorTools.pages.map((p) => p.username));
            const pendingSet = new Set((accessRepo.getClaimsForUser ? accessRepo.getClaimsForUser(user.id) : [])
                .filter((c: any) => c.status === 'pending').map((c: any) => String(c.username || '')));
            for (const s of trackedStreamers || []) {
                const name = String(s?.username || '').toLowerCase();
                if (!name || ownedSet.has(name)) continue;
                creatorTools.claimable.push({ username: name, mayClaim: twitchLogins.includes(name), pending: pendingSet.has(name) });
            }
        }

        res.render('account', {
            env: env(),
            umamiWebsiteId: UMAMI_WEBSITE_ID,
            umamiScriptUrl: UMAMI_SCRIPT_URL,
            bodyAttrs: ' data-loaded="true" data-route="account"',
            activeNav: 'account',
            user,
            tierExpiresAt: userRepo.getUserById(user.id)?.tier_expires_at || null,
            supportEmail: getSupportEmail(),
            supportDiscordUrl: getSupportDiscordUrl(),
            oauthConnections,
            follows,
            trackedStreamers,
            creatorTools,
            pushEnabled: userRepo.countPushSubscriptions(user.id) > 0,
            emailAlerts: userRepo.isEmailChannelActive(user.id),
            vapidPublicKey: getVapidPublicKey(),
            tiers: getTiers(),
            billingEnabled: isBillingEnabled(),
            csrf: csrfTokenFor(req),
            flash: {
                verified: req.query.verified === '1',
                connected: req.query.connected === '1',
                billing: req.query.billing === '1',
                justSignedUp: req.query.justSignedUp === '1',
            },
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

    // ----- follows ---------------------------------------------------------------

    router.post('/api/account/follows/add', requireUserApi, async (req: Request, res: Response) => {
        const streamer = String(req.body?.streamer || '').trim();
        const low = streamer.toLowerCase();
        if (!low || !(await trackedSet()).has(low)) {
            return res.status(400).json({ error: 'That streamer is not on the network yet.' });
        }
        userRepo.addFollow((req as any).user.id, low);
        res.json({ ok: true, streamer: low });
    });

    router.post('/api/account/follows/remove', requireUserApi, async (req: Request, res: Response) => {
        const streamer = String(req.body?.streamer || '').trim();
        if (!streamer) return res.status(400).json({ error: 'Missing streamer.' });
        userRepo.removeFollow((req as any).user.id, streamer);
        res.json({ ok: true });
    });

    router.post('/api/account/follows/toggle', requireUserApi, async (req: Request, res: Response) => {
        const streamer = String(req.body?.streamer || '').trim();
        const low = streamer.toLowerCase();
        if (!low || !(await trackedSet()).has(low)) {
            return res.status(400).json({ error: 'That streamer is not on the network yet.' });
        }
        const following = userRepo.hasFollow((req as any).user.id, low);
        if (following) userRepo.removeFollow((req as any).user.id, low);
        else userRepo.addFollow((req as any).user.id, low, {});
        res.json({ ok: true, following: !following, streamer: low });
    });

    router.post('/api/account/follows/:username/settings', requireUserApi, async (req: Request, res: Response) => {
        const streamer = String(req.params.username || '').toLowerCase();
        const body = (req.body || {}) as { notifyTwitch?: string | number; notifyYoutube?: string | number };
        if (!streamer || !userRepo.hasFollow((req as any).user.id, streamer)) {
            return res.status(404).json({ error: 'Not following that streamer.' });
        }
        const flags: { notifyTwitch?: boolean; notifyYoutube?: boolean } = {};
        if (body.notifyTwitch !== undefined) flags.notifyTwitch = Number(body.notifyTwitch) === 1;
        if (body.notifyYoutube !== undefined) flags.notifyYoutube = Number(body.notifyYoutube) === 1;
        userRepo.updateFollowFlags((req as any).user.id, streamer, flags);
        res.json({ ok: true });
    });

    return router;
}
