import fs from 'fs';
import os from 'os';
import path from 'path';
import { StreamerStateRepository } from '../src/streamerStateRepository';
import { raidTimestampMs, raidLabel, raidHypeReason } from '../src/utils/raidHype';

const created: string[] = [];
let seq = 0;

afterAll(() => {
    process.env.DATABASE_PATH = './data/streamers.db';
    for (const f of created) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
});

async function freshRepo(): Promise<StreamerStateRepository> {
    const p = path.join(os.tmpdir(), `raid-hype-test-${Date.now()}-${seq++}.db`);
    created.push(p);
    process.env.DATABASE_PATH = p;
    const repo = new StreamerStateRepository();
    await repo.init();
    return repo;
}

describe('raidHypeReason (the raid-hype window predicate)', () => {
    const T = 1_700_000_000_000; // a fixed epoch-ms anchor
    const raids = [
        { username: 'raiderA', tmi_sent_ts: T, viewer_count: 42 },
        { username: 'raiderB', tmi_sent_ts: T + 10 * 60000, viewer_count: 7 },
    ];

    it('flags a message inside the window after a raid', () => {
        expect(raidHypeReason(raids, T + 30_000, 5)).toMatch(/raid by @raiderA/);
        expect(raidHypeReason(raids, T + 5 * 60000, 5)).toMatch(/raid by @raiderA/);
        // Boundary: exactly `windowMinutes` after still counts.
        expect(raidHypeReason(raids, T + 5 * 60000, 5)).not.toBeNull();
        expect(raidHypeReason(raids, T + 10 * 60000 + 60_000, 5)).toMatch(/raid by @raiderB/);
    });

    it('ignores messages before the raid, after the window, or with no raids', () => {
        expect(raidHypeReason(raids, T - 1000, 5)).toBeNull();        // before the raid
        expect(raidHypeReason(raids, T + 5 * 60000 + 1, 5)).toBeNull(); // just past the window
        expect(raidHypeReason([], T + 30_000, 5)).toBeNull();          // no raids recorded
        expect(raidHypeReason(raids, T + 30_000, 0)).toBeNull();       // window disabled
        expect(raidHypeReason(null, T + 30_000, 5)).toBeNull();
        expect(raidHypeReason(raids, NaN, 5)).toBeNull();              // no message ts
    });

    it('includes the viewer count in the label', () => {
        expect(raidLabel({ username: 'raiderA', viewer_count: 42 })).toBe('raid by @raiderA (42 viewers)');
        expect(raidLabel({ username: 'raiderA', viewer_count: null })).toBe('raid by @raiderA');
        expect(raidLabel(null)).toBe('raid');
    });

    it('prefers tmi_sent_ts over occurred_at and falls back to occurred_at', () => {
        const ev = { tmi_sent_ts: 111, occurred_at: new Date(222).toISOString() };
        expect(raidTimestampMs(ev)).toBe(111);
        expect(raidTimestampMs({ occurred_at: new Date(222).toISOString() })).toBe(222);
        expect(Number.isNaN(raidTimestampMs({}))).toBe(true);
    });
});

describe('chat_raid_events storage', () => {
    it('round-trips a raid record (channel filter + all-channels readout)', async () => {
        const repo = await freshRepo();
        await repo.recordChatRaid({ channel: '#Washodo', username: 'raiderA', viewer_count: 42, tmi_sent_ts: 1_700_000_000_000 });
        await repo.recordChatRaid({ channel: 'puddotv', username: 'raiderB', viewer_count: 7, tmi_sent_ts: 1_700_006_000_000 });
        const since = new Date(1_699_999_000_000).toISOString();
        const forWashodo = await repo.getRecentRaidEvents('washodo', since);
        expect(forWashodo.length).toBe(1);
        expect(forWashodo[0].username).toBe('raiderA');
        expect(forWashodo[0].channel).toBe('washodo'); // normalized (no #)
        expect(forWashodo[0].viewer_count).toBe(42);
        const all = await repo.getRecentRaidEvents(null, since);
        expect(all.map((r) => r.username).sort()).toEqual(['raiderA', 'raiderB']);
        // Newest-first.
        expect(all[0].username).toBe('raiderB');
        const none = await repo.getRecentRaidEvents('other', since);
        expect(none.length).toBe(0);
    });

    it('prunes events older than the retention window', async () => {
        const repo = await freshRepo();
        const old = new Date(Date.now() - 3 * 3600000).toISOString();
        await repo.recordChatRaid({ channel: 'washodo', username: 'oldRaid', occurred_at: old });
        await repo.recordChatRaid({ channel: 'washodo', username: 'freshRaid', occurred_at: new Date().toISOString() });
        expect((await repo.getRecentRaidEvents(null, '2000-01-01T00:00:00Z')).length).toBe(2);
        await repo.pruneChatRaidEvents(2);
        const left = await repo.getRecentRaidEvents(null, '2000-01-01T00:00:00Z');
        expect(left.length).toBe(1);
        expect(left[0].username).toBe('freshRaid');
    });
});
