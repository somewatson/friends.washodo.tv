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
