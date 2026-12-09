import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { StreamerStateRepository } from '../src/streamerStateRepository';

let tmpPath: string;
let repo: StreamerStateRepository;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `notif-volume-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    repo = new StreamerStateRepository();
    await repo.init();
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

beforeEach(async () => {
    const cleaner = new DatabaseSync(tmpPath);
    cleaner.exec('DELETE FROM notification_volume');
    cleaner.close();
});

describe('notification volume counters', () => {
    it('bumps and aggregates per day/platform/kind', async () => {
        await repo.bumpNotificationVolume('discord', 'message');
        await repo.bumpNotificationVolume('discord', 'message');
        await repo.bumpNotificationVolume('discord', 'reminder');
        await repo.bumpNotificationVolume('mattermost', 'message');

        const rows = await repo.getNotificationVolume(14);
        const discordMsg = rows.find((r) => r.platform === 'discord' && r.kind === 'message');
        const discordRem = rows.find((r) => r.platform === 'discord' && r.kind === 'reminder');
        const mmMsg = rows.find((r) => r.platform === 'mattermost' && r.kind === 'message');
        expect(discordMsg?.count).toBe(2);
        expect(discordRem?.count).toBe(1);
        expect(mmMsg?.count).toBe(1);
        expect(rows.length).toBe(3);
    });
});
