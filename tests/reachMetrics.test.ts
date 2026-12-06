import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { StreamerStateRepository } from '../src/streamerStateRepository';

let tmpPath: string;
let repo: StreamerStateRepository;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `reach-metrics-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    repo = new StreamerStateRepository();
    await repo.init();
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

beforeEach(async () => {
    const cleaner = new DatabaseSync(tmpPath);
    cleaner.exec('DELETE FROM reach_metrics');
    cleaner.exec('DELETE FROM reach_snapshots');
    cleaner.exec('DELETE FROM tracked_entities');
    cleaner.close();
});

describe('getReachSummary', () => {
    it('sums youtube views/videos separately from subscribers', async () => {
        await repo.addTrackedEntity('member1', 'member');
        await repo.saveReachMetric('youtube:UCa', 'youtube', 'subscribers', 1000);
        await repo.saveReachMetric('youtube:UCa:views', 'youtube', 'views', 250000);
        await repo.saveReachMetric('youtube:UCa:videos', 'youtube', 'videos', 40);

        const summary = await repo.getReachSummary();
        expect(summary.youtubeSubscribers).toBe(1000);
        expect(summary.youtubeViews).toBe(250000);
        expect(summary.youtubeVideos).toBe(40);
    });

    it('only counts twitch followers for streamers shown on the public page', async () => {
        await repo.addTrackedEntity('visible', 'member');
        await repo.addTrackedEntity('hidden', 'member');
        await repo.toggleStreamerVisibility('hidden', false);

        await repo.saveReachMetric('twitch:visible', 'twitch', 'followers', 500);
        await repo.saveReachMetric('twitch:hidden', 'twitch', 'followers', 9000);

        const summary = await repo.getReachSummary();
        expect(summary.twitchFollowers).toBe(500);
    });
});

describe('saveReachSnapshot', () => {
    it('persists youtube views and video counts into the daily snapshot', async () => {
        await repo.saveReachSnapshot({
            twitchFollowers: 10, discordMembers: 20, youtubeSubscribers: 30,
            youtubeViews: 400, youtubeVideos: 5,
            streamers: 1, servers: 1, youtubeChannels: 1,
        });

        const snapshots = await repo.getReachSnapshots(10);
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0].youtube_subscribers).toBe(30);
        expect(snapshots[0].youtube_views).toBe(400);
        expect(snapshots[0].youtube_videos).toBe(5);
    });
});
