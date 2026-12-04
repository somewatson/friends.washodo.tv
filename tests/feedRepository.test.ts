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
    cleaner.exec('DELETE FROM feed_milestone_state');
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

    it('records admin posts as normal events (moderatable like the rest)', async () => {
        const recorded = await repo.recordEvent({
            type: 'admin_post',
            actor: 'warden',
            payload: { text: 'Community night Friday!', url: null, author: 'Washodo Ward' },
            dedupKey: 'post:123:abc',
        });
        expect(recorded).toBe(true);

        const { items } = await repo.getFeed({ types: ['admin_post'] });
        expect(items).toHaveLength(1);
        expect(items[0].actor).toBe('warden');
        expect(items[0].payload.text).toBe('Community night Friday!');
    });

    it('looks up an event by id and merges payload patches (preview backfill)', async () => {
        await repo.recordEvent({
            type: 'admin_post',
            actor: 'warden',
            payload: { text: 'Old post', url: 'https://example.com/x' },
            dedupKey: 'post:old:1',
        });
        const { items } = await repo.getFeed({ types: ['admin_post'] });
        const id = items[0].id;

        const found = await repo.getEventById(id);
        expect(found).not.toBeNull();
        expect(found!.type).toBe('admin_post');
        expect(await repo.getEventById(9999)).toBeNull();

        expect(await repo.updateEventPayload(id, { meta: { title: 'Example', iconUrl: 'https://example.com/i.png' } })).toBe(true);
        const updated = await repo.getEventById(id);
        expect(updated!.payload.meta).toEqual({ title: 'Example', iconUrl: 'https://example.com/i.png' });
        expect(updated!.payload.text).toBe('Old post'); // untouched fields preserved
        expect(await repo.updateEventPayload(9999, { meta: {} })).toBe(false);
    });

    it('caps the limit at 200', async () => {
        for (let i = 0; i < 220; i++) {
            await repo.recordEvent({ type: 'twitch_offline', actor: 'a', dedupKey: `c${i}` });
        }
        const page = await repo.getFeed({ limit: 1000 });
        expect(page.items).toHaveLength(200);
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

    it('does not emit milestones for historic counts on the first observation', async () => {
        // Exactly the "switched the feed on for the first time" case: everyone
        // already has a follower count, so no milestone events may be fabricated.
        expect(await repo.recordMilestone('veteran', 'twitch', 5000)).toBe(false);
        expect(await repo.recordMilestone('veteran', 'youtube', 12000)).toBe(false);
        expect(await repo.count()).toBe(0);

        // Growth past those baselines DOES emit a milestone.
        expect(await repo.recordMilestone('veteran', 'twitch', 10000)).toBe(true);
        expect(await repo.recordMilestone('veteran', 'youtube', 25000)).toBe(true);
        const { items } = await repo.getFeed({ types: ['milestone'] });
        expect(items.map((i) => i.payload.value)).toEqual(expect.arrayContaining([10000, 25000]));
    });

    it('establishes a baseline even below the first rung', async () => {
        // A small channel is first seen at 50 followers: baseline 0, no event.
        expect(await repo.recordMilestone('small', 'twitch', 50)).toBe(false);
        // Crossing 100 later is real, trackable growth -> event.
        expect(await repo.recordMilestone('small', 'twitch', 150)).toBe(true);
        const { items } = await repo.getFeed({ types: ['milestone'] });
        expect(items[0].payload.value).toBe(100);
    });

    it('tracks twitch and youtube sources independently', async () => {
        await repo.recordMilestone('c', 'twitch', 100);
        await repo.recordMilestone('c', 'youtube', 500);
        await repo.recordMilestone('c', 'twitch', 1200);
        await repo.recordMilestone('c', 'youtube', 2600);

        const { items } = await repo.getFeed({ types: ['milestone'] });
        expect(items).toHaveLength(2);
        expect(new Set(items.map((i) => i.dedupKey))).toEqual(new Set(['twitch:1000', 'youtube:2500']));
    });
});

describe('FeedRepository pinned posts', () => {
    it('defaults to unpinned, filters pinnedOnly, and toggles via setPinned', async () => {
        await repo.recordEvent({ type: 'admin_post', actor: 'warden', payload: { text: 'A' }, dedupKey: 'p1' });
        const all = await repo.getFeed({ types: ['admin_post'] });
        expect(all.items[0].pinned).toBe(0);

        expect((await repo.getFeed({ types: ['admin_post'], pinnedOnly: true })).items).toHaveLength(0);
        expect(await repo.setPinned(all.items[0].id, true)).toBe(true);
        expect((await repo.getFeed({ types: ['admin_post'], pinnedOnly: true })).items).toHaveLength(1);
        expect(await repo.setPinned(all.items[0].id, false)).toBe(true);
        expect((await repo.getFeed({ types: ['admin_post'], pinnedOnly: true })).items).toHaveLength(0);
        expect(await repo.setPinned(999999, true)).toBe(false);
    });

    it('still respects the visible/hidden filter for pinned posts', async () => {
        await repo.recordEvent({ type: 'admin_post', actor: 'warden', payload: { text: 'A' }, dedupKey: 'p2' });
        const { items } = await repo.getFeed({ types: ['admin_post'] });
        await repo.setPinned(items[0].id, true);
        await repo.setHidden(items[0].id, true);
        expect((await repo.getFeed({ types: ['admin_post'], pinnedOnly: true })).items).toHaveLength(0);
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
