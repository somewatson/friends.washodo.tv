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
});
