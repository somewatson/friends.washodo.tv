import { createHmac } from 'crypto';
import express from 'express';
import request from 'supertest';
import { createScribeRouter, verifyScribeSignature } from '../src/routes/scribe.routes';

const secretKey = 'SCRIBE_WEBHOOK_SECRET';
const secret = 'secret-webhook-key-for-ward';

function buildApp(secretValue?: string) {
    const app = express();
    // Mirror server.ts: express.json() captures the raw bytes on req.rawBody.
    app.use(express.json({ verify: (req: any, _res: any, buf: Buffer) => { (req.rawBody = buf); } }));
    app.use(createScribeRouter());
    if (secretValue !== undefined) process.env[secretKey] = secretValue;
    else delete process.env[secretKey];
    return app;
}

function sign(body: object, s: string): string {
    return 'sha256=' + createHmac('sha256', s).update(JSON.stringify(body)).digest('hex');
}

describe('verifyScribeSignature', () => {
    const body = Buffer.from('{"a":1}');
    const good = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
    it('accepts a correct signature', () => expect(verifyScribeSignature(body, good, secret)).toBe(true));
    it('rejects a wrong signature', () => expect(verifyScribeSignature(body, good + 'ff', secret)).toBe(false));
    it('rejects missing header / secret / body', () => {
        expect(verifyScribeSignature(body, '', secret)).toBe(false);
        expect(verifyScribeSignature(body, good, '')).toBe(false);
        expect(verifyScribeSignature(Buffer.alloc(0), good, secret)).toBe(false);
    });
});

describe('Scribe webhook route', () => {
    it('refuses when SCRIBE_WEBHOOK_SECRET is unset', async () => {
        const app = buildApp(undefined);
        const res = await request(app).post('/hooks/scribe').send({ event: 'job.completed' });
        expect(res.status).toBe(400);
    });

    it('rejects a missing or bad signature', async () => {
        const app = buildApp(secret);
        const body = { event: 'job.completed', job: { id: 'abc' } };
        const none = await request(app).post('/hooks/scribe').set('X-Event', 'job.completed').send(body);
        expect(none.status).toBe(401);
        const bad = await request(app).post('/hooks/scribe').set('X-Signature-256', 'sha256=deadbeef').send(body);
        expect(bad.status).toBe(401);
    });

    it('accepts a validly-signed webhook (200, ok true)', async () => {
        const app = buildApp(secret);
        const body = { event: 'job.completed', job: { id: 'abc123' } };
        const res = await request(app)
            .post('/hooks/scribe')
            .set('X-Event', 'job.completed')
            .set('X-Job-Id', 'abc123')
            .set('X-Signature-256', sign(body, secret))
            .send(body);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ ok: true });
    });

    it('rejects a valid-looking signature signed with a different secret', async () => {
        const app = buildApp('a-different-secret');
        const body = { event: 'job.failed' };
        const res = await request(app).post('/hooks/scribe').set('X-Signature-256', sign(body, secret)).send(body);
        expect(res.status).toBe(401);
    });
});
