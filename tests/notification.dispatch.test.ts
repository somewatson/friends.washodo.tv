import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { UserRepository } from '../src/repositories/userRepository';
import { NotificationDispatch, NotifyEvent } from '../src/services/notification.dispatch';
import { PushGateway, PushPayload, PushSubscriptionRow } from '../src/services/push.service';
import * as emailService from '../src/services/email.service';

let tmpPath: string;
let repo: UserRepository;

/** Deterministic push gateway for dispatch tests. */
class FakePush implements PushGateway {
    sent: PushSubscriptionRow[][] = [];
    throwOnSend = false;
    isConfigured = true;
    publicKey = 'test-key';
    async sendToSubscriptions(subs: PushSubscriptionRow[], _payload: PushPayload): Promise<number> {
        if (this.throwOnSend) throw new Error('push boom');
        this.sent.push(subs);
        return subs.length;
    }
}

const twitchLive: NotifyEvent = {
    type: 'twitch_live',
    streamerUsername: 'alice',
    eventKey: 'stream-1',
    channelName: 'Alice',
    title: 'Evening stream',
    url: 'https://www.twitch.tv/alice',
};

let sendEmailSpy: jest.SpyInstance;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `dispatch-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    process.env.APP_ENV = 'development';
    sendEmailSpy = jest.spyOn(emailService, 'sendEmail').mockResolvedValue(true);
    repo = new UserRepository();
    await repo.init();
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    sendEmailSpy.mockRestore();
});

beforeEach(async () => {
    const cleaner = new DatabaseSync(tmpPath);
    cleaner.exec('DELETE FROM user_notification_log');
    cleaner.exec('DELETE FROM push_subscriptions');
    cleaner.exec('DELETE FROM notification_channels');
    cleaner.exec('DELETE FROM user_follows');
    cleaner.exec('DELETE FROM users');
    cleaner.close();
    sendEmailSpy.mockClear();
});

/** A verified follower with push + email set up to follow `alice`. */
async function makeReadyFollower(email = 'fan@example.com') {
    const u = await repo.createUser({ email, passwordHash: 'x', displayName: 'Fan' });
    await repo.updateUser(u.id, { emailVerified: true });
    await repo.upsertEmailChannel(u.id, email, true);
    await repo.addPushSubscription(u.id, { endpoint: 'https://push.example/1', p256dh: 'p1', auth: 'a1' });
    await repo.addFollow(u.id, 'alice', {});
    return u.id;
}

describe('NotificationDispatch', () => {
    it('delivers push + email to a ready follower', async () => {
        const push = new FakePush();
        const dispatch = new NotificationDispatch(repo, push);
        await makeReadyFollower();

        const delivered = await dispatch.dispatch(twitchLive);
        expect(delivered).toBe(2);
        expect(push.sent).toHaveLength(1);
        expect(sendEmailSpy).toHaveBeenCalledTimes(1);
        const emailCall = sendEmailSpy.mock.calls[0][0];
        expect(emailCall.to).toBe('fan@example.com');
        expect(emailCall.subject).toContain('Alice is live');
        expect(emailCall.html).toContain('Evening stream');
    });

    it('never double-delivers the same event (per-channel dedup)', async () => {
        const push = new FakePush();
        const dispatch = new NotificationDispatch(repo, push);
        await makeReadyFollower();

        await dispatch.dispatch(twitchLive);
        expect(push.sent).toHaveLength(1);
        expect(sendEmailSpy).toHaveBeenCalledTimes(1);

        // Second pass of the poll loop: the event is now deduped.
        const second = await dispatch.dispatch(twitchLive);
        expect(second).toBe(0);
        expect(push.sent).toHaveLength(1);
        expect(sendEmailSpy).toHaveBeenCalledTimes(1);
    });

    it('respects the per-platform follow flag', async () => {
        const push = new FakePush();
        const dispatch = new NotificationDispatch(repo, push);
        const uid = await makeReadyFollower();
        repo.updateFollowFlags(uid, 'alice', { notifyTwitch: false });

        expect(await dispatch.dispatch(twitchLive)).toBe(0);
        expect(push.sent).toHaveLength(0);
        expect(sendEmailSpy).not.toHaveBeenCalled();

        // YouTube lives key off notify_youtube instead.
        repo.updateFollowFlags(uid, 'alice', { notifyYoutube: false });
        expect(await dispatch.dispatch({ ...twitchLive, type: 'youtube_live', eventKey: 'vid-1' })).toBe(0);
    });

    it('skips email for unverified users and stopped email channels', async () => {
        const push = new FakePush();
        const dispatch = new NotificationDispatch(repo, push);
        await makeReadyFollower('unverified@example.com');

        // Unverified → email skipped, push still delivered.
        const u = repo.getUserByEmail('unverified@example.com')!;
        await repo.updateUser(u.id, { emailVerified: false });
        const first = await dispatch.dispatch(twitchLive);
        expect(first).toBe(1); // push only

        // Channel disabled → email skipped too.
        const email = 'second@example.com';
        await makeReadyFollower(email);
        await repo.setEmailChannelActive(repo.getUserByEmail(email)!.id, false);
        const second = await dispatch.dispatch({ ...twitchLive, eventKey: 'stream-2' });
        expect(second).toBe(1); // push only
    });

    it('returns zero when no one follows the streamer', async () => {
        const dispatch = new NotificationDispatch(repo, new FakePush());
        expect(await dispatch.dispatch(twitchLive)).toBe(0);
    });

    it('keeps fan-out alive when push delivery throws (isolation)', async () => {
        const push = new FakePush();
        push.throwOnSend = true;
        const dispatch = new NotificationDispatch(repo, push);
        await makeReadyFollower();

        // The per-user block fails together, but dispatch resolves and never throws.
        const res = await dispatch.dispatch(twitchLive);
        expect([0, 1]).toContain(res);
        await expect(dispatch.dispatch({ ...twitchLive, eventKey: 'stream-2' })).resolves.toBeGreaterThanOrEqual(0);
    });
});
