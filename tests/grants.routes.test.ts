import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { GrantRepository } from '../src/repositories/grantRepository';
import { UserRepository } from '../src/repositories/userRepository';
import { GrantService } from '../src/services/grant.service';
import { createGrantsRouter, forwardKoFiPayload } from '../src/routes/grants.routes';

let tmpPath: string;
let repo: UserRepository;
let grantRepo: GrantRepository;

const tokKey = 'KO_FI_WEBHOOK_TOKEN';

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `grants-routes-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    process.env[tokKey] = 'super-secret-ko-fi-token';
    repo = new UserRepository();
    await repo.init();
    grantRepo = new GrantRepository();
    await grantRepo.init();
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    delete process.env[tokKey];
});

function buildApp() {
    const grants = new GrantService(grantRepo, repo);
    const app = express();
    app.use(express.json());
    app.use(createGrantsRouter({ grants, grantRepo }));
    return app;
}

describe('Ko-fi webhook route', () => {
    it('refuses payloads with a bad or missing verification token', async () => {
        const app = buildApp();
        const wrong = await request(app).post('/api/webhooks/ko-fi').send({ verification_token: 'nope', type: 'Subscription', email: 'x@example.com' });
        expect(wrong.status).toBe(403);
        const none = await request(app).post('/api/webhooks/ko-fi').send({ type: 'Subscription', email: 'x@example.com' });
        expect(none.status).toBe(403);
    });

    it('accepts a subscription webhook for a known email and grants the tier', async () => {
        const user = await repo.createUser({ email: 'member@example.com', passwordHash: 'x', displayName: 'Member' });
        await repo.updateUser(user.id, { emailVerified: true });
        const app = buildApp();

        const res = await request(app).post('/api/webhooks/ko-fi').send({
            verification_token: 'super-secret-ko-fi-token',
            type: 'Subscription',
            email: 'member@example.com',
            tier_name: 'supporter',
            is_subscription_payment: 1,
            is_first_subscription_payment: true,
            timestamp: 1,
        });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ ok: true, accepted: true });
        expect(repo.getPublicUserById(user.id)!.tier).toBe('supporter');
    });

    it('queues unknown emails as pending claims', async () => {
        const res = await request(buildApp()).post('/api/webhooks/ko-fi').send({
            verification_token: 'super-secret-ko-fi-token',
            type: 'Shop Order',
            email: 'fresh@example.com',
            amount: 5,
        });
        expect(res.status).toBe(200);
        expect(res.body.accepted).toBe(true);
    });

    it('is inert when the webhook token is not configured', async () => {
        const old = process.env[tokKey];
        delete process.env[tokKey];
        const res = await request(buildApp()).post('/api/webhooks/ko-fi').send({ type: 'Subscription', email: 'x@example.com' });
        expect(res.status).toBe(400);
        process.env[tokKey] = old;
    });
});

describe('ko-fi forward targets', () => {
    afterEach(() => {
        grantRepo.listKoFiForwards().forEach((f) => grantRepo.deleteKoFiForward(f.id));
    });

    it('persists, lists, toggles and deletes forward targets', () => {
        const added = grantRepo.addKoFiForward({ label: 'staging', url: 'https://staging.example/api/webhooks/ko-fi', token: 'staging-secret' });
        expect(added).not.toBeNull();
        expect(grantRepo.listKoFiForwards()).toHaveLength(1);
        expect(grantRepo.getActiveKoFiForwards()).toHaveLength(1);

        grantRepo.setKoFiForwardActive(added!.id, false);
        expect(grantRepo.getActiveKoFiForwards()).toHaveLength(0);
        expect(grantRepo.listKoFiForwards()[0].is_active).toBe(false);

        expect(grantRepo.deleteKoFiForward(added!.id)).toBe(true);
        expect(grantRepo.listKoFiForwards()).toHaveLength(0);
    });

    it('rewrites the verification token per target, leaving the original payload untouched', async () => {
        const received: Array<Record<string, unknown>> = [];
        const deliver = async (target: any, payload: Record<string, unknown>) => { received.push({ ...payload }); };
        const original = { type: 'Subscription', email: 'a@example.com', verification_token: 'real-ko-fi-token' };

        const results = await forwardKoFiPayload(
            [
                { id: 1, label: 'staging', url: 'https://staging.example/api/webhooks/ko-fi', token: 'staging-secret', is_active: true, created_at: '' },
                { id: 2, label: 'dev', url: 'https://dev.example/api/webhooks/ko-fi', token: 'dev-secret', is_active: true, created_at: '' },
            ],
            original,
            deliver as any,
        );

        expect(results.every((r) => r.ok)).toBe(true);
        expect(received).toHaveLength(2);
        expect(received[0].verification_token).toBe('staging-secret');
        expect(received[1].verification_token).toBe('dev-secret');
        // The caller's payload object is never mutated.
        expect(original.verification_token).toBe('real-ko-fi-token');
    });

    it('summarizes per-target failures without throwing', async () => {
        const deliver = async () => { throw new Error('connection refused'); };
        const results = await forwardKoFiPayload(
            [{ id: 1, label: 'down', url: 'https://down.example/api/webhooks/ko-fi', token: 'x', is_active: true, created_at: '' }],
            { type: 'Donation' },
            deliver as any,
        );
        expect(results).toHaveLength(1);
        expect(results[0].ok).toBe(false);
        expect(results[0].error).toContain('connection refused');
    });
});
