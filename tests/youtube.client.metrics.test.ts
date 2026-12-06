import { YouTubeClient } from '../src/clients/youtube.client';
import axios from 'axios';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe('YouTubeClient.fetchChannelMetrics', () => {
    let client: YouTubeClient;
    const items = [
        {
            id: 'UCa',
            statistics: { subscriberCount: '1000', viewCount: '250000', videoCount: '40' },
        },
        {
            id: 'UCb',
            statistics: { subscriberCount: '50', viewCount: '1200', videoCount: '3' },
        },
    ];

    beforeAll(() => {
        process.env.YOUTUBE_API_KEY = 'test_key';
        client = new YouTubeClient();
    });

    afterAll(() => {
        delete process.env.YOUTUBE_API_KEY;
    });

    beforeEach(() => {
        jest.resetAllMocks();
    });

    it('extracts subscribers, views and video counts per channel in one batch call', async () => {
        mockedAxios.get.mockResolvedValueOnce({ data: { items } });

        const metrics = await client.fetchChannelMetrics(['UCa', 'UCb']);

        expect(metrics.size).toBe(2);
        expect(metrics.get('UCa')).toEqual({ subscriberCount: 1000, viewCount: 250000, videoCount: 40 });
        expect(metrics.get('UCb')).toEqual({ subscriberCount: 50, viewCount: 1200, videoCount: 3 });
        // The channels endpoint was hit exactly once for the whole batch.
        expect(mockedAxios.get).toHaveBeenCalledTimes(1);
    });

    it('keeps fetchSubscriberCounts as a subscribers-only view', async () => {
        mockedAxios.get
            .mockResolvedValueOnce({ data: { items } })
            .mockResolvedValueOnce({ data: { items } });

        const subs = await client.fetchSubscriberCounts(['UCa']);

        expect(subs.get('UCa')).toBe(1000);
        expect(subs.get('UCb')).toBe(50);
    });
});
