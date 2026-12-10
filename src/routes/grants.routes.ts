import { Router, Request, Response } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import axios from 'axios';
import { GrantService } from '../services/grant.service';
import { GrantRepository, KoFiForwardRow } from '../repositories/grantRepository';
import { Logger } from '../services/logger.service';

function tokenMatches(provided: string, expected: string): boolean {
    const a = createHash('sha256').update(String(provided || '')).digest();
    const b = createHash('sha256').update(String(expected)).digest();
    return a.length === b.length && timingSafeEqual(a, b);
}

const DEFAULT_TIMEOUT_MS = 10000;

/** The webhook URL of THIS instance (for the self-forward guard). */
function ownWebhookUrl(): string {
    return `${process.env.BASE_URL || ''}/api/webhooks/ko-fi`;
}

export type KoFiDeliverer = (target: KoFiForwardRow, body: Record<string, unknown>) => Promise<unknown>;

async function deliverForward(target: KoFiForwardRow, body: Record<string, unknown>): Promise<unknown> {
    return axios.post(target.url, body, {
        headers: { 'Content-Type': 'application/json' },
        timeout: DEFAULT_TIMEOUT_MS,
    });
}

/**
 * Fan a verified Ko-fi payload out to every configured target. Each target's
 * body carries THAT target's own verification token (the payload's real Ko-fi
 * token never leaves this instance — rewrites happen here, in one place).
 * Targets are delivered independently (a slow/down target never blocks the
 * others) and failures are summarized for the caller to log.
 */
export async function forwardKoFiPayload(
    targets: KoFiForwardRow[],
    payload: Record<string, unknown>,
    deliver: KoFiDeliverer = deliverForward,
): Promise<Array<{ label: string; url: string; ok: boolean; error?: string }>> {
    const results: Array<{ label: string; url: string; ok: boolean; error?: string }> = [];
    for (const target of targets) {
        const body = { ...payload, verification_token: target.token };
        try {
            await deliver(target, body);
            results.push({ label: target.label, url: target.url, ok: true });
        } catch (err: any) {
            results.push({ label: target.label, url: target.url, ok: false, error: err?.message || String(err) });
        }
    }
    return results;
}

/**
 * Third-party grant intake:
 *  - POST /api/webhooks/ko-fi — Ko-fi payment webhooks (subscriptions + shop
 *    orders). Public by design (Ko-fi sends no header); authenticity comes
 *    from the verification_token. Friendly errors tell the operator what to fix;
 *    accepted payloads always 200 so Ko-fi stops retrying.
 *
 * After a payload passes verification it is ALSO fanned out (fire-and-forget)
 * to the admin-configured forward targets (e.g. staging / dev) so those
 * environments observe the real flow with their own tokens. Forwarding never
 * blocks the response.
 */
export function createGrantsRouter(deps: { grants: GrantService; grantRepo?: GrantRepository }): Router {
    const { grants, grantRepo } = deps;
    const router = Router();

    router.post('/api/webhooks/ko-fi', async (req: Request, res: Response) => {
        const expected = process.env.KO_FI_WEBHOOK_TOKEN || '';
        if (!expected) {
            Logger.warn('KO_FI', 'Webhook hit but KO_FI_WEBHOOK_TOKEN is not configured — refusing.');
            return res.status(400).json({ error: 'Ko-fi webhook is not configured on this instance.' });
        }
        const payload = (req.body || {}) as Record<string, unknown>;
        const provided = String(payload.verification_token || '');
        if (!tokenMatches(provided, expected)) {
            Logger.warn('KO_FI', 'Rejected webhook with a bad verification token.');
            return res.status(403).json({ error: 'Invalid verification token.' });
        }
        const result = await grants.handleKoFiWebhook(payload);

        // Fan out to admin-configured targets. Skipping is a deliberate choice:
        // a target URL equal to this instance's own webhook would loop forever,
        // so it is refused at the panel AND ignored here (defense in depth).
        const forwards = grantRepo?.getActiveKoFiForwards ? grantRepo.getActiveKoFiForwards() : [];
        const own = ownWebhookUrl();
        const targets = forwards.filter((f) => f.url && f.url !== own);
        if (targets.length) {
            void forwardKoFiPayload(targets, payload).then((results) => {
                for (const r of results) {
                    if (r.ok) Logger.info('KO_FI_FWD', `Forwarded verified ko-fi webhook to ${r.label} | Context: ${r.url}`);
                    else Logger.warn('KO_FI_FWD', `Forward failed to ${r.label} | Context: ${r.error}`);
                }
            });
            Logger.info('KO_FI', `Fanning out verified ko-fi webhook to ${targets.length} forward target(s).`);
        }

        return res.json({ ok: true, accepted: result.accepted, reason: result.reason || undefined });
    });

    return router;
}
