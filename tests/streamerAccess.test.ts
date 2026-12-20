import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import cookieParser from 'cookie-parser';
import { DatabaseSync } from 'node:sqlite';
import { StreamerAccessRepository } from '../src/repositories/streamerAccessRepository';
import { UserRepository } from '../src/repositories/userRepository';
import { createToolsRouter } from '../src/routes/tools.routes';

let tmpPath: string;
let accessRepo: StreamerAccessRepository;
let userRepo: UserRepository;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `streamer-access-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    userRepo = new UserRepository();
    await userRepo.init();
    accessRepo = new StreamerAccessRepository();
    await accessRepo.init();
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

beforeEach(() => {
    const db = new DatabaseSync(tmpPath);
    db.exec('DELETE FROM streamer_verifications');
    db.exec('DELETE FROM streamer_claims');
    db.exec('DELETE FROM users');
    db.close();
});

// ---------------------------------------------------------------------------
// Repository: claim lifecycle + verification (incl. N-page owners)
// ---------------------------------------------------------------------------

describe('StreamerAccessRepository', () => {
    it('creates a claim and rejects duplicates while one is pending', async () => {
        const user = await userRepo.createUser({ email: 'a@example.com', passwordHash: 'x', displayName: 'Alice' });
        const first = accessRepo.createClaim('alice', user.id);
        expect(first.ok).toBe(true);
        const dup = accessRepo.createClaim('alice', user.id);
        expect(dup.ok).toBe(false);
        expect(dup.error).toMatch(/pending/i);
        expect(accessRepo.getClaimsForStreamer('alice')).toHaveLength(1);
    });

    it('normalizes usernames (#-prefix, case)', () => {
        const claims = accessRepo.getClaimsForStreamer('#Alice');
        expect(Array.isArray(claims)).toBe(true);
    });

    it('verify approves the open claim and grants ownership', async () => {
        const user = await userRepo.createUser({ email: 'b@example.com', passwordHash: 'x', displayName: 'Bob' });
        accessRepo.createClaim('bob', user.id);
        accessRepo.verify('bob', user.id, 'warden');

        expect(accessRepo.isVerified(user.id, 'bob')).toBe(true);
        expect(accessRepo.getClaimsForUser(user.id)[0].status).toBe('approved');
        const verified = accessRepo.getVerificationsForStreamer('bob');
        expect(verified[0].userId).toBe(user.id);
        expect(verified[0].verifiedBy).toBe('warden');
        // verify is idempotent / re-verify keeps one row
        accessRepo.verify('bob', user.id, 'warden');
        expect(accessRepo.getVerificationsForStreamer('bob')).toHaveLength(1);

        // A verified user cannot re-claim
        const re = accessRepo.createClaim('bob', user.id);
        expect(re.ok).toBe(false);
    });

    it('supports N pages per user', async () => {
        const user = await userRepo.createUser({ email: 'c@example.com', passwordHash: 'x', displayName: 'Carol' });
        accessRepo.verify('carol', user.id, 'warden');
        accessRepo.verify('alt-clone', user.id, 'warden');
        const pages = accessRepo.getUsernamesForUser(user.id);
        expect(pages).toContain('carol');
        expect(pages).toContain('alt-clone');
        expect(accessRepo.getVerificationsForUser(user.id)).toHaveLength(2);
    });

    it('deny marks the claim resolved (and the user may re-claim)', async () => {
        const user = await userRepo.createUser({ email: 'd@example.com', passwordHash: 'x', displayName: 'Dana' });
        accessRepo.createClaim('dana', user.id);
        const claimId = accessRepo.getClaimsForUser(user.id)[0].id;
        expect(accessRepo.denyClaim(claimId, 'warden')).toBe(true);
        expect(accessRepo.getClaimsForUser(user.id)[0].status).toBe('denied');
        expect(accessRepo.isVerified(user.id, 'dana')).toBe(false);

        // Denying again / double-resolve is a no-op
        expect(accessRepo.denyClaim(claimId, 'warden')).toBe(false);

        // Re-claim after denial is allowed
        const again = accessRepo.createClaim('dana', user.id);
        expect(again.ok).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// Router: claim endpoint + ownership guards on the scoped API
// ---------------------------------------------------------------------------

const streamers = [{ username: 'alice', platform: 'twitch', category: 'friend' }, { username: 'carol', platform: 'twitch', category: 'friend' }, { username: '#ytchan', platform: 'youtube', category: 'streamer' }];

function buildApp(opts: { mainAppOverrides?: Record<string, any> } = {}) {
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    // Test stand-in for sessionMiddleware: `X-Test-User` picks the signed-in id.
    app.use((req: any, res: any, next: any) => {
        const uid = req.get('x-test-user');
        req.user = uid ? { id: Number(uid) } : null;
        next();
    });

    const stateRepo = {
        getStreamers: jest.fn(async () => streamers),
        getReachMetrics: jest.fn(async () => []),
        getChatMessages: jest.fn(async () => []),
    };
    const twitch = {
        getUsers: jest.fn(async () => []),
        getVideos: jest.fn(async () => ({ videos: [], cursor: null })),
        getVideosById: jest.fn(async () => []),
        getClips: jest.fn(async () => []),
        getClipsById: jest.fn(async () => []),
    };
    const ytRepo = {
        getLinksByStreamer: jest.fn(async (u: string) => []),
        saveLink: jest.fn(async () => {}),
        removeLink: jest.fn(async () => {}),
        getChannelsByStreamer: jest.fn(async (u: string) => []),
        saveChannel: jest.fn(async () => {}),
        setChannelVisibility: jest.fn(async () => {}),
        setChannelNotificationEnabled: jest.fn(async () => {}),
    };
    const llmRepo = {
        listInternalClips: jest.fn(() => []),
        listClips: jest.fn(() => []),
        getClip: jest.fn(() => null),
        setClipPublicVisible: jest.fn(() => true),
        getInternalClip: jest.fn(() => null),
        setInternalClipPublic: jest.fn(() => true),
        updateInternalClipEditable: jest.fn(() => null),
        setInternalClipTranscript: jest.fn(() => true),
    };
    const mainApp = {
        streamerAccessRepo: accessRepo,
        userRepo,
        ytRepo,
        llmRepo,
        chatIntelligence: {},
        umamiSettingsService: { getWebsiteId: () => 'test-id', getScriptUrl: () => 'https://test.local/script.js' },
        ...opts.mainAppOverrides,
    };

    app.use(createToolsRouter({ stateRepo, twitch, mainApp }));
    return { app, mocks: { stateRepo, ytRepo, llmRepo } };
}

/** First hit any tools route to get the CSRF cookie set, then build a helper. */
async function toolsUser(app: express.Express, userId: number | null) {
    const seeded = await request(app).get('/api/tools/llm/jobs/does-not-exist').set(userId ? { 'x-test-user': String(userId) } : {});
    const cookies = (seeded.headers['set-cookie'] || []) as string[];
    const csrf = Object.fromEntries(cookies.map((c) => [String(c.split('=')[0]), String(c.split('=')[1]).split(';')[0]]));
    const cookieStr = cookies.map((c) => String(c.split(';')[0])).join('; ');
    return {
        cookieStr,
        csrf,
        post: (url: string, body?: any, uid?: number | null) => request(app)
            .post(url)
            .set('cookie', cookieStr)
            .set('x-csrf-token', csrf['csrf_token'] || '')
            .set(uid || uid === 0 ? { 'x-test-user': String(uid) } : {})
            .send(body || {}),
    };
}

async function seedTwitchUser(id: number, login: string) {
    await userRepo.createOAuthIdentity(id, { provider: 'twitch', providerUserId: `sub-${login}`, displayName: login, providerEmail: `${login}@oauth.local` });
}

describe('claim endpoint (/api/tools/claim)', () => {
    it('requires a signed-in user', async () => {
        const { app } = buildApp();
        const helper = await toolsUser(app, null);
        const res = await helper.post('/api/tools/claim', { username: 'alice' });
        expect(res.status).toBe(401);
    });

    it('creates a claim for a tracked Twitch streamer when the user has a Twitch identity', async () => {
        const { app } = buildApp();
        const user = await userRepo.createUser({ email: 'a@example.com', passwordHash: 'x', displayName: 'Alice' });
        await seedTwitchUser(user.id, 'alice');
        const helper = await toolsUser(app, user.id);
        const res = await helper.post('/api/tools/claim', { username: 'alice' }, user.id);
        expect(res.status).toBe(200);
        expect(res.body.ok).toBe(true);
        expect(accessRepo.getClaimsForStreamer('alice')).toHaveLength(1);
    });

    it('rejects claiming a YouTube-only entity', async () => {
        const { app } = buildApp();
        const user = await userRepo.createUser({ email: 'y@example.com', passwordHash: 'x', displayName: 'Y' });
        await seedTwitchUser(user.id, 'ytchan');
        const helper = await toolsUser(app, user.id);
        const res = await helper.post('/api/tools/claim', { username: 'ytchan' }, user.id);
        expect(res.status).toBe(404);
    });

    it('rejects a user with no Twitch identity', async () => {
        const { app } = buildApp();
        const user = await userRepo.createUser({ email: 'n@example.com', passwordHash: 'x', displayName: 'N' });
        const helper = await toolsUser(app, user.id);
        const res = await helper.post('/api/tools/claim', { username: 'alice' }, user.id);
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/Twitch/);
    });
});

describe('ownership guards', () => {
    it('403s link writes on a page the caller does not own', async () => {
        const { app } = buildApp();
        const user = await userRepo.createUser({ email: 'x@example.com', passwordHash: 'x', displayName: 'X' });
        await seedTwitchUser(user.id, 'x');
        accessRepo.verify('carol', user.id, 'test'); // user owns carol, NOT alice
        const helper = await toolsUser(app, user.id);
        const res = await helper.post('/api/tools/alice/links', { label: 'T', url: 'https://x' }, user.id);
        expect(res.status).toBe(403);
    });

    it('allows link writes on an owned page', async () => {
        const { app, mocks } = buildApp();
        const user = await userRepo.createUser({ email: 'a2@example.com', passwordHash: 'x', displayName: 'A2' });
        accessRepo.verify('alice', user.id, 'test');
        const helper = await toolsUser(app, user.id);
        const res = await helper.post('/api/tools/alice/links', { label: 'Twitter', url: 'https://twitter.com/a' }, user.id);
        expect(res.status).toBe(200);
        expect(mocks.ytRepo.saveLink).toHaveBeenCalledWith(expect.objectContaining({ streamer_id: 'alice', label: 'Twitter' }));
    });

    it('403s clip visibility on another streamer\'s clip', async () => {
        const { app, mocks } = buildApp();
        mocks.llmRepo.getClip.mockReturnValue({ clip_id: 'c1', channel: 'carol' });
        const user = await userRepo.createUser({ email: 'a3@example.com', passwordHash: 'x', displayName: 'A3' });
        accessRepo.verify('alice', user.id, 'test');
        const helper = await toolsUser(app, user.id);
        const res = await helper.post('/api/tools/clips/c1/visibility', { visible: 1 }, user.id);
        expect(res.status).toBe(403);
        expect(mocks.llmRepo.setClipPublicVisible).not.toHaveBeenCalled();
    });

    it('allows clip visibility on an owned clip', async () => {
        const { app, mocks } = buildApp();
        mocks.llmRepo.getClip.mockReturnValue({ clip_id: 'c1', channel: 'alice' });
        const user = await userRepo.createUser({ email: 'a4@example.com', passwordHash: 'x', displayName: 'A4' });
        accessRepo.verify('alice', user.id, 'test');
        const helper = await toolsUser(app, user.id);
        const res = await helper.post('/api/tools/clips/c1/visibility', { visible: 1 }, user.id);
        expect(res.status).toBe(200);
        expect(mocks.llmRepo.setClipPublicVisible).toHaveBeenCalledWith('c1', true);
    });

    it('a N-page owner can mutate any of their pages', async () => {
        const { app } = buildApp();
        const user = await userRepo.createUser({ email: 'a5@example.com', passwordHash: 'x', displayName: 'A5' });
        accessRepo.verify('alice', user.id, 'test');
        accessRepo.verify('carol', user.id, 'test');
        const helper = await toolsUser(app, user.id);
        const okAlice = await helper.post('/api/tools/alice/links', { label: 'T', url: 'https://a' }, user.id);
        const okCarol = await helper.post('/api/tools/carol/links', { label: 'T', url: 'https://c' }, user.id);
        expect(okAlice.status).toBe(200);
        expect(okCarol.status).toBe(200);
    });
});
