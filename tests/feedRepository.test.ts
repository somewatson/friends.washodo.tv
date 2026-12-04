import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { FeedRepository, MILESTONE_LADDER, highestMilestone } from '../src/feedRepository';

let tmpPath: string;
let repo: FeedRepository;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `feed-repo-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    repo = new FeedRepository();
    await repo.init();
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

beforeEach(async () => {
    const cleaner = new DatabaseSync(tmpPath);
    cleaner.exec('DELETE FROM feed_events');
    cleaner.close();
});

describe('highestMilestone', () => {
    it('returns null below the first rung', () => {
        expect(highestMilestone(0)).toBeNull();
        expect(highestMilestone(99)).toBeNull();
    });

    it('picks the highest ladder rung at or below the count', () => {
        expect(highestMilestone(100)).toBe(100);
        expect(highestMilestone(1234)).toBe(1000);
        expect(highestMilestone(2599)).toBe(2500);
        expect(highestMilestone(1_000_000)).toBe(100000);
    });

    it('exposes an ascending ladder', () => {
        const sorted = [...MILESTONE_LADDER].sort((a, b) => a - b);
        expect(MILESTONE_LADDER).toEqual(sorted);
    });
});

describe('FeedRepository.recordEvent', () => {
    it('records an event with a lowercased actor and a JSON payload', async () => {
        const recorded = await repo.recordEvent({
            type: 'twitch_live',
            actor: 'Shodesu',
            payload: { title: 'Hello world' },
            occurredAt: '2026-12-04T10:00:00.000Z',
            dedupKey: 'stream-1',
        });
        expect(recorded).toBe(true);

        const { items } = await repo.getFeed({});
        expect(items).toHaveLength(1);
        expect(items[0].actor).toBe('shodesu');
        expect(items[0].type).toBe('twitch_live');
        expect(items[0].payload).toEqual({ title: 'Hello world' });
    });

    it('is idempotent for the same (type, actor, dedup key)', async () => {
        const input = { type: 'youtube_upload' as const, actor: 'a', dedupKey: 'video-1' };
        expect(await repo.recordEvent(input)).toBe(true);
        expect(await repo.recordEvent(input)).toBe(false);
        expect(await repo.count()).toBe(1);
    });

    it('rejects empty actors and empty dedup keys', async () => {
        expect(await repo.recordEvent({ type: 'milestone', actor: '', dedupKey: 'x' })).toBe(false);
        expect(await repo.recordEvent({ type: 'milestone', actor: 'a', dedupKey: '' })).toBe(false);
        expect(await repo.count()).toBe(0);
    });
});

describe('FeedRepository.getFeed', () => {
    it('orders newest first and paginates with a cursor', async () => {
        for (let i = 1; i <= 5; i++) {
            await repo.recordEvent({
                type: 'twitch_offline',
                actor: 'a',
                occurredAt: `2026-12-0${i}T00:00:00.000Z`,
                dedupKey: `k${i}`,
            });
        }

        const page1 = await repo.getFeed({ limit: 2 });
        expect(page1.items.map((i) => i.dedupKey)).toEqual(['k5', 'k4']);
        expect(page1.nextBefore).toBe(page1.items[1].id);

        const page2 = await repo.getFeed({ limit: 2, beforeId: page1.nextBefore! });
        expect(page2.items.map((i) => i.dedupKey)).toEqual(['k3', 'k2']);
        expect(page2.nextBefore).toBe(page2.items[1].id);

        const page3 = await repo.getFeed({ limit: 2, beforeId: page2.nextBefore! });
        expect(page3.items.map((i) => i.dedupKey)).toEqual(['k1']);
        expect(page3.nextBefore).toBeNull();
    });

    it('filters by type and actor', async () => {
        await repo.recordEvent({ type: 'twitch_live', actor: 'a', dedupKey: 't1' });
        await repo.recordEvent({ type: 'youtube_upload', actor: 'b', dedupKey: 'y1' });
        await repo.recordEvent({ type: 'milestone', actor: 'a', dedupKey: 'twitch:100' });

        const twitchOnly = await repo.getFeed({ types: ['twitch_live', 'twitch_offline'] });
        expect(twitchOnly.items.map((i) => i.type)).toEqual(['twitch_live']);

        const actorFiltered = await repo.getFeed({ actors: ['A'] });
        expect(actorFiltered.items.map((i) => i.actor)).toEqual(['a', 'a']);
    });

    it('caps the limit at 100', async () => {
        for (let i = 0; i < 120; i++) {
            await repo.recordEvent({ type: 'twitch_offline', actor: 'a', dedupKey: `c${i}` });
        }
        const page = await repo.getFeed({ limit: 1000 });
        expect(page.items).toHaveLength(100);
        expect(page.nextBefore).not.toBeNull();
    });
});

describe('FeedRepository.recordMilestone', () => {
    it('records the highest crossed rung once and never re-records the same count', async () => {
        expect(await repo.recordMilestone('c', 'twitch', 80)).toBe(false);
        expect(await repo.recordMilestone('c', 'twitch', 1200)).toBe(true);

        const { items } = await repo.getFeed({ types: ['milestone'] });
        expect(items[0].payload).toEqual({ source: 'twitch', value: 1000 });

        // Same count -> no-op; next rung -> a new record.
        expect(await repo.recordMilestone('c', 'twitch', 1200)).toBe(false);
        expect(await repo.recordMilestone('c', 'twitch', 2600)).toBe(true);
        expect(await repo.count()).toBe(2);
    });

    it('tracks twitch and youtube sources independently', async () => {
        await repo.recordMilestone('c', 'twitch', 500);
        await repo.recordMilestone('c', 'youtube', 500);

        const { items } = await repo.getFeed({ types: ['milestone'] });
        expect(items).toHaveLength(2);
        expect(new Set(items.map((i) => i.dedupKey))).toEqual(new Set(['twitch:500', 'youtube:500']));
    });
});

describe('FeedRepository retention', () => {
    it('prunes to the newest 2000 events', async () => {
        // Bulk-insert a few more than the cap, oldest first.
        const db = new DatabaseSync(tmpPath);
        const ins = db.prepare(
            'INSERT INTO feed_events (type, actor, payload, occurred_at, dedup_key) VALUES (?, ?, ?, ?, ?)'
        );
        for (let i = 0; i < 2005; i++) {
            ins.run('twitch_offline', 'a', '{}', new Date(Date.now() - i * 1000).toISOString(), `bulk-${i}`);
        }
        db.close();

        // A new insert triggers the prune.
        await repo.recordEvent({ type: 'milestone', actor: 'z', dedupKey: 'fresh' });
        expect(await repo.count()).toBe(2000);
    });
});
