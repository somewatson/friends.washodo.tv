import { Router, Request, Response } from 'express';
import { AuthService } from '../services/auth.service';
import { csrfMiddleware, requireUserApi } from '../services/auth.middleware';
import { PushGateway } from '../services/push.service';
import { sendEmail, testEmailHtml } from '../services/email.service';
import { Logger } from '../services/logger.service';
import { UserRepository } from '../repositories/userRepository';
import { getEnvPrefix } from '../utils/env';

/**
 * Notification delivery management for the signed-in user:
 *  - browser push: subscribe / unsubscribe (VAPID public key read-only);
 *  - email alerts: enable / disable the email channel;
 *  - a "send me a test" endpoint that exercises the whole pipeline.
 */
export function createNotificationRouter(deps: { auth: AuthService; push: PushGateway; userRepo: UserRepository }): Router {
    const { auth, push, userRepo } = deps;
    const router = Router();

    router.use(csrfMiddleware);

    // Public read — the browser needs the key to build a subscription.
    router.get('/api/notifications/push/vapid-public-key', (_req: Request, res: Response) => {
        res.json({ key: push.publicKey, configured: push.isConfigured });
    });

    router.post('/api/notifications/push/subscribe', requireUserApi, (req: Request, res: Response) => {
        const { endpoint, keys } = (req.body || {}) as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
        const cleanEndpoint = String(endpoint || '').trim();
        if (!/^https:\/\/.+/.test(cleanEndpoint) && !/^http:\/\/localhost/.test(cleanEndpoint)) {
            return res.status(400).json({ error: 'A valid push endpoint (https) is required.' });
        }
        const p256dh = String(keys?.p256dh || '');
        const authKey = String(keys?.auth || '');
        if (!p256dh || !authKey) return res.status(400).json({ error: 'Missing subscription keys.' });

        userRepo.addPushSubscription((req as any).user.id, { endpoint: cleanEndpoint, p256dh, auth: authKey, userAgent: String(req.headers['user-agent'] || '').slice(0, 300) });
        res.json({ ok: true });
    });

    router.post('/api/notifications/push/unsubscribe', requireUserApi, (req: Request, res: Response) => {
        const endpoint = String((req.body || {}).endpoint || '');
        if (!endpoint) return res.status(400).json({ error: 'Missing endpoint.' });
        userRepo.removePushSubscription(endpoint);
        res.json({ ok: true });
    });

    router.post('/api/notifications/email/toggle', requireUserApi, (req: Request, res: Response) => {
        const enabled = Number((req.body || {}).enabled) === 1;
        userRepo.setEmailChannelActive((req as any).user.id, enabled);
        res.json({ ok: true, enabled });
    });

    router.post('/api/notifications/test', requireUserApi, async (req: Request, res: Response) => {
        const user = (req as any).user;
        const prefix = getEnvPrefix();
        let pushSent = 0;
        let emailSent = false;

        const subs = userRepo.getPushSubscriptionsForUser ? userRepo.getPushSubscriptionsForUser(user.id) : [];
        if (subs.length) {
            pushSent = await push.sendToSubscriptions(subs, {
                title: `${prefix}Test notification`,
                body: 'Push notifications are working. You will see one just like this when a streamer you follow goes live.',
                url: '/account',
            });
        }
        if (user.emailVerified && userRepo.isEmailChannelActive && userRepo.isEmailChannelActive(user.id)) {
            emailSent = await sendEmail({
                to: user.email,
                subject: `${prefix}Test notification from Washodo`,
                html: testEmailHtml(user.displayName),
            });
        }

        const detail = [];
        if (!push.isConfigured) detail.push('Web Push is not configured (VAPID keys missing).');
        else if (subs.length === 0) detail.push('No browser push subscription on this device.');
        if (!(user.emailVerified && userRepo.isEmailChannelActive?.(user.id))) detail.push('Email alerts are off or the address is unverified.');
        if (!pushSent && !emailSent) {
            Logger.warn('NOTIFY_TEST', `Test notification sent nothing for user ${user.id}.`);
        }
        res.json({ ok: true, pushSent, emailSent, detail });
    });

    return router;
}
