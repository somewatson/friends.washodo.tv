import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { DatabaseSync } from 'node:sqlite';
import { LlmRepository } from '../src/repositories/llmRepository';
import { UserRepository } from '../src/repositories/userRepository';
import { AuthService } from '../src/services/auth.service';
import { CopypartyClient } from '../src/services/copyparty.client';
import axios from 'axios';
import { resetRateLimits } from '../src/utils/rateLimit';
import { sessionMiddleware } from '../src/services/auth.middleware';
import { createAuthRouter } from '../src/routes/auth.routes';
import { createClipsPublicRouter } from '../src/routes/clips.public.routes';
import * as emailService from '../src/services/email.service';

let tmpPath: string;
let llm: LlmRepository;
let userRepo: UserRepository;

function fakeStateRepo(config: Record<string, string>) {
    return {
        getBotSetting: async (key: string) => ({ value: config[key] || '' }),
        getStreamers: async () => [],
    };
}

const fakeUmami = () => ({ umamiWebsiteId: 'test', umamiScriptUrl: '/', umamiEnv: 'test', umamiRelease: 'dev' });

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `clip-library-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    process.env.BASE_URL = 'http://localhost:3000';
    delete process.env.SMTP_HOST;
    jest.spyOn(emailService, 'sendEmail').mockResolvedValue(true);
    llm = new LlmRepository();
    await llm.init();
    userRepo = new UserRepository();
    await userRepo.init();
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

beforeEach(async () => {
    // Fresh clip + comment rows per test (the repos don't expose row TRUNCATE).
    const cleaner = new DatabaseSync(tmpPath);
    cleaner.exec('DELETE FROM clip_comments');
    cleaner.exec('DELETE FROM clip_entries');
    cleaner.close();
    resetRateLimits();
    llm.upsertClip({
        clip_id: 'a1', channel: 'alice', title: 'The moment', url: 'https://clips.twitch.tv/a1',
        thumbnail: 'https://static-cdn.jtvnw.net/small.jpg', creator: 'bob', clippedAt: '2026-01-02T00:00:00.000Z',
    });
    llm.upsertClip({
        clip_id: 'a2', channel: 'alice', title: 'Saved one', url: 'https://clips.twitch.tv/a2',
        creator: 'bob', caption: 'carol clutch the save', cpUrl: 'https://cp.example/Washodobot/Dev/Clips/a2.mp4', cpUploadedAt: '2026-01-03T00:00:00.000Z',
    });
});

function buildApp(opts: { verified?: boolean } = {}) {
    const auth = new AuthService(userRepo);
    const cpConfig = {
        serverUrl: 'https://cp.example',
        share: 'Washodobot',
        publicBase: 'https://cp.example',
        verifiedAt: opts.verified ? '2026-01-01T00:00:00.000Z' : null,
    };
    process.env.COPYPARTY_PASSWORD = 'pw';
    const app = express();
    app.set('views', path.join(__dirname, '../views'));
    app.set('view engine', 'ejs');
    app.use(cookieParser());
    app.use(express.urlencoded({ extended: true }));
    app.use(express.json());
    app.use(sessionMiddleware(auth));
    app.use(createAuthRouter({ auth }));
    app.use(createClipsPublicRouter({ llmRepo: llm, userRepo, stateRepo: fakeStateRepo({ copyparty_config: JSON.stringify(cpConfig) }), env: 'development', umamiLocals: fakeUmami }));
    return app;
}

async function signup(agent: ReturnType<typeof request.agent>, email: string, displayName: string) {
    const page = await agent.get('/signup');
    const csrf = String(page.text.match(/name="_csrf" value="([^"]+)"/)?.[1] || '');
    await agent.post('/api/auth/signup').type('form').send({ _csrf: csrf, email, password: 'long-enough-password', displayName });
    return agent;
}

describe('clip library (repo + public routes)', () => {
    it('listClips savedOnly returns only Copyparty-saved rows and carries cp_url', () => {
        const saved = llm.listClips({ savedOnly: true });
        expect(saved.map((c: any) => c.clip_id)).toEqual(['a2']);
        const row = llm.getClip('a2') as any;
        expect(row.cp_url).toBe('https://cp.example/Washodobot/Dev/Clips/a2.mp4');
        expect(llm.getClip('a1')!.cp_url).toBeNull();
    });

    it('clip comments round-trip with newest-first paging and hide', () => {
        const one = llm.addClipComment('a1', 1, 'first!')!;
        const two = llm.addClipComment('a1', 2, 'second!')!;
        expect(Number(one.id)).toBeLessThan(Number(two.id));
        const page1 = llm.listClipComments('a1', { limit: 1 });
        expect(page1.items.map((c) => c.body)).toEqual(['second!']);
        expect(page1.nextBefore).toBe(Number(two.id));
        const page2 = llm.listClipComments('a1', { limit: 1, beforeId: page1.nextBefore });
        expect(page2.items.map((c) => c.body)).toEqual(['first!']);
        expect(llm.countClipComments('a1')).toBe(2);

        llm.hideClipComment(Number(two.id));
        expect(llm.countClipComments('a1')).toBe(1);
        // The hidden comment is still readable by id for the owner-check.
        expect(llm.getClipCommentById(Number(two.id))).toBeDefined();
    });

    it('public clip page renders embed-only (saved MP4 stays internal) + comments', async () => {
        llm.addClipComment('a2', 1, 'nice save');
        const res = await request(buildApp()).get('/clip/a2');
        expect(res.status).toBe(200);
        expect(res.text).toContain('Saved one');
        // The public page plays the official Twitch embed — the Copyparty MP4 is
        // internal-only now and must never leak into public HTML.
        expect(res.text).toContain('clips.twitch.tv/embed');
        expect(res.text).not.toContain('https://cp.example/Washodobot/Dev/Clips/a2.mp4');
        expect(res.text).toContain('nice save');
        // A never-edited clip carries the plain "automatically generated" note.
        expect(res.text).toContain('automatically generated');
        expect(res.text).not.toContain('Hand Reviewed');
        // Unsaved clip gets the same embed-only treatment, never a Copyparty URL.
        const unsaved = await request(buildApp()).get('/clip/a1');
        expect(unsaved.status).toBe(200);
        expect(unsaved.text).toContain('clips.twitch.tv/embed');
        expect(unsaved.text).not.toContain('https://cp.example/Washodobot/Dev/Clips/a1.mp4');
        // Unknown clip → 404.
        expect((await request(buildApp()).get('/clip/nope')).status).toBe(404);
    });

    it('public clip page shows "Hand Reviewed" after a manual edit', async () => {
        llm.updateClipEditable('a2', { caption: 'The cursed milk moment' });
        const res = await request(buildApp()).get('/clip/a2');
        expect(res.status).toBe(200);
        expect(res.text).toContain('Hand Reviewed');
        expect(res.text).not.toContain('automatically generated');
    });

    it('collection page lists only saved clips, no session needed', async () => {
        const res = await request(buildApp()).get('/clips');
        expect(res.status).toBe(200);
        expect(res.text).toContain('Saved one');
        expect(res.text).not.toContain('The moment');
    });

    it('comments: anonymous writes are rejected; logged-in user can comment + delete their own', async () => {
        const agent = await signup(request.agent(buildApp()), 'fan@example.com', 'Fan');
        // No session + no CSRF → rejected by the app-wide CSRF gate (same as post comments).
        const anon = await request(buildApp()).post('/api/clips/a1/comments');
        expect(anon.status).toBe(403);

        // Read the page's CSRF token (the page render sets the cookie + token).
        const page = await agent.get('/clip/a1');
        const csrf = String(page.text.match(/data-csrf="([^"]+)"/)?.[1] || '');
        expect(csrf).toBeTruthy();

        const posted = await agent.post('/api/clips/a1/comments').set('X-CSRF-Token', csrf).send({ body: 'great clip!' });
        expect(posted.status).toBe(200);
        expect(posted.body.ok).toBe(true);
        expect(posted.body.comment.authorName).toBe('Fan');

        // A different user cannot delete Fan's comment.
        const other = await signup(request.agent(buildApp()), 'other@example.com', 'Other');
        const otherPage = await other.get('/clip/a1');
        const otherCsrf = String(otherPage.text.match(/data-csrf="([^"]+)"/)?.[1] || '');
        const wrongDelete = await other.post('/api/clips/a1/comments/' + posted.body.comment.id + '/delete').set('X-CSRF-Token', otherCsrf).send({});
        expect(wrongDelete.status).toBe(403);

        // The owner can delete their own comment.
        const del = await agent.post('/api/clips/a1/comments/' + posted.body.comment.id + '/delete').set('X-CSRF-Token', csrf).send({});
        expect(del.status).toBe(200);
    });

    it('testConnection: bare password by default; user:pass only in username mode', async () => {
        const store = new Map<string, string>();
        store.set('copyparty_config', JSON.stringify({ serverUrl: 'https://cp.example', share: 'Washodobot', publicBase: 'https://cp.example', verifiedAt: null }));
        const state = {
            getBotSetting: async (k: string) => ({ value: store.get(k) || '' }),
            setBotSetting: async (k: string, v: string) => { store.set(k, v); return true; },
        } as any;
        const prevPw = process.env.COPYPARTY_PASSWORD;
        const prevUser = process.env.COPYPARTY_USERNAME;
        process.env.COPYPARTY_PASSWORD = 'pw';
        const putSpy = jest.spyOn(axios, 'put').mockResolvedValue({ status: 200 } as any);
        const postSpy = jest.spyOn(axios, 'post').mockResolvedValue({ status: 200 } as any);
        try {
            const cp = new CopypartyClient(state);
            delete process.env.COPYPARTY_USERNAME;
            const out = await cp.testConnection();
            expect(out.ok).toBe(true);
            expect((putSpy.mock.calls[0] as any)[2].headers.PW).toBe('pw');
            expect((await cp.status()).verified).toBe(true);
            expect(JSON.parse(store.get('copyparty_config') || '{}').verifiedAt).toBeTruthy();

            // In password mode, even a set COPYPARTY_USERNAME stays bare.
            process.env.COPYPARTY_USERNAME = 'washodobot-dev';
            putSpy.mockClear();
            await cp.testConnection();
            expect((putSpy.mock.calls[0] as any)[2].headers.PW).toBe('pw');

            // Only username mode opts into user:pass.
            store.set('copyparty_config', JSON.stringify({ serverUrl: 'https://cp.example', share: 'Washodobot', publicBase: 'https://cp.example', authMode: 'username', verifiedAt: new Date().toISOString() }));
            putSpy.mockClear();
            await cp.testConnection();
            expect((putSpy.mock.calls[0] as any)[2].headers.PW).toBe('washodobot-dev:pw');
        } finally {
            putSpy.mockRestore();
            postSpy.mockRestore();
            if (prevPw !== undefined) process.env.COPYPARTY_PASSWORD = prevPw; else delete process.env.COPYPARTY_PASSWORD;
            if (prevUser !== undefined) process.env.COPYPARTY_USERNAME = prevUser; else delete process.env.COPYPARTY_USERNAME;
        }
    });

    it('uploadClipFile overwrites with Replace header and sweeps lookalike duplicates', async () => {
        const store = new Map<string, string>();
        store.set('copyparty_config', JSON.stringify({ serverUrl: 'https://cp.example', share: 'Washodobot', publicBase: 'https://cp.example', verifiedAt: '2026-01-01T00:00:00.000Z' }));
        const state = {
            getBotSetting: async (k: string) => ({ value: store.get(k) || '' }),
            setBotSetting: async (k: string, v: string) => { store.set(k, v); return true; },
        } as any;
        const prevPw = process.env.COPYPARTY_PASSWORD;
        process.env.COPYPARTY_PASSWORD = 'pw';
        const tmp = path.join(os.tmpdir(), `wf-upload-test-${Date.now()}.mp4`);
        fs.writeFileSync(tmp, 'a'.repeat(4096));
        const size = fs.statSync(tmp).size;
        const putSpy = jest.spyOn(axios, 'put').mockResolvedValue({ status: 200 } as any);
        const headSpy = jest.spyOn(axios, 'head').mockResolvedValue({ status: 200, headers: { 'content-length': String(size) } } as any);
        const postSpy = jest.spyOn(axios, 'post').mockResolvedValue({ status: 200 } as any);
        const getSpy = jest.spyOn(axios, 'get').mockResolvedValue({
            status: 200,
            data: {
                files: [
                    { name: 'a1.mp4', sz: size },
                    { name: 'a1.mp4-1712345678.9-abcXYZ.mp4', sz: size }, // copyparty auto-rename lookalike
                    { name: 'b2.mp4', sz: 100 },
                ],
            },
        } as any);
        try {
            const cp = new CopypartyClient(state);
            const out = await cp.uploadClipFile(tmp, 'a1');
            expect(out.ok).toBe(true);
            const put = putSpy.mock.calls[0];
            expect(String(put[0])).toContain('/Washodobot/Dev/Clips/a1.mp4');
            expect(String(put[0])).not.toContain('?replace');
            expect((put[2] as any).headers.Replace).toBe('1');
            expect((put[2] as any).headers.PW).toBe('pw');
            // The sweep deletes ONLY the lookalike — never the canonical or other clips.
            const delUrls = postSpy.mock.calls.map((c) => String(c[0]));
            expect(delUrls.length).toBeGreaterThan(0);
            expect(delUrls.every((u) => u.includes('a1.mp4-'))).toBe(true);
        } finally {
            putSpy.mockRestore();
            headSpy.mockRestore();
            postSpy.mockRestore();
            getSpy.mockRestore();
            try { fs.unlinkSync(tmp); } catch { /* ignore */ }
            if (prevPw !== undefined) process.env.COPYPARTY_PASSWORD = prevPw; else delete process.env.COPYPARTY_PASSWORD;
        }
    });

    it('saveConfig: changing the share resets verification + flags reverify; same target keeps it', async () => {
        const store = new Map<string, string>();
        store.set('copyparty_config', JSON.stringify({ serverUrl: 'https://cp.example', share: 'Washodobot', publicBase: 'https://cp.example', verifiedAt: '2026-01-01T00:00:00.000Z' }));
        const state = {
            getBotSetting: async (k: string) => ({ value: store.get(k) || '' }),
            setBotSetting: async (k: string, v: string) => { store.set(k, v); return true; },
        } as any;
        const prevPw = process.env.COPYPARTY_PASSWORD;
        process.env.COPYPARTY_PASSWORD = 'pw';
        try {
            const cp = new CopypartyClient(state);
            // Same target → verification survives.
            const same = await cp.saveConfig({ serverUrl: 'https://cp.example', share: 'Washodobot', publicBase: 'https://cp.example' });
            expect(same.reverify).toBeUndefined();
            expect((await cp.status()).verified).toBe(true);
            // Different share → verification reset + caller told to re-test.
            const moved = await cp.saveConfig({ serverUrl: 'https://cp.example', share: 'OtherRoot', publicBase: 'https://cp.example' });
            expect(moved.reverify).toBe(true);
            expect((await cp.status()).verified).toBe(false);
        } finally {
            if (prevPw !== undefined) process.env.COPYPARTY_PASSWORD = prevPw; else delete process.env.COPYPARTY_PASSWORD;
        }
    });
});
