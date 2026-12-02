import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { StreamerStateRepository } from '../src/streamerStateRepository';

let tmpPath: string;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `state-repo-logs-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    const repo = new StreamerStateRepository();
    await repo.init();

    const db = new DatabaseSync(tmpPath);
    const insert = db.prepare('INSERT INTO notification_log (username, platform, target_id, sent_at) VALUES (?, ?, ?, ?)');
    insert.run('bazookablade', 'discord', 'chan1', '2026-12-02T00:00:00.000Z');
    insert.run('somewatson', 'mattermost', 'm1', '2026-12-02T00:00:00.000Z');
    db.close();
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

describe('StreamerStateRepository.getDiscordLogs', () => {
    let repo: StreamerStateRepository;

    beforeEach(async () => {
        repo = new StreamerStateRepository();
        await repo.init();
    });

    it('returns only discord-platform logs (platform is a bound parameter, not a double-quoted identifier)', async () => {
        const logs = await repo.getDiscordLogs();
        expect(logs).toHaveLength(1);
        expect(logs[0].username).toBe('bazookablade');
    });
});
