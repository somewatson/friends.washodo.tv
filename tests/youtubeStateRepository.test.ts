import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { StreamerStateRepository } from '../src/streamerStateRepository';
import { YouTubeStateRepository } from '../src/youtubeStateRepository';

let tmpPath: string;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `yt-repo-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    // StreamerStateRepository.init() creates the full schema, including the
    // `youtube_channels` and `streamer_links` tables (with notification_type).
    const schemaRepo = new StreamerStateRepository();
    await schemaRepo.init();

    // YouTubeStateRepository.init() creates the daily-digest tables
    // (youtube_pending, youtube_digest_settings).
    const ytSchemaRepo = new YouTubeStateRepository();
    await ytSchemaRepo.init();

    // Seed parent tracked_entities rows so the FOREIGN KEY constraints on
    // youtube_channels(streamer_id) and streamer_links(streamer_id) are satisfied.
    const seeder = new DatabaseSync(tmpPath);
    const parentUsers = [
        'shodesu', 'person-a', 'person-b', 'toggle-test',
        'notify-test', 'reorder-test', 'link-test', 'dflt-test'
    ];
    const insert = seeder.prepare('INSERT OR IGNORE INTO tracked_entities (username, platform, category) VALUES (?, ?, ?)');
    for (const user of parentUsers) {
        insert.run(user, 'twitch', 'member');
    }
    seeder.close();
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

describe('YouTubeStateRepository', () => {
    let repo: YouTubeStateRepository;

    beforeEach(async () => {
        // Isolate tests: wipe rows from the shared schema each run.
        const cleaner = new DatabaseSync(tmpPath);
        cleaner.exec('DELETE FROM youtube_channels');
        cleaner.exec('DELETE FROM streamer_links');
        cleaner.exec('DELETE FROM youtube_pending');
        cleaner.close();

        repo = new YouTubeStateRepository();
        await repo.init();
        process.env.DATABASE_PATH = tmpPath;
    });

    it('saves a channel with the correct field mapping and returns it by streamer', async () => {
        await repo.saveChannel({
            streamer_id: 'shodesu',
            channel_id: 'UC123abc',
            channel_name: 'Shodesu Channel',
            url: 'https://www.youtube.com/channel/UC123abc',
            is_visible: 1,
            notifications_enabled: 1,
            notification_type: 'all'
        });

        const channels = await repo.getChannelsByStreamer('SHODESU'); // case-insensitive lookup
        expect(channels).toHaveLength(1);
        expect(channels[0]).toMatchObject({
            streamer_id: 'shodesu',
            channel_id: 'UC123abc',
            channel_name: 'Shodesu Channel',
            is_visible: 1,
            notifications_enabled: 1,
            notification_type: 'all'
        });
    });

    it('returns only channels with notifications enabled', async () => {
        await repo.saveChannel({
            streamer_id: 'person-a',
            channel_id: 'UCaaa',
            channel_name: 'A',
            url: 'https://example.com/a',
            is_visible: 1,
            notifications_enabled: 1,
            notification_type: 'live'
        });
        await repo.saveChannel({
            streamer_id: 'person-b',
            channel_id: 'UCbbb',
            channel_name: 'B',
            url: 'https://example.com/b',
            is_visible: 1,
            notifications_enabled: 0,
            notification_type: 'all'
        });

        const enabled = await repo.getEnabledChannels();
        expect(enabled).toHaveLength(1);
        expect(enabled[0].channel_id).toBe('UCaaa');
    });

    it('toggles visibility without clobbering other fields', async () => {
        await repo.saveChannel({
            streamer_id: 'toggle-test',
            channel_id: 'UCtoggle',
            channel_name: 'Toggle',
            url: 'https://example.com/toggle',
            is_visible: 1,
            notifications_enabled: 0,
            notification_type: 'live'
        });
        const [saved] = await repo.getChannelsByStreamer('toggle-test');

        await repo.setChannelVisibility(saved.id, false);

        const [after] = await repo.getChannelsByStreamer('toggle-test');
        expect(after.is_visible).toBe(0);
        // other fields intact
        expect(after.channel_id).toBe('UCtoggle');
        expect(after.channel_name).toBe('Toggle');
    });

    it('toggles notifications_enabled without clobbering other fields', async () => {
        await repo.saveChannel({
            streamer_id: 'notify-test',
            channel_id: 'UCnotify',
            channel_name: 'Notify',
            url: 'https://example.com/n',
            is_visible: 0,
            notifications_enabled: 0,
            notification_type: 'all'
        });
        const [saved] = await repo.getChannelsByStreamer('notify-test');

        await repo.setChannelNotificationEnabled(saved.id, true);

        const [after] = await repo.getChannelsByStreamer('notify-test');
        expect(after.notifications_enabled).toBe(1);
        expect(after.is_visible).toBe(0); // unchanged
    });

    it('reorders channels by order_index', async () => {
        await repo.saveChannel({
            streamer_id: 'reorder-test',
            channel_id: 'UCr1',
            channel_name: 'First',
            url: 'https://example.com/1'
        });
        await repo.saveChannel({
            streamer_id: 'reorder-test',
            channel_id: 'UCr2',
            channel_name: 'Second',
            url: 'https://example.com/2'
        });

        // Distinguish which is which by reading them back.
        const before = await repo.getChannelsByStreamer('reorder-test');
        const id1 = before.find(c => c.channel_name === 'First')!.id;
        const id2 = before.find(c => c.channel_name === 'Second')!.id;

        await repo.updateChannelOrder(id1, 1);
        await repo.updateChannelOrder(id2, 0);

        const after = await repo.getChannelsByStreamer('reorder-test');
        expect(after[0].channel_name).toBe('Second');
        expect(after[1].channel_name).toBe('First');
    });

    it('reorders links by order_index', async () => {
        await repo.saveLink({ streamer_id: 'link-test', label: 'Twitter', url: 'https://t.co' });
        await repo.saveLink({ streamer_id: 'link-test', label: 'Merch', url: 'https://shop.com' });

        const before = await repo.getLinksByStreamer('link-test');
        const twitter = before.find(l => l.label === 'Twitter')!.id;
        const merch = before.find(l => l.label === 'Merch')!.id;

        await repo.updateLinkOrder(twitter, 1);
        await repo.updateLinkOrder(merch, 0);

        const after = await repo.getLinksByStreamer('link-test');
        expect(after[0].label).toBe('Merch');
        expect(after[1].label).toBe('Twitter');
    });

    it('applies the notification_type default of live for new channels', async () => {
        await repo.saveChannel({
            streamer_id: 'dflt-test',
            channel_id: 'UCdflt',
            channel_name: 'Dflt',
            url: 'https://example.com/d'
        });
        const [saved] = await repo.getChannelsByStreamer('dflt-test');
        expect(saved.notification_type).toBe('live');
    });

    it('updates the channel notification_type without clobbering other fields', async () => {
        await repo.saveChannel({
            streamer_id: 'dflt-test',
            channel_id: 'UCdflt2',
            channel_name: 'Dflt2',
            url: 'https://example.com/d2',
            notification_type: 'live'
        });
        const [saved] = await repo.getChannelsByStreamer('dflt-test');
        await repo.updateChannelNotificationType(saved.id, 'all');
        const [after] = await repo.getChannelsByStreamer('dflt-test');
        expect(after.notification_type).toBe('all');
        expect(after.channel_id).toBe('UCdflt2');
    });

    // ----- daily digest --------------------------------------------------------

    it('keeps exactly one newest candidate per channel (upsert replaces)', async () => {
        await repo.upsertPendingVideo({ streamer_id: 'shodesu', channel_id: 'UCc', channel_name: 'Chan', video_id: 'v1', title: 'First', url: 'u1' });
        await repo.upsertPendingVideo({ streamer_id: 'shodesu', channel_id: 'UCc', channel_name: 'Chan', video_id: 'v2', title: 'Second', url: 'u2' });
        await repo.upsertPendingVideo({ streamer_id: 'person-a', channel_id: 'UCa', video_id: 'v3', title: 'Third', url: 'u3' });

        const pending = await repo.getPendingItems();
        expect(pending).toHaveLength(2);
        const chan = pending.find((p) => p.channel_id === 'UCc');
        expect(chan?.video_id).toBe('v2');

        const counts = await repo.getPendingCountsByStreamer();
        expect(counts['shodesu']).toBe(1);
        expect(counts['person-a']).toBe(1);
    });

    it('clears the candidate for just one channel', async () => {
        await repo.upsertPendingVideo({ streamer_id: 'shodesu', channel_id: 'UCc', video_id: 'v1', title: 'One', url: 'u1' });
        await repo.upsertPendingVideo({ streamer_id: 'person-a', channel_id: 'UCa', video_id: 'v2', title: 'Two', url: 'u2' });

        await repo.clearPendingForChannel('UCc');

        const remaining = await repo.getPendingItems();
        expect(remaining).toHaveLength(1);
        expect(remaining[0].channel_id).toBe('UCa');
    });

    it('records the digest-shown pointer per channel', async () => {
        await repo.saveChannel({ streamer_id: 'shodesu', channel_id: 'UCptr', channel_name: 'Ptr', url: 'https://example.com/p' });
        const [saved] = await repo.getChannelsByStreamer('shodesu');
        expect(saved.last_digest_video_id).toBeNull();

        await repo.updateChannelLastDigestVideoByChannelId('UCptr', 'v9');

        const [after] = await repo.getChannelsByStreamer('shodesu');
        expect(after.last_digest_video_id).toBe('v9');
    });

    it('updates channel identity without clobbering toggles', async () => {
        await repo.saveChannel({
            streamer_id: 'dflt-test', channel_id: 'UCold', channel_name: 'Old', url: 'https://example.com/old',
            is_visible: 0, notifications_enabled: 1, notification_type: 'all',
        });
        const [saved] = await repo.getChannelsByStreamer('dflt-test');

        await repo.updateChannelIdentity(saved.id, { channel_id: 'UCnew', channel_name: 'New', url: 'https://example.com/new' });

        const [after] = await repo.getChannelsByStreamer('dflt-test');
        expect(after.channel_id).toBe('UCnew');
        expect(after.channel_name).toBe('New');
        expect(after.url).toBe('https://example.com/new');
        expect(after.is_visible).toBe(0);            // untouched
        expect(after.notifications_enabled).toBe(1); // untouched
        expect(after.notification_type).toBe('all'); // untouched
    });

    it('persists digest settings (cron + enabled) and the last-run stamp', async () => {
        await repo.saveDigestSettings({ cron_schedule: '0 8 * * *', is_enabled: true });
        const settings = await repo.getDigestSettings();
        expect(settings?.cron_schedule).toBe('0 8 * * *');
        expect(settings?.is_enabled).toBe(1);

        await repo.setDigestLastRun('2026-12-04T09:00:00.000Z');
        expect((await repo.getDigestSettings())?.last_run_at).toBe('2026-12-04T09:00:00.000Z');
    });

    it('records sent digests and replays the most recent one', async () => {
        expect(await repo.getLastDigest()).toBeNull();

        const first = [
            { channel_id: 'UCa', channel_name: 'Alpha', video_id: 'v1', title: 'Vid 1', url: 'https://youtu.be/v1' },
        ];
        const second = [
            { channel_id: 'UCa', channel_name: 'Alpha', video_id: 'v1', title: 'Vid 1', url: 'https://youtu.be/v1' },
            { channel_id: 'UCb', channel_name: 'Beta', video_id: 'v2', title: 'Vid 2', url: 'https://youtu.be/v2' },
        ];

        await repo.recordDigest(first);
        await repo.recordDigest(second);

        const last = await repo.getLastDigest();
        expect(last).not.toBeNull();
        expect(last!.total_items).toBe(2);
        expect(last!.items).toHaveLength(2);
        expect(last!.items[1]).toEqual(expect.objectContaining({ channel_id: 'UCb', video_id: 'v2' }));
        expect(typeof last!.sent_at).toBe('string');
    });
});

describe('removing a tracked entity (cascade)', () => {
    let stateRepo: StreamerStateRepository;
    let ytRepo: YouTubeStateRepository;

    beforeEach(async () => {
        stateRepo = new StreamerStateRepository();
        await stateRepo.init();
        ytRepo = new YouTubeStateRepository();
        await ytRepo.init();
        process.env.DATABASE_PATH = tmpPath;
    });

    it('deletes the entity plus its channels, links, pending items and status row; leaves other streamers intact', async () => {
        await stateRepo.addTrackedEntity('cascade-test', 'member');
        await stateRepo.setLive('cascade-test', new Date().toISOString(), 'https://example.com/thumb.jpg', 'https://example.com/avatar.jpg');

        await ytRepo.saveChannel({ streamer_id: 'cascade-test', channel_id: 'UCcc1', channel_name: 'Cascade Chan', url: 'https://example.com/cc1' });
        await ytRepo.saveLink({ streamer_id: 'cascade-test', label: 'Twitter', url: 'https://t.co' });
        await ytRepo.upsertPendingVideo({ streamer_id: 'cascade-test', channel_id: 'UCcc1', video_id: 'v1', title: 'Cascade vid', url: 'https://youtu.be/v1' });

        // A control streamer must survive untouched.
        await ytRepo.saveChannel({ streamer_id: 'person-a', channel_id: 'UCkeep', channel_name: 'Keep Chan', url: 'https://example.com/keep' });

        // Case-insensitive lookup (usernames are stored lowercased).
        const summary = await stateRepo.getCascadeSummary('CASCADE-TEST');
        expect(summary.entity.username).toBe('cascade-test');
        expect(summary.channels).toHaveLength(1);
        expect(summary.links).toHaveLength(1);
        expect(summary.pending).toHaveLength(1);
        expect(summary.hasStatusRow).toBe(true);
        expect(summary.total).toBe(4);

        const removed = await stateRepo.removeTrackedEntity('CASCADE-TEST');
        expect(removed).toEqual({ entity: 1, youtubeChannels: 1, links: 1, pending: 1, statusRow: 1 });

        expect((await stateRepo.getStreamers()).map((s: any) => s.username)).not.toContain('cascade-test');
        expect(await ytRepo.getChannelsByStreamer('cascade-test')).toHaveLength(0);
        expect(await ytRepo.getLinksByStreamer('cascade-test')).toHaveLength(0);
        expect((await ytRepo.getPendingItems()).filter((p: any) => p.streamer_id === 'cascade-test')).toHaveLength(0);
        expect((await stateRepo.getLiveStatuses()).map((s: any) => s.username)).not.toContain('cascade-test');

        // The control streamer's data is completely untouched.
        expect(await ytRepo.getChannelsByStreamer('person-a')).toHaveLength(1);
        expect((await stateRepo.getStreamers()).map((s: any) => s.username)).toContain('person-a');
    });

    it('removes a bare entity (no linked data) without touching anything else', async () => {
        await stateRepo.addTrackedEntity('bare-test', 'friend');
        const removed = await stateRepo.removeTrackedEntity('bare-test');
        expect(removed).toEqual({ entity: 1, youtubeChannels: 0, links: 0, pending: 0, statusRow: 0 });
        expect((await stateRepo.getStreamers()).map((s: any) => s.username)).not.toContain('bare-test');
    });

    it('keeps notification history when the entity is removed', async () => {
        await stateRepo.addTrackedEntity('hist-test', 'member');
        await stateRepo.recordNotification('hist-test', 'discord', 'target-123');
        await stateRepo.removeTrackedEntity('hist-test');
        // The notification_log row survives (shouldNotify sees the recent send → no new notification allowed).
        expect(await stateRepo.shouldNotify('hist-test', 'discord', 'target-123', 60)).toBe(false);
    });

    it('reports an unknown streamer without deleting anything', async () => {
        const summary = await stateRepo.getCascadeSummary('nobody-here');
        expect(summary.entity).toBeNull();
        expect(summary.total).toBe(0);
    });
});
