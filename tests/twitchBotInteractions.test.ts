import fs from 'fs';
import os from 'os';
import path from 'path';
import { StreamerStateRepository } from '../src/streamerStateRepository';

const created: string[] = [];
let seq = 0;

afterAll(() => {
    process.env.DATABASE_PATH = './data/streamers.db';
    for (const f of created) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
});

/** Each test gets its own temp DB so rows never leak between tests. */
async function freshRepo(): Promise<StreamerStateRepository> {
    const p = path.join(os.tmpdir(), `twitch-int-test-${Date.now()}-${seq++}.db`);
    created.push(p);
    process.env.DATABASE_PATH = p;
    const repo = new StreamerStateRepository();
    await repo.init();
    return repo;
}

describe('twitch_bot_interactions log', () => {
    it('round-trips interactions and returns newest-first', async () => {
        const repo = await freshRepo();
        await repo.logTwitchBotInteraction({ channel: '#alice', username: 'bob', kind: 'chatback', message: 'hey', bot_reply: 'Heyy hey!' });
        await repo.logTwitchBotInteraction({ channel: 'alice', username: 'carol', kind: 'command', message: '!help', command: 'help' });

        const all = await repo.getTwitchBotInteractions({ limit: 10 });
        expect(all).toHaveLength(2);
        expect(all[0].kind).toBe('command'); // newest first (auto-increment id)
        expect(all[0].channel).toBe('alice'); // normalized without '#'
        expect(all[1].kind).toBe('chatback');
    });

    it('filters by channel and kind', async () => {
        const repo = await freshRepo();
        await repo.logTwitchBotInteraction({ channel: 'alice', username: 'bob', kind: 'mention', message: '@washodobot ?' });
        await repo.logTwitchBotInteraction({ channel: 'dave', username: 'erin', kind: 'chatback', message: 'hey', bot_reply: 'Hi!' });

        const byChannel = await repo.getTwitchBotInteractions({ limit: 10, channel: 'alice' });
        expect(byChannel).toHaveLength(1);
        expect(byChannel[0].username).toBe('bob');

        const byKind = await repo.getTwitchBotInteractions({ limit: 10, kind: 'chatback' });
        expect(byKind).toHaveLength(1);
        expect(byKind[0].channel).toBe('dave');
    });

    it('prunes rows older than the cutoff', async () => {
        const repo = await freshRepo();
        await repo.logTwitchBotInteraction({ channel: 'alice', username: 'bob', kind: 'chatback', message: 'hi', bot_reply: 'yo' });
        const before = await repo.getTwitchBotInteractions({ limit: 10 });
        expect(before).toHaveLength(1);

        // Backdate the row: insert and prune both stamp "now", and when they land
        // in the same millisecond the ISO strings are identical — so the strict
        // '<' matches nothing and the prune looks like a no-op. A fixed old
        // timestamp makes the prune assertion deterministic.
        (repo as any).db.prepare('UPDATE twitch_bot_interactions SET created_at = ?').run('2000-01-01T00:00:00.000Z');

        const n = await repo.pruneTwitchBotInteractions(0); // older than *now* → everything
        expect(n).toBe(1);
        const after = await repo.getTwitchBotInteractions({ limit: 10 });
        expect(after).toHaveLength(0);
    });
});
