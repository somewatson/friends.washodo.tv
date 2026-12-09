import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { InteractionsRepository } from '../src/repositories/interactionsRepository';
import { UserRepository } from '../src/repositories/userRepository';
import { PostRepository } from '../src/repositories/postRepository';

let tmpPath: string;
let interactions: InteractionsRepository;
let userRepo: UserRepository;
let postRepo: PostRepository;
let postId: number;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `interactions-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    userRepo = new UserRepository();
    await userRepo.init();
    postRepo = new PostRepository();
    await postRepo.init();
    interactions = new InteractionsRepository();
    await interactions.init();

    const u = await userRepo.createUser({ email: 'reactor@example.com', passwordHash: 'x', displayName: 'Reactor' });
    postId = postRepo.addPost(u.id, { body: 'A post', status: 'live' }).id;
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

beforeEach(async () => {
    const cleaner = new DatabaseSync(tmpPath);
    cleaner.exec('DELETE FROM post_comments');
    cleaner.exec('DELETE FROM post_reactions');
    cleaner.close();
});

describe('post interactions', () => {
    it('toggles a reaction and counts it (one per user per emoji)', async () => {
        const first = await interactions.toggleReaction(postId, 1, '❤️');
        expect(first.added).toBe(true);
        expect(first.counts['❤️']).toBe(1);

        const toggleOff = await interactions.toggleReaction(postId, 1, '❤️');
        expect(toggleOff.added).toBe(false);
        expect(toggleOff.counts['❤️']).toBeUndefined();

        await interactions.toggleReaction(postId, 1, '🔥');
        const counts = await interactions.getInteractionSummaries([postId]);
        expect(counts.get(postId)?.reactions).toEqual({ '🔥': 1 });
    });

    it('adds comments, lists them newest-first, and hides them', async () => {
        const one = await interactions.addComment(postId, 1, 'First!');
        const two = await interactions.addComment(postId, 1, 'Second');
        expect(one.body).toBe('First!');
        expect(two.user_id).toBe(1);

        const { items } = await interactions.getComments(postId, {});
        expect(items.map((c) => c.body)).toEqual(['First!', 'Second']);
        expect(items[0].authorName).toBe('Reactor');

        expect(await interactions.hideComment(two.id)).toBe(true);
        const after = await interactions.getComments(postId, {});
        expect(after.items.map((c) => c.body)).toEqual(['First!']);
    });

    it('summary carries comment counts', async () => {
        await interactions.addComment(postId, 1, 'Hi');
        const summary = (await interactions.getInteractionSummaries([postId])).get(postId);
        expect(summary?.commentCount).toBe(1);
    });
});
