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

    it('saveRecap/getRecapState round-trips timestamp + snapshot together', async () => {
        const snap = JSON.stringify({ alice: { title: 'A', game: '', startedAt: '' } });
        await repo.saveRecap('discord', 'chan-1', 'friends', snap, '2026-12-16T10:00:00.000Z');
        const state = await repo.getRecapState('discord', 'chan-1', 'friends');
        expect(state.lastSentAt).toBe('2026-12-16T10:00:00.000Z');
        expect(state.lastSnapshot).toBe(snap);
        // Upserting a newer send replaces both fields atomically.
        await repo.saveRecap('discord', 'chan-1', 'friends', JSON.stringify({ bob: { title: 'B' } }));
        const after = await repo.getRecapState('discord', 'chan-1', 'friends');
        expect(after.lastSnapshot).toContain('bob');
        expect(after.lastSnapshot).not.toContain('alice');
        // Untouched keys stay null/empty.
        expect((await repo.getRecapState('discord', 'chan-2', 'friends')).lastSentAt).toBeNull();
        expect((await repo.getRecapState('discord', 'chan-2', 'friends')).lastSnapshot).toBeNull();
    });

    it('go_live_pings upsert per (platform, target, username) and lowercases usernames', async () => {
        expect(await repo.getGoLivePing('discord', 'chan-1', 'Alice')).toBeNull();
        await repo.recordGoLivePing('discord', 'chan-1', 'Alice', '2026-12-16T10:00:00.000Z');
        expect(await repo.getGoLivePing('discord', 'chan-1', 'alice')).toBe('2026-12-16T10:00:00.000Z');
        // Newest send wins; other targets/platforms stay independent.
        await repo.recordGoLivePing('discord', 'chan-1', 'ALICE', '2026-12-16T11:00:00.000Z');
        expect(await repo.getGoLivePing('discord', 'chan-1', 'alice')).toBe('2026-12-16T11:00:00.000Z');
        expect(await repo.getGoLivePing('discord', 'chan-2', 'alice')).toBeNull();
        expect(await repo.getGoLivePing('mattermost', 'chan-1', 'alice')).toBeNull();
    });

    it('getAnnouncedTargets answers per (platform, streamer) from notification_log', async () => {
        expect(await repo.getAnnouncedTargets('discord', 'alice')).toEqual([]);
        await repo.recordNotification('Alice', 'discord', 'chan-1');
        await repo.recordNotification('Alice', 'discord', 'chan-2');
        await repo.recordNotification('Alice', 'mattermost', 'mm-1');
        expect((await repo.getAnnouncedTargets('discord', 'alice')).sort()).toEqual(['chan-1', 'chan-2']);
        expect(await repo.getAnnouncedTargets('discord', 'bob')).toEqual([]); // untouched username
        expect(await repo.getAnnouncedTargets('mattermost', 'alice')).toEqual(['mm-1']);
    });

    it('live_batch_state persists, upserts, and clears via null', async () => {
        expect(await repo.getLiveBatchState()).toBeNull();
        await repo.saveLiveBatchState(JSON.stringify({ queue: [{ username: 'alice' }], openedAt: 1, windowEnd: 2 }));
        expect(JSON.parse((await repo.getLiveBatchState()) as string).queue).toEqual([{ username: 'alice' }]);
        await repo.saveLiveBatchState(JSON.stringify({ queue: [{ username: 'bob' }], openedAt: 1, windowEnd: 2 }));
        expect(JSON.parse((await repo.getLiveBatchState()) as string).queue[0].username).toBe('bob'); // upsert, not insert
        await repo.saveLiveBatchState(null);
        expect(await repo.getLiveBatchState()).toBeNull();
    });

    it('getRecapOverview lists every recap row with its snapshot (the panel status card)', async () => {
        // The suite shares one DB file, so scope to unique rows for this test.
        await repo.saveRecap('discord', 'ov-chan-1', 'friends', JSON.stringify({ alice: { title: 'A' } }));
        await repo.saveRecap('mattermost', 'ov-mm-1', '247', null, '2026-12-16T09:00:00.000Z');
        await repo.saveRecap('discord', 'ov-chan-2', '247', null, '2026-12-16T10:00:00.000Z');

        const rows = (await repo.getRecapOverview()).filter((r) => String(r.target_id).startsWith('ov-'));
        expect(rows).toHaveLength(3);
        const friends = rows.find((r) => r.kind === 'friends');
        expect(friends).toMatchObject({ platform: 'discord', target_id: 'ov-chan-1' });
        expect(JSON.parse(friends!.last_snapshot as string)).toEqual({ alice: { title: 'A' } });
        expect(rows.filter((r) => r.kind === '247').length).toBe(2);
    });
});
