import fs from 'fs';
import os from 'os';
import path from 'path';
import axios from 'axios';
import { YouTubeClient } from '../src/clients/youtube.client';
import { YouTubeStateRepository } from '../src/youtubeStateRepository';
import { YouTubeNotificationService } from '../src/services/youtube.notification.service';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe('YouTubeClient.getVideoDetails', () => {
    let client: YouTubeClient;

    beforeEach(() => {
        jest.resetAllMocks();
        process.env.YOUTUBE_API_KEY = 'test-key';
        client = new YouTubeClient();
    });

    it('maps statistics + maxres thumbnail + duration for a batch of ids', async () => {
        mockedAxios.get.mockResolvedValueOnce({
            data: {
                items: [{
                    id: 'v1',
                    snippet: { title: 'Vid One', publishedAt: '2026-12-01T00:00:00Z', thumbnails: { maxres: { url: 'https://img.example/v1-maxres.jpg' } } },
                    contentDetails: { duration: 'PT4M5S' },
                    statistics: { viewCount: '1200', likeCount: '34', commentCount: '5' },
                }],
            },
        });

        const details = await client.getVideoDetails(['v1']);
        expect(details.size).toBe(1);
        const d = details.get('v1');
        expect(d.thumbnail).toBe('https://img.example/v1-maxres.jpg');
        expect(d.durationSeconds).toBe(245);
        expect(d.viewCount).toBe(1200);
        expect(d.likeCount).toBe(34);
        expect(d.commentCount).toBe(5);
        expect(d.isShort).toBe(false);
    });

    it('falls back from maxres to high/medium thumbnails and never throws', async () => {
        mockedAxios.get.mockResolvedValueOnce({
            data: { items: [{ id: 'v2', snippet: { thumbnails: { medium: { url: 'https://img.example/v2-med.jpg' } } }, contentDetails: { duration: 'PT30S' }, statistics: {} }] },
        });
        mockedAxios.get.mockRejectedValueOnce(new Error('boom'));

        const a = await client.getVideoDetails(['v2']);
        expect(a.get('v2').thumbnail).toBe('https://img.example/v2-med.jpg');
        expect(a.get('v2').isShort).toBe(true);

        const b = await client.getVideoDetails(['v3']);
        expect(b.size).toBe(0);
    });
});

describe('YouTubeNotificationService.mergeVideoDetails', () => {
    it('merges enrichment into items and preserves unknown items', () => {
        const items = [
            { video_id: 'v1', title: 'A', url: 'https://youtu.be/v1', channel_name: 'Alpha', thumbnail: 'orig.jpg' },
            { video_id: 'v9', title: 'B', url: 'https://youtu.be/v9', channel_name: 'Beta' },
        ];
        const details = new Map<string, any>([['v1', { thumbnail: 'new.jpg', durationSeconds: 300, isShort: false, publishedAt: 'T1', viewCount: 10, likeCount: 2, commentCount: 1 }]]);
        const merged = YouTubeNotificationService.mergeVideoDetails(items, details);
        expect(merged[0]).toMatchObject({
            video_id: 'v1',
            thumbnail: 'new.jpg',
            duration_seconds: 300,
            view_count: 10,
            like_count: 2,
            comment_count: 1,
        });
        expect(merged[1]).toEqual(items[1]); // untouched
    });
});

describe('YouTubeStateRepository.getDigests (history feed)', () => {
    let tmpPath: string;
    let repo: YouTubeStateRepository;

    beforeAll(async () => {
        tmpPath = path.join(os.tmpdir(), `digest-feed-test-${Date.now()}.db`);
        process.env.DATABASE_PATH = tmpPath;
        repo = new YouTubeStateRepository();
        await repo.init();
        for (let i = 1; i <= 12; i++) {
            await repo.recordDigest([{ video_id: `v${i}`, title: `Video ${i}`, url: `https://youtu.be/v${i}`, channel_name: 'C' }]);
        }
    });

    afterAll(() => {
        delete process.env.DATABASE_PATH;
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    });

    it('lists digests newest-first and pages with beforeId', async () => {
        const page1 = await repo.getDigests({ limit: 5 });
        expect(page1).toHaveLength(5);
        expect(page1[0].items[0].video_id).toBe('v12'); // newest first

        const page2 = await repo.getDigests({ limit: 5, beforeId: page1[page1.length - 1].id });
        expect(page2[0].id).toBeLessThan(page1[4].id);
        expect(page2).toHaveLength(5);
    });

    it('getLastDigest still returns only the newest', async () => {
        const last = await repo.getLastDigest();
        expect(last).not.toBeNull();
        expect(last!.items[0].video_id).toBe('v12');
    });

    it('updateDigestItems rewrites a stored digest (backfill)', async () => {
        const last = await repo.getLastDigest();
        const enriched = (last!.items || []).map((i: any) =>
            i.video_id === 'v12' ? { ...i, view_count: 12345, like_count: 100, comment_count: 7, duration_seconds: 245 } : i);
        await repo.updateDigestItems(last!.id, enriched);
        const after = await repo.getLastDigest();
        expect(after!.total_items).toBe(1);
        expect(after!.items[0].view_count).toBe(12345);
        expect(after!.items[0].duration_seconds).toBe(245);
    });
});
