import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { StreamerStateRepository } from '../src/streamerStateRepository';

let tmpPath: string;
let seededRepo: StreamerStateRepository;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `state-repo-logs-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    seededRepo = new StreamerStateRepository();
    await seededRepo.init();

    // Seed the table getDiscordLogs actually reads (discord_logs). Historically
    // it wrongly read notification_log (which lacks content/guild/channel),
    // making every row render as "username » Unknown".
    await seededRepo.saveDiscordLog({
        username: 'bazookablade',
        guild_name: 'Washodo Server',
        channel_name: 'general',
        content: '!status',
        command: '!status',
    });

    // A notification_log row must NOT be returned by getDiscordLogs.
    const db = new DatabaseSync(tmpPath);
    db.prepare('INSERT INTO notification_log (username, platform, target_id, sent_at) VALUES (?, ?, ?, ?)')
        .run('somewatson', 'discord', 'chan1', '2026-12-02T00:00:00.000Z');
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

    it('returns interaction rows from discord_logs (not notification_log)', async () => {
        const logs = await repo.getDiscordLogs();
        expect(logs).toHaveLength(1);
        expect(logs[0].username).toBe('bazookablade');
        expect(logs[0].content).toBe('!status');
        expect(logs[0].command).toBe('!status');
        expect(logs[0].guild_name).toBe('Washodo Server');
        expect(logs[0].timestamp).toBeTruthy();
    });
});

describe('StreamerStateRepository.markDiscordIntegrationInactive', () => {
    let repo: StreamerStateRepository;

    beforeEach(async () => {
        repo = new StreamerStateRepository();
        await repo.init();
        await repo.saveDiscordIntegration('guild-a', 'channel-a', 'owner-a', 'token-a');
    });

    it('marks a guild inactive by guild_id', async () => {
        await repo.markDiscordIntegrationInactive('guild-a');
        const row: any = await repo.getDiscordIntegration('guild-a');
        expect(row.is_active).toBe(0);
    });

    it('marks a guild inactive by channel_id (notifier fallback path)', async () => {
        await repo.markDiscordIntegrationInactive('channel-a');
        const row: any = await repo.getDiscordIntegration('guild-a');
        expect(row.is_active).toBe(0);
    });

    it('does not throw when no integration matches', async () => {
        await expect(repo.markDiscordIntegrationInactive('nonexistent')).resolves.toBeUndefined();
    });
});
