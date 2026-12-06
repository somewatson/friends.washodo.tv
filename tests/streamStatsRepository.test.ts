import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { StreamStatsRepository } from '../src/streamStatsRepository';

let tmpPath: string;
let repo: StreamStatsRepository;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `stream-stats-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    repo = new StreamStatsRepository();
    await repo.init();
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

beforeEach(async () => {
    const cleaner = new DatabaseSync(tmpPath);
    cleaner.exec('DELETE FROM stream_sessions');
    cleaner.close();
});

describe('StreamStatsRepository', () => {
    it('opens a session on the first live observation and ignores duplicates', async () => {
        const ok = await repo.startSession('Alice', '2026-12-01T10:00:00.000Z', 50);
        expect(ok).toBe(true);
        const dup = await repo.startSession('Alice', '2026-12-01T10:05:00.000Z', 60);
        expect(dup).toBe(false);
        const live = await repo.getLiveSession('Alice');
        expect(live?.username).toBe('alice');
        expect(live?.peak_viewers).toBe(50);
        expect(live?.viewer_samples).toBe(1);
    });

    it('accumulates peak and running average viewers across samples', async () => {
        await repo.startSession('Bob', '2026-12-01T10:00:00.000Z', 40);
        await repo.sampleLive('Bob', 60);
        await repo.sampleLive('Bob', 50);
        const live = await repo.getLiveSession('Bob');
        expect(live?.peak_viewers).toBe(60);
        expect(live?.viewer_samples).toBe(3);
        expect(live?.viewer_sum).toBe(150);
    });

    it('closes a session with its elapsed duration and produces per-streamer stats', async () => {
        await repo.startSession('Carol', '2026-12-01T10:00:00.000Z', 10);
        await repo.sampleLive('Carol', 30);
        const closed = await repo.endSession('Carol', '2026-12-01T12:30:00.000Z');
        expect(closed).toBe(true);
        expect(await repo.getLiveSession('Carol')).toBeNull();

        const stats = await repo.getStats();
        expect(stats).toHaveLength(1);
        expect(stats[0].username).toBe('carol');
        expect(stats[0].streams).toBe(1);
        // 2.5 hours = 9000 seconds
        expect(stats[0].totalSeconds).toBe(9000);
        expect(stats[0].avgSeconds).toBe(9000);
        expect(stats[0].avgPeakViewers).toBe(30);
        // (10 + 30) / 2 samples
        expect(stats[0].avgViewers).toBe(20);
    });

    it('ignores endSession when there is no open session', async () => {
        const closed = await repo.endSession('Nobody', new Date().toISOString());
        expect(closed).toBe(false);
    });
});
