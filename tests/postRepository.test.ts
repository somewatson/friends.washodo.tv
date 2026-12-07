import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { PostRepository, nextUtcDay, utcDay } from '../src/repositories/postRepository';

let tmpPath: string;
let repo: PostRepository;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `post-repo-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    repo = new PostRepository();
    await repo.init();
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

beforeEach(async () => {
    const cleaner = new DatabaseSync(tmpPath);
    cleaner.exec('DELETE FROM posts');
    cleaner.close();
});

describe('tiers (seeded + DB-driven)', () => {
    it('seeds free / supporter / vip with the agreed limits', () => {
        expect(repo.getTier('free')?.daily_post_limit).toBe(0);
        expect(repo.getTier('supporter')?.daily_post_limit).toBe(1);
        expect(repo.getTier('vip')?.daily_post_limit).toBe(5);
        expect(repo.getTier('vip')?.pin_eligible).toBe(1);
        expect(repo.getTiers().map((t) => t.slug)).toEqual(['free', 'supporter', 'vip']);
    });
});

describe('posts + daily limit counting', () => {
    it('counts only live posts of the UTC day', () => {
        const day = utcDay();
        repo.addPost(1, { body: 'One', status: 'live' });
        repo.addPost(1, { body: 'Two', status: 'live' });
        repo.addPost(1, { body: 'Queued', status: 'digest', digestDate: nextUtcDay() });

        expect(repo.countLivePostsOnDay(1, day)).toBe(2);
        // A different day (or a digest queued post) is not counted.
        expect(repo.countLivePostsOnDay(1, '2020-01-01')).toBe(0);
    });

    it('does not count hidden live posts toward the limit', async () => {
        const p = repo.addPost(2, { body: 'Hidden', status: 'live' });
        repo.setPostHidden(p.id, true);
        expect(repo.countLivePostsOnDay(2, utcDay())).toBe(0);
    });

    it("lists a user's posts newest first and queries the digest bucket", () => {
        const tomorrow = nextUtcDay();
        repo.addPost(3, { body: 'Older', status: 'digest', digestDate: tomorrow });
        repo.addPost(3, { body: 'Newest', status: 'live' });

        const mine = repo.getPostsForUser(3, 5);
        expect(mine).toHaveLength(2);
        expect(mine[0].body).toBe('Newest');
        expect(mine[0].status).toBe('live');

        expect(repo.getPostsForDigestDate(tomorrow).map((p) => p.body)).toEqual(['Older']);
        expect(repo.getPostsForDigestDate(nextUtcDay(new Date(Date.now() + 2 * 86400000)))).toEqual([]);
    });
});
