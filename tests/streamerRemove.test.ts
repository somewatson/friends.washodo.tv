import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import cookieParser from 'cookie-parser';
import { StreamerStateRepository } from '../src/streamerStateRepository';
import { YouTubeStateRepository } from '../src/youtubeStateRepository';
import { createWardenRouter } from '../src/routes/warden.routes';

let tmpPath: string;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `streamer-remove-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    const schema = new StreamerStateRepository();
    await schema.init();
    const yt = new YouTubeStateRepository();
    await yt.init();
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

function buildApp(stateRepo: StreamerStateRepository, ytRepo: YouTubeStateRepository) {
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.set('views', path.resolve(__dirname, '../views'));
    app.set('view engine', 'ejs');
    app.use(createWardenRouter({
        stateRepo,
        twitch: { getUsers: async () => [], getLiveStreamers: async () => [] },
        mainApp: { ytRepo },
    }));
    return app;
}

describe('POST /api/admin/streamers/:username/remove', () => {
    const withCookie = (r: request.Test) => r.set('Cookie', ['warden_auth=true']);

    it('requires the warden cookie', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        const app = buildApp(stateRepo, new YouTubeStateRepository());
        const res = await request(app).post('/api/admin/streamers/route-test/remove').send({ confirm: 'route-test' });
        expect(res.status).toBe(401);
    });

    it('rejects a mismatched typed name and keeps the streamer', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        await stateRepo.addTrackedEntity('route-test', 'member');
        const app = buildApp(stateRepo, new YouTubeStateRepository());

        const wrong = await withCookie(request(app).post('/api/admin/streamers/route-test/remove')).send({ confirm: 'nope' });
        expect(wrong.status).toBe(400);
        expect(wrong.body.error).toMatch(/Type "route-test" exactly/);
        expect((await stateRepo.getStreamers()).map((s: any) => s.username)).toContain('route-test');

        // No typed name at all is also rejected.
        const empty = await withCookie(request(app).post('/api/admin/streamers/route-test/remove')).send({});
        expect(empty.status).toBe(400);
        expect((await stateRepo.getStreamers()).map((s: any) => s.username)).toContain('route-test');
    });

    it('404s for an untracked streamer', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        const app = buildApp(stateRepo, new YouTubeStateRepository());
        const res = await withCookie(request(app).post('/api/admin/streamers/ghost/remove')).send({ confirm: 'ghost' });
        expect(res.status).toBe(404);
    });

    it('cascades the removal when the typed name matches', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        await stateRepo.addTrackedEntity('route-test', 'member');
        await stateRepo.addTrackedEntity('person-a', 'member'); // FK parent for the control row
        const ytRepo = new YouTubeStateRepository();
        await ytRepo.init();
        await ytRepo.saveChannel({ streamer_id: 'route-test', channel_id: 'UCr', channel_name: 'Route Chan', url: 'https://example.com/r' });
        await ytRepo.saveChannel({ streamer_id: 'person-a', channel_id: 'UCkeep', channel_name: 'Keep', url: 'https://example.com/keep' });

        const app = buildApp(stateRepo, ytRepo);
        const res = await withCookie(request(app).post('/api/admin/streamers/route-test/remove')).send({ confirm: 'ROUTE-TEST' });
        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);
        expect(res.body.removed).toMatchObject({ entity: 1, youtubeChannels: 1, links: 0, pending: 0, statusRow: 0 });

        expect((await stateRepo.getStreamers()).map((s: any) => s.username)).not.toContain('route-test');
        expect(await ytRepo.getChannelsByStreamer('route-test')).toHaveLength(0);
        // Control streamer untouched.
        expect(await ytRepo.getChannelsByStreamer('person-a')).toHaveLength(1);
    });
});

describe('GET /warden/streamers/:username/remove (confirmation page)', () => {
    const withCookie = (r: request.Test) => r.set('Cookie', ['warden_auth=true']);

    it('requires the warden cookie', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        const app = buildApp(stateRepo, new YouTubeStateRepository());
        const res = await request(app).get('/warden/streamers/route-test/remove');
        expect(res.status).toBe(302);
        expect(res.headers.location).toBe('/warden-gate');
    });

    it('renders exactly what will be deleted for a streamer with linked data', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        await stateRepo.addTrackedEntity('route-test', 'member');
        const ytRepo = new YouTubeStateRepository();
        await ytRepo.init();
        await ytRepo.saveChannel({ streamer_id: 'route-test', channel_id: 'UCr', channel_name: 'Route Chan', url: 'https://example.com/r' });
        await ytRepo.saveLink({ streamer_id: 'route-test', label: 'Twitter', url: 'https://t.co' });
        await ytRepo.upsertPendingVideo({ streamer_id: 'route-test', channel_id: 'UCr', video_id: 'v1', title: 'Route vid', url: 'https://youtu.be/v1' });
        const app = buildApp(stateRepo, ytRepo);

        const page = await withCookie(request(app).get('/warden/streamers/route-test/remove'));
        expect(page.status).toBe(200);
        expect(page.text).toContain('Remove route-test');
        expect(page.text).toContain('What will be deleted');
        expect(page.text).toContain('1 YouTube channel');
        expect(page.text).toContain('Route Chan');
        expect(page.text).toContain('1 profile link');
        expect(page.text).toContain('1 pending digest video');
        expect(page.text).toContain('Route vid');
        expect(page.text).toContain('What is NOT deleted');
        expect(page.text).toContain("Type the streamer's name to confirm");
        expect(page.text).toContain('data-typed-del');
        // The confirm URL + the disabled-by-default button are wired.
        expect(page.text).toContain('/api/admin/streamers/route-test/remove');
    });

    it('renders the confirmation page for a clean streamer (nothing else deleted)', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        await stateRepo.addTrackedEntity('clean-test', 'friend');
        const app = buildApp(stateRepo, new YouTubeStateRepository());
        const page = await withCookie(request(app).get('/warden/streamers/clean-test/remove'));
        expect(page.status).toBe(200);
        expect(page.text).toContain('No extra data is attached');
    });

    it('redirects to the list for an unknown streamer', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        const app = buildApp(stateRepo, new YouTubeStateRepository());
        const page = await withCookie(request(app).get('/warden/streamers/ghost/remove'));
        expect(page.status).toBe(302);
        expect(page.headers.location).toBe('/warden/streamers');
    });
});
