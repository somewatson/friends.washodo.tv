import axios from 'axios';
import { YouTubeChannel } from '../youtubeStateRepository';

export class YouTubeClient {
    private apiKey: string;
    private baseUrl = 'https://www.googleapis.com/youtube/v3';

    constructor() {
        const key = process.env.YOUTUBE_API_KEY;
        if (!key) {
            console.warn('[YouTubeClient] YOUTUBE_API_KEY is not defined in environment variables. YouTube notifications will be disabled.');
            this.apiKey = '';
            return;
        }
        this.apiKey = key;
    }

    async fetchChannelDetails(channelId: string) {
        const response = await axios.get(`${this.baseUrl}/channels`, {
            params: {
                part: 'snippet,contentDetails',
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
            uploadsPlaylistId: item.contentDetails.relatedPlaylists.uploads
        };
    }

    async getLatestVideo(uploadsPlaylistId: string) {
        const response = await axios.get(`${this.baseUrl}/playlistItems`, {
            params: {
                part: 'snippet',
                playlistId: uploadsPlaylistId,
                maxResults: 1,
                key: this.apiKey
            }
        });

        if (!response.data.items || response.data.items.length === 0) {
            return null;
        }

        const item = response.data.items[0];
        return {
            videoId: item.snippet.resourceId.videoId,
            title: item.snippet.title,
            publishedAt: item.snippet.publishedAt,
            url: `https://www.youtube.com/watch?v=${item.snippet.resourceId.videoId}`,
            thumbnail: item.snippet.thumbnails.high?.url || item.snippet.thumbnails.default?.url
        };
    }

    async batchFetchChannelDetails(channelIds: string[]) {
        // API allows up to 50 IDs per request
        const results = [];
        for (let i = 0; i < channelIds.length; i += 50) {
            const chunk = channelIds.slice(i, i + 50);
            const response = await axios.get(`${this.baseUrl}/channels`, {
                params: {
                    part: 'snippet,contentDetails',
                    id: chunk.join(','),
                    key: this.apiKey
                }
            });
            results.push(...response.data.items);
        }
        return results;
    }
}
