import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { UserRepository } from '../src/repositories/userRepository';
import { PostRepository, utcDay } from '../src/repositories/postRepository';
import { MemberDigestService } from '../src/services/member.digest.service';
import * as emailService from '../src/services/email.service';

let tmpPath: string;
let userRepo: UserRepository;
let postRepo: PostRepository;
let service: MemberDigestService;

let sendEmailSpy: jest.SpyInstance;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `digest-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    process.env.BASE_URL = 'http://localhost:3000';
    process.env.APP_ENV = 'development';
    sendEmailSpy = jest.spyOn(emailService, 'sendEmail').mockResolvedValue(true);
    userRepo = new UserRepository();
    await userRepo.init();
    postRepo = new PostRepository();
    await postRepo.init();
    service = new MemberDigestService(postRepo, userRepo);
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    sendEmailSpy.mockRestore();
});

beforeEach(async () => {
    const cleaner = new DatabaseSync(tmpPath);
    cleaner.exec('DELETE FROM member_digest_log');
    cleaner.exec('UPDATE member_digest_settings SET is_enabled = 0, last_run_at = NULL');
    cleaner.exec('DELETE FROM posts');
    cleaner.exec('DELETE FROM push_subscriptions');
    cleaner.exec('DELETE FROM notification_channels');
    cleaner.exec('DELETE FROM users');
    cleaner.close();
    sendEmailSpy.mockClear();
});

async function makeRecipient(email = 'fan@example.com') {
    const u = await userRepo.createUser({ email, passwordHash: 'x', displayName: 'Fan' });
    await userRepo.updateUser(u.id, { emailVerified: true });
    await userRepo.upsertEmailChannel(u.id, email, true);
    return u.id;
}

describe('MemberDigestService', () => {
    it('emails the verified opted-in audience the posts published for today', async () => {
        await makeRecipient();                       // verified + email channel
        await makeRecipient('silent@example.com');    // also a recipient
        // A user whose email channel is turned off must not get the mail.
        const offId = await makeRecipient('off@example.com');
        await userRepo.setEmailChannelActive(offId, false);
        // An unverified user must not get the mail either.
        const unver = await userRepo.createUser({ email: 'un@example.com', passwordHash: 'x', displayName: 'U' });
        await userRepo.upsertEmailChannel(unver.id, 'un@example.com', false);

        postRepo.addPost(1, { body: 'A digest post', url: 'https://example.com/x', status: 'digest', digestDate: utcDay() });

        const result = await service.runFor(new Date());
        expect(result.published).toBe(true);
        expect(result.postsCount).toBe(1);
        expect(result.recipients).toBe(2);
        expect(sendEmailSpy).toHaveBeenCalledTimes(2);

        const toAll = sendEmailSpy.mock.calls.map((c) => (c[0] as { to: string }).to);
        expect(toAll).toEqual(expect.arrayContaining(['fan@example.com', 'silent@example.com']));
        expect(toAll).not.toContain('off@example.com');
        expect(toAll).not.toContain('un@example.com');

        const subject = sendEmailSpy.mock.calls[0][0] as { subject: string; html: string };
        expect(subject.subject).toContain('From the community');
        expect(subject.html).toContain('A digest post');

        // The run is logged + stamped on the settings row.
        expect(postRepo.getMemberDigestSettings().last_run_at).toBeTruthy();
        expect(postRepo.getMemberDigestRuns(5)).toHaveLength(1);
    });

    it('runs cleanly (and logs) when there is nothing to publish', async () => {
        await makeRecipient();
        const result = await service.runFor(new Date());
        expect(result).toMatchObject({ published: false, postsCount: 0, recipients: 0 });
        expect(sendEmailSpy).not.toHaveBeenCalled();
        expect(postRepo.getMemberDigestRuns(5)).toHaveLength(1);
    });

    it('renders the /feed digest section when posts exist', async () => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const ejs = require('ejs');
        const html = await ejs.renderFile(path.join(__dirname, '../views/feed.ejs'), {
            title: 'For You | Washodo Activity Feed',
            description: 'Test feed render',
            env: 'development',
            umamiWebsiteId: 'test-id',
            umamiScriptUrl: 'https://test.local/script.js',
            bodyAttrs: ' data-loaded="true" data-route="feed"',
            activeNav: 'feed',
            activeFilter: '',
            activeActor: '',
            feedAvatars: {},
            pinnedItems: [],
            community: [],
            liveNow: [],
            groups: [],
            nextBefore: null,
            digestPosts: [{ id: 1, author: 'Fan', body: 'A digest post', url: '' }],
        });
        expect(html).toContain("today's digest");
        expect(html).toContain('A digest post');
        expect(html).toContain('Fan');
    });

    it('publishes only the day bucket asked for', async () => {
        await makeRecipient();
        postRepo.addPost(11, { body: 'Today', status: 'digest', digestDate: utcDay() });
        postRepo.addPost(11, { body: 'Tomorrow', status: 'digest', digestDate: new Date(Date.now() + 86400000).toISOString().slice(0, 10) });

        const result = await service.runFor(new Date());
        expect(result.postsCount).toBe(1);
        const html = sendEmailSpy.mock.calls[0][0] as { html: string };
        expect(html.html).toContain('Today');
        expect(html.html).not.toContain('Tomorrow');
    });
});
