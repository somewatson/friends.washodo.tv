import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import cookieParser from 'cookie-parser';
import { StreamerStateRepository } from '../src/streamerStateRepository';
import { createWardenRouter } from '../src/routes/warden.routes';

let tmpPath: string;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `discord-lock-routes-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    const schema = new StreamerStateRepository();
    await schema.init();
    await schema.saveDiscordIntegration('g1', 'c-live', 'owner', 'bot-tok');
    await schema.saveDiscordAnnouncementsChannel('g1', 'c-digest');
});

afterAll(() => {
    process.env.DATABASE_PATH = './data/streamers.db';
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

function buildApp(stateRepo: StreamerStateRepository, notifier: any) {
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.set('views', path.resolve(__dirname, '../views'));
    app.set('view engine', 'ejs');
    app.use(createWardenRouter({
        stateRepo,
        twitch: { getUsers: async () => [], getLiveStreamers: async () => [] },
        mainApp: { discordNotifier: notifier },
    }));
    return app;
}

function mockNotifier(overrides: Record<string, any> = {}) {
    return {
        applyChannelLock: jest.fn().mockResolvedValue({ liveChannelId: 'c-live', announcementsChannelId: 'c-digest', lockApplied: true }),
        removeChannelLock: jest.fn().mockResolvedValue({ liveChannelId: 'c-live', announcementsChannelId: 'c-digest', locked: false }),
        deleteChannelMessage: jest.fn().mockResolvedValue({ ok: true }),
        deleteChannel: jest.fn().mockResolvedValue({ deleted: true }),
        getChannelMessages: jest.fn().mockResolvedValue({ channelName: 'test', messages: [] }),
        ...overrides,
    };
}

describe('lock_channels / mod_role_ids migration', () => {
    it('existing rows default to unlocked (0) with blank role ids', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        const row = await stateRepo.getDiscordIntegration('g1');
        expect(row).toBeTruthy();
        expect(Number(row.lock_channels)).toBe(0);
        expect(row.mod_role_ids).toBeFalsy();
    });
});

describe('POST /api/admin/discord/toggle-lock', () => {
    it('locks: persists 1/role ids and applies via the runner', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        const notifier = mockNotifier();
        const app = buildApp(stateRepo, notifier);

        const res = await request(app)
            .post('/api/admin/discord/toggle-lock')
            .set('Cookie', ['warden_auth=true'])
            .send({ guildId: 'g1', active: 1, roleIds: 'mod-1, mod-2' })
            .expect(200);
        expect(res.body.success).toBe(true);
        expect(res.body.locked).toBe(true);
        expect(notifier.applyChannelLock).toHaveBeenCalledWith('g1', 'mod-1, mod-2', 'bot-tok');

        const row = await stateRepo.getDiscordIntegration('g1');
        expect(Number(row.lock_channels)).toBe(1);
        expect(row.mod_role_ids).toBe('mod-1, mod-2');
    });

    it('unlocks: persists 0 and removes via the runner (keeps the role ids)', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        await stateRepo.setDiscordLock('g1', true, 'mod-1');
        const notifier = mockNotifier();
        const app = buildApp(stateRepo, notifier);

        const res = await request(app)
            .post('/api/admin/discord/toggle-lock')
            .set('Cookie', ['warden_auth=true'])
            .send({ guildId: 'g1', active: 0, roleIds: 'mod-1' })
            .expect(200);
        expect(res.body.locked).toBe(false);
        expect(notifier.removeChannelLock).toHaveBeenCalledWith('g1', 'mod-1', 'bot-tok');

        const row = await stateRepo.getDiscordIntegration('g1');
        expect(Number(row.lock_channels)).toBe(0);
        expect(row.mod_role_ids).toBe('mod-1');
    });

    it('rolls back nothing on runner failure and reports the real reason', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        await stateRepo.setDiscordLock('g1', false, '');
        const notifier = mockNotifier({
            applyChannelLock: jest.fn().mockRejectedValue(Object.assign(new Error('No bots online'), { response: { data: { error: 'No bots online' } } })),
        });
        const app = buildApp(stateRepo, notifier);

        const res = await request(app)
            .post('/api/admin/discord/toggle-lock')
            .set('Cookie', ['warden_auth=true'])
            .send({ guildId: 'g1', active: 1, roleIds: '' })
            .expect(400);
        expect(res.body.error).toContain('No bots online');

        const row = await stateRepo.getDiscordIntegration('g1');
        expect(Number(row.lock_channels)).toBe(0); // never persisted
    });

    it('rejects missing guildId or a non-0/1 active', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        const app = buildApp(stateRepo, mockNotifier());
        const res = await request(app)
            .post('/api/admin/discord/toggle-lock')
            .set('Cookie', ['warden_auth=true'])
            .send({ active: 1 })
            .expect(400);
        expect(res.body.error).toContain('guildId');
    });

    it('requires the warden session', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        const app = buildApp(stateRepo, mockNotifier());
        await request(app)
            .post('/api/admin/discord/toggle-lock')
            .send({ guildId: 'g1', active: 1 })
            .expect(401);
    });
});

describe('POST /api/admin/discord/messages/delete', () => {
    it('deletes one message through the runner', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        const notifier = mockNotifier();
        const app = buildApp(stateRepo, notifier);

        const res = await request(app)
            .post('/api/admin/discord/messages/delete')
            .set('Cookie', ['warden_auth=true'])
            .send({ channelId: 'c-live', messageId: 'm1' })
            .expect(200);
        expect(res.body.ok).toBe(true);
        expect(notifier.deleteChannelMessage).toHaveBeenCalledWith('c-live', 'm1');
    });

    it('surfaces runner errors instead of silently 200ing', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        const notifier = mockNotifier({
            deleteChannelMessage: jest.fn().mockRejectedValue(Object.assign(new Error('Message not found'), { response: { data: { error: 'Message not found' } } })),
        });
        const app = buildApp(stateRepo, notifier);
        const res = await request(app)
            .post('/api/admin/discord/messages/delete')
            .set('Cookie', ['warden_auth=true'])
            .send({ channelId: 'c-live', messageId: 'nope' })
            .expect(400);
        expect(res.body.error).toContain('Message not found');
    });
});

describe('GET /warden/discord/messages', () => {
    it('renders both channels with newest messages + escaped content', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        const html = await request(buildApp(stateRepo, mockNotifier({
            getChannelMessages: jest.fn().mockImplementation((id: string) => Promise.resolve({
                channelName: id === 'c-live' ? '📯-ward-live' : '📌-ward-digest',
                messages: id === 'c-live'
                    ? [{ id: 'm1', authorName: 'Spammer', authorAvatar: null, content: '<script>alert(1)</script>', sentAt: '2026-12-15T10:00:00.000Z', pinned: false, hasEmbeds: false }]
                    : [],
            })),
        })))
            .get('/warden/discord/messages?guild=g1')
            .set('Cookie', ['warden_auth=true'])
            .expect(200);
        expect(html.text).toContain('Discord Messages');
        expect(html.text).toContain('Spammer');
        // Content is HTML-escaped, not executed raw.
        expect(html.text).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
        expect(html.text).not.toContain('<script>alert(1)</script>');
        expect(html.text).toContain('/api/admin/discord/messages/delete');
        // Both channels present (digest renders the empty state).
        expect(html.text).toContain('📯-ward-live');
        expect(html.text).toContain('📌-ward-digest');
        expect(html.text).toContain('No messages captured');
    });

    it('shows the locked badge when the row is locked', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        await stateRepo.setDiscordLock('g1', true, 'mod-1');
        const html = await request(buildApp(stateRepo, mockNotifier()))
            .get('/warden/discord/messages?guild=g1')
            .set('Cookie', ['warden_auth=true'])
            .expect(200);
        expect(html.text).toContain('Channels are locked');
    });

    it('redirects back when the guild is missing or unknown', async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        const app = buildApp(stateRepo, mockNotifier());
        await request(app).get('/warden/discord/messages').set('Cookie', ['warden_auth=true']).expect(302);
        await request(app).get('/warden/discord/messages?guild=g-unknown').set('Cookie', ['warden_auth=true']).expect(302);
    });
});

describe('Discord removal (DELETE plain + POST typed-confirm + GET page)', () => {
    function seedAndBuild(notifier: any) {
        const stateRepo = new StreamerStateRepository();
        return stateRepo.init().then(() => ({ stateRepo, app: buildApp(stateRepo, notifier), notifier }));
    }

    // The removal tests mutate/drop the shared g1 row — restore it before each.
    beforeEach(async () => {
        const stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        await stateRepo.saveDiscordIntegration('g1', 'c-live', 'owner', 'bot-tok');
        await stateRepo.saveDiscordAnnouncementsChannel('g1', 'c-digest');
    });

    it('plain DELETE only drops the row — channels stay untouched', async () => {
        const { stateRepo, app, notifier } = await seedAndBuild(mockNotifier());
        const res = await request(app)
            .delete('/api/admin/discord/g1')
            .set('Cookie', ['warden_auth=true'])
            .send({})
            .expect(200);
        expect(res.body.ok).toBe(true);
        expect(notifier.deleteChannel).not.toHaveBeenCalled();
        expect(await stateRepo.getDiscordIntegration('g1')).toBeFalsy();
    });

    it('GET remove page renders the typed-confirmation form for a known guild', async () => {
        const { app } = await seedAndBuild(mockNotifier());
        const html = await request(app)
            .get('/warden/discord/remove?guild=g1')
            .set('Cookie', ['warden_auth=true'])
            .expect(200);
        expect(html.text).toContain('Type "delete" to confirm');
        expect(html.text).toContain('/api/admin/discord/g1/remove');
        expect(html.text).toContain('data-expect="delete"');
        expect(html.text).toContain('c-live');
        expect(html.text).toContain('c-digest');
    });

    it('GET remove page redirects when the guild is missing or unknown', async () => {
        const { app } = await seedAndBuild(mockNotifier());
        await request(app).get('/warden/discord/remove').set('Cookie', ['warden_auth=true']).expect(302);
        await request(app).get('/warden/discord/remove?guild=g-unknown').set('Cookie', ['warden_auth=true']).expect(302);
    });

    it('confirmed removal deletes both bot channels then drops the row', async () => {
        const { stateRepo, app, notifier } = await seedAndBuild(mockNotifier());
        const res = await request(app)
            .post('/api/admin/discord/g1/remove')
            .set('Cookie', ['warden_auth=true'])
            .send({ confirm: 'delete' })
            .expect(200);
        expect(res.body).toMatchObject({ ok: true, success: true, deleted: 2, total: 2 });
        expect(notifier.deleteChannel).toHaveBeenCalledTimes(2);
        expect(notifier.deleteChannel).toHaveBeenCalledWith('c-live');
        expect(notifier.deleteChannel).toHaveBeenCalledWith('c-digest');
        expect(await stateRepo.getDiscordIntegration('g1')).toBeFalsy();
    });

    it('a failed channel delete still removes the row but reports the failure', async () => {
        const { stateRepo, app } = await seedAndBuild(mockNotifier({
            deleteChannel: jest.fn()
                .mockResolvedValueOnce({ deleted: true })
                .mockRejectedValueOnce(Object.assign(new Error('Channel not found'), { response: { data: { error: 'Channel not found' } } })),
        }));
        const res = await request(app)
            .post('/api/admin/discord/g1/remove')
            .set('Cookie', ['warden_auth=true'])
            .send({ confirm: 'delete' })
            .expect(200);
        expect(res.body).toMatchObject({ ok: false, success: true, deleted: 1, total: 2, failed: [{ channelId: 'c-digest' }] });
        expect(res.body.error).toContain('1 of 2');
        expect(await stateRepo.getDiscordIntegration('g1')).toBeFalsy();
    });

    it('rejects a wrong typed word and touches nothing', async () => {
        const { stateRepo, app, notifier } = await seedAndBuild(mockNotifier());
        const res = await request(app)
            .post('/api/admin/discord/g1/remove')
            .set('Cookie', ['warden_auth=true'])
            .send({ confirm: 'nope' })
            .expect(400);
        expect(res.body.error).toContain('Type "delete" exactly');
        expect(notifier.deleteChannel).not.toHaveBeenCalled();
        expect(await stateRepo.getDiscordIntegration('g1')).toBeTruthy();
    });

    it('returns 404 for an unknown guild', async () => {
        const { app } = await seedAndBuild(mockNotifier());
        await request(app)
            .post('/api/admin/discord/g-unknown/remove')
            .set('Cookie', ['warden_auth=true'])
            .send({ confirm: 'delete' })
            .expect(404);
    });
});
