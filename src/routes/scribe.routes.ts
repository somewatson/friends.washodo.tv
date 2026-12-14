import { Router } from 'express';
import { createHmac, timingSafeEqual } from 'crypto';
import { Logger } from '../services/logger.service';

/**
 * Scribe (the self-hosted clip/VOD cutter worker) webhook receiver.
 *
 * POST /hooks/scribe — Scribe POSTs the job object when it reaches
 * completed / failed / cancelled, with headers `X-Event`, `X-Job-Id` and
 * `X-Signature-256: sha256=<hex HMAC-SHA256 of the raw body>` (signed with
 * SCRIBE_WEBHOOK_SECRET). Public by design (same as /api/webhooks/ko-fi):
 * authenticity comes from the signature, verified against the raw body bytes
 * that express.json captured via its `verify` hook (res.body stays parsed for
 * any later handler; req.rawBody holds the exact bytes Scribe signed).
 *
 * Webhooks are a *hint* — the ordinary flow polls Scribe's /v1/jobs/{id} and
 * the webhook only fast-paths completion (Phase 3: reconcile the internal_clips
 * row here). Delivery semantics per the Scribe README: any 2xx stops retries,
 * delivery is attempted up to 4 times with backoff.
 */

/** Constant-time verify of Scribe's X-Signature-256 over the raw body bytes. */
export function verifyScribeSignature(rawBody: Buffer | string, header: string | undefined | null, secret: string): boolean {
    if (!header || !secret || !rawBody) return false;
    try {
        const raw = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody));
        const expected = Buffer.from('sha256=' + createHmac('sha256', secret).update(raw).digest('hex'));
        const got = Buffer.from(header);
        return got.length === expected.length && timingSafeEqual(got, expected);
    } catch {
        return false;
    }
}

export function createScribeRouter(): Router {
    const router = Router();

    router.post('/hooks/scribe', (req, res) => {
        const secret = process.env.SCRIBE_WEBHOOK_SECRET || '';
        if (!secret) {
            Logger.warn('ScribeWebhook', 'Webhook hit but SCRIBE_WEBHOOK_SECRET is not set — refusing.');
            return res.status(400).json({ error: 'Scribe webhook is not configured on this instance.' });
        }
        const event = String(req.headers['x-event'] || '').slice(0, 60);
        const jobId = String(req.headers['x-job-id'] || '').slice(0, 80);
        const sig = req.headers['x-signature-256'];

        if (!verifyScribeSignature((req as any).rawBody || Buffer.from(JSON.stringify(req.body || {})), typeof sig === 'string' ? sig : '', secret)) {
            Logger.warn('ScribeWebhook', `Rejected webhook with a bad signature | Context: { event: ${event}, job: ${jobId} }`);
            return res.status(401).json({ error: 'Invalid signature.' });
        }
        const bytes = Buffer.isBuffer((req as any).rawBody)
            ? ((req as any).rawBody as Buffer).length
            : Buffer.byteLength(JSON.stringify(req.body || {}));
        Logger.info('ScribeWebhook', `Verified ${event || 'job'} webhook | Context: { event: ${event}, job: ${jobId}, bytes: ${bytes} }`);
        // Phase 3: reconcile the internal_clips row here (fast-path). Until
        // then the poller in scribe.client/clip.studio remains the source of
        // truth, and this receiver only acknowledges delivery.
        return res.json({ ok: true });
    });

    return router;
}
