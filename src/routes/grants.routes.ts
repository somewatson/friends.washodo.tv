import { Router, Request, Response } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { GrantService } from '../services/grant.service';
import { Logger } from '../services/logger.service';

function tokenMatches(provided: string, expected: string): boolean {
    const a = createHash('sha256').update(String(provided || '')).digest();
    const b = createHash('sha256').update(String(expected)).digest();
    return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Third-party grant intake:
 *  - POST /api/webhooks/ko-fi — Ko-fi payment webhooks (subscriptions + shop
 *    orders). Public by design (Ko-fi sends no session); authenticity comes
 *    from the verification_token. Friendly errors tell the operator what to fix;
 *    accepted payloads always 200 so Ko-fi stops retrying.
 */
export function createGrantsRouter(deps: { grants: GrantService }): Router {
    const { grants } = deps;
    const router = Router();

    router.post('/api/webhooks/ko-fi', async (req: Request, res: Response) => {
        const expected = process.env.KO_FI_WEBHOOK_TOKEN || '';
        if (!expected) {
            Logger.warn('KO_FI', 'Webhook hit but KO_FI_WEBHOOK_TOKEN is not configured — refusing.');
            return res.status(400).json({ error: 'Ko-fi webhook is not configured on this instance.' });
        }
        const provided = String((req.body || {}).verification_token || '');
        if (!tokenMatches(provided, expected)) {
            Logger.warn('KO_FI', 'Rejected webhook with a bad verification token.');
            return res.status(403).json({ error: 'Invalid verification token.' });
        }
        const result = await grants.handleKoFiWebhook((req.body || {}) as Record<string, unknown>);
        return res.json({ ok: true, accepted: result.accepted, reason: result.reason || undefined });
    });

    return router;
}
