import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { GrantRepository } from '../src/repositories/grantRepository';
import { UserRepository } from '../src/repositories/userRepository';
import { GrantService } from '../src/services/grant.service';
import { createGrantsRouter } from '../src/routes/grants.routes';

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
    app.use(createGrantsRouter({ grants }));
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
