import axios from 'axios';
import { YouTubeChannel } from '../youtubeStateRepository';
import { Logger } from '../services/logger.service';

export class YouTubeClient {
    private apiKey: string;
    private baseUrl = 'https://www.googleapis.com/youtube/v3';

    constructor() {
        const key = process.env.YOUTUBE_API_KEY;
        if (!key) {
            Logger.warn('YouTubeClient', 'YOUTUBE_API_KEY is not defined in environment variables. YouTube notifications will be disabled.');
            this.apiKey = '';
            return;
        }
        this.apiKey = key;
    }

    async fetchChannelDetails(channelId: string) {
        const response = await axios.get(`${this.baseUrl}/channels`, {
            params: {
                part: 'snippet,contentDetails,statistics',
                id: channelId,
                key: this.apiKey
            }
        });

        if (!response.data.items || response.data.items.length === 0) {
            throw new Error(`Channel not found: ${channelId}`);
        }

        const item = response.data.items[0];
        return {
            title: item.snippet.title,
            thumbnail: item.snippet.thumbnails.high?.url || item.snippet.thumbnails.default?.url,
            description: item.snippet.description || '',
            uploadsPlaylistId: item.contentDetails.relatedPlaylists.uploads,
            subscriberCount: Number(item.statistics?.subscriberCount) || 0,
            videoCount: Number(item.statistics?.videoCount) || 0
        };
    }

    async getLatestVideo(uploadsPlaylistId: string) {
        const response = await axios.get(`${this.baseUrl}/playlistItems`, {
            params: {
                part: 'snippet,contentDetails',
                playlistId: uploadsPlaylistId,
                maxResults: 1,
                key: this.apiKey
            }
        });

        if (!response.data.items || response.data.items.length === 0) {
            return null;
        }

        const item = response.data.items[0];
        const videoId = item.snippet.resourceId.videoId;

        // Use videos.list to determine if the video is actually a live stream
        const videoDetails = await axios.get(`${this.baseUrl}/videos`, {
            params: {
                part: 'snippet,liveStreamingDetails',
                id: videoId,
                key: this.apiKey
            }
        });

        const details = videoDetails.data.items?.[0];
        const isLive = !!details?.liveStreamingDetails;

        return {
            videoId: videoId,
            title: item.snippet.title,
            publishedAt: item.snippet.publishedAt,
            url: `https://www.youtube.com/watch?v=${videoId}`,
            thumbnail: item.snippet.thumbnails.high?.url || item.snippet.thumbnails.default?.url,
            isLive: isLive
        };
    }

    /** ISO-8601 duration (PT#H#M#S) in total seconds, or null if unparseable. */
    private static durationSeconds(iso?: string): number | null {
        if (!iso) return null;
        const m = iso.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
        if (!m) return null;
        return (parseInt(m[1] || '0', 10) * 3600) + (parseInt(m[2] || '0', 10) * 60) + parseInt(m[3] || '0', 10);
    }

    /**
     * The latest upload plus the most recent shorts (duration <= 60s) for a
     * channel, from the uploads playlist. Two calls: playlistItems (recent 50)
     * + one batched videos.list for durations/live detection.
     */
    async getLatestVideoAndShorts(uploadsPlaylistId: string): Promise<{ latest: any, shorts: any[] }> {
        const playlist = await axios.get(`${this.baseUrl}/playlistItems`, {
            params: { part: 'snippet,contentDetails', playlistId: uploadsPlaylistId, maxResults: 50, key: this.apiKey }
        });
        const items: any[] = playlist.data.items || [];
        if (!items.length) return { latest: null, shorts: [] };

        const ids = items.map((it: any) => it.snippet.resourceId.videoId).filter(Boolean).slice(0, 50);
        const videos = await axios.get(`${this.baseUrl}/videos`, {
            params: { part: 'snippet,contentDetails,liveStreamingDetails,statistics', id: ids.join(','), key: this.apiKey }
        }).catch(() => null);
        const byId = new Map<string, any>();
        for (const v of ((videos?.data?.items || []) as any[])) byId.set(v.id, v);

        const make = (it: any) => {
            const v = byId.get(it.snippet.resourceId.videoId);
            // The Data API returns 16:9 thumbnails even for vertical shorts, so
            // there is no reliable ratio signal. Use YouTube's short-form window
            // (<= 3 min) as the classifier, no time ratio needed.
            const th = v?.snippet?.thumbnails?.medium || v?.snippet?.thumbnails?.default || v?.snippet?.thumbnails?.high;
            const portrait = th && th.width && th.height ? th.height > th.width * 1.2 : null;
            const secs = v ? YouTubeClient.durationSeconds(v.contentDetails?.duration) : null;
            return {
                videoId: it.snippet.resourceId.videoId,
                title: it.snippet.title,
                publishedAt: it.snippet.publishedAt,
                url: `https://www.youtube.com/watch?v=${it.snippet.resourceId.videoId}`,
                thumbnail: it.snippet.thumbnails.high?.url || it.snippet.thumbnails.default?.url,
                isLive: !!v?.liveStreamingDetails,
                isShort: (secs !== null && secs <= 180) || (secs === null && portrait === true),
                viewCount: Number(v?.statistics?.viewCount) || 0,
            };
        };

        const all = items.map(make).filter((r: any) => r.videoId);
        return { latest: all[0] ?? null, shorts: all.filter((r: any) => r.isShort).slice(0, 3) };
    }

    async batchFetchChannelDetails(channelIds: string[]) {
        // API allows up to 50 IDs per request
        const results = [];
        for (let i = 0; i < channelIds.length; i += 50) {
            const chunk = channelIds.slice(i, i + 50);
            const response = await axios.get(`${this.baseUrl}/channels`, {
                params: {
                    part: 'snippet,contentDetails,statistics',
                    id: chunk.join(','),
                    key: this.apiKey
                }
            });
            results.push(...response.data.items);
        }
        return results;
    }

    async fetchSubscriberCounts(channelIds: string[]): Promise<Map<string, number>> {
        const map = new Map<string, number>();
        if (!channelIds || channelIds.length === 0) return map;
        try {
            const items = await this.batchFetchChannelDetails(channelIds);
            for (const item of items) {
                const count = Number(item.statistics?.subscriberCount) || 0;
                map.set(item.id, count);
            }
        } catch (error: any) {
            Logger.error('YouTubeClient', 'Error fetching subscriber counts:', error.response?.data || error.message);
        }
        return map;
    }
}
