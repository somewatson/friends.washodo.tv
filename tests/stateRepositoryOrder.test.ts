import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { StreamerStateRepository } from '../src/streamerStateRepository';

let tmpPath: string;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `state-repo-order-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;

    // Pre-create a db that mimics the legacy state: every tracked_entity has
    // order_index = 0 (rows added before the column existed or via import).
    const db = new DatabaseSync(tmpPath);
    db.exec(`
        CREATE TABLE tracked_entities (
            username TEXT PRIMARY KEY,
            platform TEXT,
            category TEXT,
            is_active INTEGER DEFAULT 1,
            notify_enabled INTEGER DEFAULT 1,
            show_on_page INTEGER DEFAULT 1,
            order_index INTEGER DEFAULT 0
        )
    `);
    const insert = db.prepare('INSERT INTO tracked_entities (username, platform, category, order_index) VALUES (?, ?, ?, 0)');
    // Inserted out of alphabetical order on purpose; rowid (insertion order) is the tiebreak.
    for (const u of ['zulu', 'alpha', 'mike', 'bravo']) {
        insert.run(u, 'twitch', 'member');
    }
    db.close();
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

describe('StreamerStateRepository ordering', () => {
    let repo: StreamerStateRepository;

    beforeEach(async () => {
        repo = new StreamerStateRepository();
        await repo.init();
    });

    it('normalizes legacy all-0 order_index rows to distinct 0..n-1 in a stable order', async () => {
        const streamers = await repo.getStreamers();
        expect(streamers.map(s => s.order_index)).toEqual([0, 1, 2, 3]);
        expect(streamers.map(s => s.username)).toEqual(['zulu', 'alpha', 'mike', 'bravo']);
    });

    it('persists a drag-reorder with sequential order indexes regardless of payload indexes', async () => {
        // The client sends { username, orderIndex } pairs; position in the array must win.
        await repo.updateStreamerOrder([
            { username: 'bravo', orderIndex: 99 },
            { username: 'alpha', orderIndex: 0 },
            { username: 'mike', orderIndex: 0 }, // intentional duplicate is harmless
            { username: 'zulu', orderIndex: 5 },
        ]);

        const streamers = await repo.getStreamers();
        expect(streamers.map(s => s.username)).toEqual(['bravo', 'alpha', 'mike', 'zulu']);
        expect(streamers.map(s => s.order_index)).toEqual([0, 1, 2, 3]);
    });

    it('assigns new entities the next index (MAX+1) after normalization', async () => {
        await repo.addTrackedEntity('newcomer', 'friend');

        const streamers = await repo.getStreamers();
        const newcomer = streamers.find(s => s.username === 'newcomer');
        expect(newcomer).toBeDefined();
        expect(newcomer.order_index).toBe(4);
    });
});
