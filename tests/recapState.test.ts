import fs from 'fs';
import os from 'os';
import path from 'path';
import { StreamerStateRepository } from '../src/streamerStateRepository';

let tmpPath: string;

beforeAll(() => {
    tmpPath = path.join(os.tmpdir(), `recap-state-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

describe('StreamerStateRepository recap_state', () => {
    let repo: StreamerStateRepository;

    beforeEach(async () => {
        repo = new StreamerStateRepository();
        await repo.init();
    });

    it('returns null when a target never sent the recap kind (first dispatch is due)', async () => {
        expect(await repo.getRecapLastSent('discord', 'chan-1', '247')).toBeNull();
    });

    it('round-trips last_sent_at per (platform, target_id, kind) without clobbering siblings', async () => {
        await repo.setRecapLastSent('discord', 'chan-1', '247', '2026-12-14T09:25:00.000Z');
        await repo.setRecapLastSent('mattermost', 'chan-2', '247', '2026-12-14T10:00:00.000Z');

        expect(await repo.getRecapLastSent('discord', 'chan-1', '247')).toBe('2026-12-14T09:25:00.000Z');
        // Untouched sibling keys stay null.
        expect(await repo.getRecapLastSent('discord', 'chan-2', '247')).toBeNull();
        expect(await repo.getRecapLastSent('mattermost', 'chan-1', '247')).toBeNull();
        // Same key on another kind is independent.
        expect(await repo.getRecapLastSent('discord', 'chan-1', 'collab')).toBeNull();
    });

    it('upserts the last sent time for the same key', async () => {
        await repo.setRecapLastSent('discord', 'chan-1', '247', '2026-12-14T09:25:00.000Z');
        await repo.setRecapLastSent('discord', 'chan-1', '247', '2026-12-15T09:25:00.000Z');

        expect(await repo.getRecapLastSent('discord', 'chan-1', '247')).toBe('2026-12-15T09:25:00.000Z');
    });

    it('defaults to now when no timestamp is supplied', async () => {
        await repo.setRecapLastSent('discord', 'chan-1', '247');
        const stored = await repo.getRecapLastSent('discord', 'chan-1', '247');
        expect(stored).not.toBeNull();
        expect(Number.isFinite(new Date(stored as string).getTime())).toBe(true);
    });
});
