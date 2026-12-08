import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { GrantRepository } from '../src/repositories/grantRepository';
import { UserRepository } from '../src/repositories/userRepository';
import { GrantService } from '../src/services/grant.service';

let tmpPath: string;
let grantRepo: GrantRepository;
let userRepo: UserRepository;
let service: GrantService;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `grants-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    grantRepo = new GrantRepository();
    await grantRepo.init();
    userRepo = new UserRepository();
    await userRepo.init();
    service = new GrantService(grantRepo, userRepo);
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

beforeEach(async () => {
    const cleaner = new DatabaseSync(tmpPath);
    cleaner.exec('DELETE FROM pending_grants');
    cleaner.exec('DELETE FROM channel_point_redemptions');
    cleaner.exec('DELETE FROM channel_point_rewards');
    cleaner.exec('DELETE FROM ko_fi_rewards');
    cleaner.exec('DELETE FROM tier_grants');
    cleaner.exec('DELETE FROM user_oauth_identities');
    cleaner.exec('DELETE FROM users');
    cleaner.close();
});

async function makeUser(email = 'fan@example.com') {
    const u = await userRepo.createUser({ email, passwordHash: 'x', displayName: 'Fan' });
    return userRepo.getPublicUserById(u.id)!;
}

describe('effective tier computation', () => {
    it('starts free and upgrades on a grant', async () => {
        const user = await makeUser();
        expect(user.tier).toBe('free');
        await service.applyGrant({ userId: user.id, source: 'ko-fi', sourceRef: 'ko-fi:sub:fan@example.com', tier: 'supporter', days: 30 });
        const after = userRepo.getPublicUserById(user.id)!;
        expect(after.tier).toBe('supporter');
        expect(userRepo.getUserById(user.id)?.tier_expires_at).toBeTruthy();
    });

    it('the strongest active grant wins (vip beats supporter)', async () => {
        const user = await makeUser();
        await service.applyGrant({ userId: user.id, source: 'ko-fi', sourceRef: 'a', tier: 'supporter', days: 30 });
        await service.applyGrant({ userId: user.id, source: 'channel_points', sourceRef: 'b', tier: 'vip', days: 30 });
        expect(userRepo.getPublicUserById(user.id)!.tier).toBe('vip');
    });

    it('a manual Warden grant overrides the rest, even when a grant lapses', async () => {
        const user = await makeUser();
        await service.applyGrant({ userId: user.id, source: 'manual', sourceRef: 'manual:123', tier: 'supporter', expiresAt: null });
        await service.applyGrant({ userId: user.id, source: 'ko-fi', sourceRef: 'ko-fi:sub:x', tier: 'vip', days: 30 });
        expect(userRepo.getPublicUserById(user.id)!.tier).toBe('supporter');
    });

    it('an expired grant stops counting (the daily sweep demotes)', async () => {
        const user = await makeUser();
        await service.applyGrant({ userId: user.id, source: 'ko-fi', sourceRef: 'ko-fi:sub:z', tier: 'supporter', expiresAt: new Date(Date.now() - 1000).toISOString() });
        // Active grants are only non-expired; the recompute already drops it.
        expect(userRepo.getPublicUserById(user.id)!.tier).toBe('free');
        const fixed = await service.revokeExpired();
        expect(typeof fixed).toBe('number');
    });

    it('a renewal with the same ref extends instead of duplicating', async () => {
        const user = await makeUser();
        await service.applyGrant({ userId: user.id, source: 'stripe', sourceRef: 'stripe:sub_1', tier: 'supporter', days: 30 });
        await service.applyGrant({ userId: user.id, source: 'stripe', sourceRef: 'stripe:sub_1', tier: 'supporter', days: 40 });
        const rows = grantRepo.getGrantsForUser(user.id);
        expect(rows.filter((r) => r.source_ref === 'stripe:sub_1')).toHaveLength(1);
    });
});

describe('pending claims', () => {
    it('resolves and ignores claims', async () => {
        const user = await makeUser('claimant@example.com');
        grantRepo.addPendingGrant({ source: 'ko-fi', sourceRef: 'ko-fi:sub:nomatch', email: 'nomatch@example.com', tier: 'supporter' });
        const pending = grantRepo.getPendingGrants();
        expect(pending).toHaveLength(1);
        expect(await service.resolvePending(pending[0].id, user.id)).toBe(true);
        expect(grantRepo.getPendingGrants()).toHaveLength(0);
        expect(userRepo.getPublicUserById(user.id)!.tier).toBe('supporter');
    });
});

describe('grant ledger + revoke', () => {
    it('lists grants and revoking one recomputes the effective tier', async () => {
        const user = await makeUser('ledger@example.com');
        await service.applyGrant({ userId: user.id, source: 'ko-fi', sourceRef: 'ko-fi:sub:ledger', tier: 'supporter', days: 30 });
        const rows = grantRepo.listGrantsWithUsers(10);
        expect(rows).toHaveLength(1);
        expect(rows[0].email).toBe('ledger@example.com');
        expect(rows[0].tier).toBe('supporter');

        expect(await service.revokeGrant(rows[0].id)).toMatchObject({ ok: true });
        expect(userRepo.getPublicUserById(user.id)!.tier).toBe('free');
    });
});

describe('Ko-fi webhooks', () => {
    it('grants a matching subscription and extends on renewal', async () => {
        const user = await makeUser('ko@example.com');
        userRepo.updateUser(user.id, { emailVerified: true });

        const pay = { type: 'Subscription', email: 'ko@example.com', tier_name: 'supporter', is_subscription_payment: 1, is_first_subscription_payment: true, timestamp: 1 };
        expect(await service.handleKoFiWebhook(pay)).toMatchObject({ accepted: true });
        expect(userRepo.getPublicUserById(user.id)!.tier).toBe('supporter');
        expect(grantRepo.getGrantsForUser(user.id).filter((g) => g.source === 'ko-fi')).toHaveLength(1);

        // Renewal (same ref) — still one grant, still supporter.
        await service.handleKoFiWebhook({ ...pay, timestamp: 2 });
        expect(grantRepo.getGrantsForUser(user.id).filter((g) => g.source === 'ko-fi')).toHaveLength(1);
    });

    it('queues an unmatched email for the Warden pending list', async () => {
        const r = await service.handleKoFiWebhook({ type: 'Subscription', email: 'nobody@example.com', tier: 'supporter', is_subscription_payment: 1 });
        expect(r.accepted).toBe(true);
        expect(grantRepo.getPendingGrants()).toHaveLength(1);
    });

    it('ignores donations', async () => {
        expect((await service.handleKoFiWebhook({ type: 'Donation', email: 'ko@example.com', amount: 5 })).accepted).toBe(false);
    });
});

describe('Twitch channel points', () => {
    it('grants users with a linked Twitch login and queues the rest', async () => {
        const user = await makeUser('cp@example.com');
        userRepo.createOAuthIdentity(user.id, { provider: 'twitch', providerUserId: 'tw-1', displayName: 'alice' });
        grantRepo.addChannelPointReward({ title: 'Upgrade to Tier 1', rewardId: '', tier: 'supporter', days: 30 });

        grantRepo.insertChannelPointRedemption({ msgId: 'n1', username: 'alice', rewardTitle: 'Upgrade to Tier 1', rewardId: '', redeemedAt: new Date().toISOString() });
        grantRepo.insertChannelPointRedemption({ msgId: 'n2', username: 'stranger', rewardTitle: 'Upgrade to Tier 1', rewardId: '', redeemedAt: new Date().toISOString() });

        expect(await service.processChannelPointRedemptions()).toBe(2);
        expect(userRepo.getPublicUserById(user.id)!.tier).toBe('supporter');
        expect(grantRepo.getUnprocessedRedemptions(5)).toHaveLength(0);
        expect(grantRepo.getPendingGrants()).toHaveLength(1);
    });
});
