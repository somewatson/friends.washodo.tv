import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import cookieParser from 'cookie-parser';
import { StreamerStateRepository } from '../src/streamerStateRepository';
import { YouTubeStateRepository } from '../src/youtubeStateRepository';
import { createWardenRouter } from '../src/routes/warden.routes';

const GIF_DIR = path.join(os.tmpdir(), 'chat-gifs'); // same dir the code derives from DATABASE_PATH
const VALID_GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(64, 1), Buffer.from([0x3b])]);
const NON_GIF = Buffer.from('this is definitely not a gif, just text padding padding');

let tmpPath: string;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `bot-gif-upload-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    const schema = new StreamerStateRepository();
    await schema.init();
    const yt = new YouTubeStateRepository();
    await yt.init();
});

afterAll(() => {
    process.env.DATABASE_PATH = './data/streamers.db';
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    // Clean up any files the tests wrote into the repo's upload dir.
    try {
        for (const f of fs.readdirSync(GIF_DIR)) {
            if (/^(greeting|thanks|bye|wellbeing)-\d+\.gif$/.test(f)) fs.unlinkSync(path.join(GIF_DIR, f));
        }
    } catch { /* ignore */ }
});

function buildApp(stateRepo: StreamerStateRepository) {
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.set('views', path.resolve(__dirname, '../views'));
    app.set('view engine', 'ejs');
    app.use(createWardenRouter({
        stateRepo,
        twitch: { getUsers: async () => [], getLiveStreamers: async () => [] },
        mainApp: { ytRepo: undefined },
    }));
    return app;
}

describe('POST /api/admin/bot/gif-upload', () => {
    it('requires the warden cookie', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        const app = buildApp(stateRepo);
        const res = await request(app)
            .post('/api/admin/bot/gif-upload')
            .attach('gif', VALID_GIF, { filename: 'a.gif', contentType: 'image/gif' });
        expect(res.status).toBe(401);
    });

    it('stores a valid GIF and records the serving path', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        const app = buildApp(stateRepo);
        const res = await request(app)
            .post('/api/admin/bot/gif-upload')
            .set('Cookie', ['warden_auth=true'])
            .field('type', 'thanks')
            .attach('gif', VALID_GIF, { filename: 'thanks.gif', contentType: 'image/gif' });
        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);
        expect(res.body.type).toBe('thanks');
        expect(res.body.url).toMatch(/^\/images\/chat-gifs\/thanks-\d+\.gif$/);
        expect(res.body.gifs).toEqual([res.body.url]);
        const stored = await stateRepo.getBotSetting('smalltalk_gif_thanks');
        expect(JSON.parse(String(stored?.value))).toEqual([res.body.url]);
        // The file lives in the writable data dir and is served by the route.
        const name = String(res.body.url).split('/').pop();
        expect(fs.existsSync(path.join(GIF_DIR, name))).toBe(true);
        const served = await request(app).get(String(res.body.url));
        expect(served.status).toBe(200);
        expect(String(served.headers['content-type'] || '')).toMatch(/image\/gif/);
    });

    it('appends additional uploads to the type list', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        await stateRepo.setBotSetting('smalltalk_gif_thanks', '0'); // clean slate (tests share the tmp DB)
        const app = buildApp(stateRepo);
        const first = await request(app)
            .post('/api/admin/bot/gif-upload')
            .set('Cookie', ['warden_auth=true'])
            .field('type', 'thanks')
            .attach('gif', VALID_GIF, { filename: 'thanks.gif', contentType: 'image/gif' });
        await new Promise((r) => setTimeout(r, 2)); // distinct timestamps → distinct filenames
        const second = await request(app)
            .post('/api/admin/bot/gif-upload')
            .set('Cookie', ['warden_auth=true'])
            .field('type', 'thanks')
            .attach('gif', VALID_GIF, { filename: 'thanks2.gif', contentType: 'image/gif' });
        expect(second.body.gifs).toHaveLength(2);
        const stored = await stateRepo.getBotSetting('smalltalk_gif_thanks');
        expect(JSON.parse(String(stored?.value))).toEqual(expect.arrayContaining([first.body.url, second.body.url]));
    });

    it('rejects a file whose bytes are not a GIF', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        const app = buildApp(stateRepo);
        const res = await request(app)
            .post('/api/admin/bot/gif-upload')
            .set('Cookie', ['warden_auth=true'])
            .field('type', 'bye')
            .attach('gif', NON_GIF, { filename: 'fake.gif', contentType: 'image/gif' });
        expect(res.status).toBe(400);
        expect(String(res.body.error || '')).toMatch(/not a valid GIF/i);
    });

    it('rejects non-GIF content types at the multer filter', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        const app = buildApp(stateRepo);
        const res = await request(app)
            .post('/api/admin/bot/gif-upload')
            .set('Cookie', ['warden_auth=true'])
            .field('type', 'greeting')
            .attach('gif', VALID_GIF, { filename: 'a.txt', contentType: 'text/plain' });
        expect(res.status).toBe(400);
    });

    it('rejects unknown reply types', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        const app = buildApp(stateRepo);
        const res = await request(app)
            .post('/api/admin/bot/gif-upload')
            .set('Cookie', ['warden_auth=true'])
            .field('type', 'lol')
            .attach('gif', VALID_GIF, { filename: 'lol.gif', contentType: 'image/gif' });
        expect(res.status).toBe(400);
    });
});

describe('POST /api/admin/bot/gif-remove', () => {
    it('removes one GIF from a list and keeps the rest', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        await stateRepo.setBotSetting('smalltalk_gif_bye', JSON.stringify(['/images/chat-gifs/bye-1.gif', '/images/chat-gifs/bye-2.gif']));
        const app = buildApp(stateRepo);
        const res = await request(app)
            .post('/api/admin/bot/gif-remove')
            .set('Cookie', ['warden_auth=true'])
            .send({ type: 'bye', url: '/images/chat-gifs/bye-1.gif' });
        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);
        const stored = await stateRepo.getBotSetting('smalltalk_gif_bye');
        expect(JSON.parse(String(stored?.value))).toEqual(['/images/chat-gifs/bye-2.gif']);
    });

    it('clears the setting when the last GIF is removed', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        await stateRepo.setBotSetting('smalltalk_gif_bye', '/images/chat-gifs/bye-9.gif');
        const app = buildApp(stateRepo);
        const res = await request(app)
            .post('/api/admin/bot/gif-remove')
            .set('Cookie', ['warden_auth=true'])
            .send({ type: 'bye', url: '/images/chat-gifs/bye-9.gif' });
        expect(res.status).toBe(200);
        const stored = await stateRepo.getBotSetting('smalltalk_gif_bye');
        expect(stored?.value).toBe('0');
    });
});
