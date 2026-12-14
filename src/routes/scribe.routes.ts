import { Router } from 'express';
import { createHmac, timingSafeEqual } from 'crypto';
import { Logger } from '../services/logger.service';
import { ScribeClient } from '../services/scribe.client';
import { reconcileScribeJob, maybePostInternalClipCard } from '../services/clip.studio.service';

/**
 * Scribe (the self-hosted clip/VOD cutter worker) webhook receiver.
 *
 * POST /hooks/scribe — Scribe POSTs the job object when it reaches
 * completed / failed / cancelled, with headers `X-Event`, `X-Job-Id` and
 * `X-Signature-256: sha256=<hex HMAC-SHA256 of the raw body>` (signed with
 * SCRIBE_WEBHOOK_SECRET). Public by design (same as /api/webhooks/ko-fi):
 * authenticity comes from the signature, verified against the raw body bytes
 * that express.json captured via its `verify` hook (req.rawBody holds the
 * exact bytes Scribe signed).
 *
 * Webhooks are a HINT — the ordinary flow polls /v1/jobs/{id} and this only
 * fast-paths the reconcile: when the payload carries an internal_clip_id (or
 * maps to a row by job id), the row is finalized + the MM card posted here so
 * nobody has to wait for a poll. Any failure is logged and swallowed; the
 * poll path stays the source of truth. Delivery semantics per the README:
 * any 2xx stops retries (up to 4 deliveries with backoff).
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

export function createScribeRouter(deps: { mainApp?: any } = {}): Router {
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

        // Fast-path: finalize the internal clip this job belongs to (best-effort;
        // the poll path stays the source of truth).
        try {
            const payload = (req.body || {}) as any;
            const job = payload?.job || null;
            const llmRepo = deps?.mainApp?.llmRepo;
            if (job?.id && llmRepo?.getInternalClipByJobId) {
                const clipId = job?.metadata?.internal_clip_id ? String(job.metadata.internal_clip_id) : '';
                const row = clipId ? llmRepo.getInternalClip(clipId) : llmRepo.getInternalClipByJobId(String(job.id));
                if (row) {
                    void (async () => {
                        await reconcileScribeJob(new ScribeClient(), llmRepo, row, job).catch(() => null);
                        const fresh = llmRepo.getInternalClip(String(row.id)) || row;
                        await maybePostInternalClipCard({
                            notifier: deps?.mainApp?.mattermostNotifier,
                            llmRepo,
                            row: fresh,
                        }).catch(() => null);
                        Logger.debug('ScribeWebhook', `Fast-path finalized internal clip | Context: { id: ${row.id}, job: ${job.id} }`);
                    })();
                }
            }
        } catch (err: any) {
            Logger.debug('ScribeWebhook', `Fast-path reconcile skipped | Context: ${err?.message || err}`);
        }
        return res.json({ ok: true });
    });

    return router;
}
