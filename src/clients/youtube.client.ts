import axios from 'axios';
import { YouTubeChannel } from '../youtubeStateRepository';
import { Logger } from '../services/logger.service';
import { looksLikePlaceholder } from '../utils/placeholders';

export class YouTubeClient {
    private apiKey: string;
    private baseUrl = 'https://www.googleapis.com/youtube/v3';

    constructor() {
        const key = process.env.YOUTUBE_API_KEY || '';
        if (looksLikePlaceholder(key)) {
            Logger.warn('YouTubeClient', key
                ? 'YOUTUBE_API_KEY is still the example placeholder — YouTube notifications are disabled and NO API calls are made.'
                : 'YOUTUBE_API_KEY is not defined in environment variables. YouTube notifications will be disabled.');
            this.apiKey = '';
            return;
        }
        this.apiKey = key;
    }

    /** True only when a REAL key exists (placeholder/empty values are "not configured"). */
    isConfigured(): boolean {
        return Boolean(this.apiKey);
    }

    /** Called by every method that would otherwise send the key to the API. */
    private requireConfigured(): void {
        if (!this.apiKey) {
            throw new Error('YOUTUBE_API_KEY is missing or a placeholder — refusing to call the YouTube Data API.');
        }
    }

    async fetchChannelDetails(channelId: string) {
        this.requireConfigured();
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
            viewCount: Number(item.statistics?.viewCount) || 0,
            videoCount: Number(item.statistics?.videoCount) || 0
        };
    }

    async getLatestVideo(uploadsPlaylistId: string) {
        this.requireConfigured();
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

    /**
     * Video stats + thumbnails + durations for up to 50 ids per `videos.list`
     * call (`part=snippet,contentDetails,statistics`). Used to enrich the
     * recorded daily digest so `/digest` shows a rich, self-contained history.
     * Returns a Map keyed by video id; never throws (returns an empty map).
     */
    async getVideoDetails(ids: string[]): Promise<Map<string, any>> {
        const out = new Map<string, any>();
        const unique = [...new Set((ids || []).map((id) => String(id || '').trim()).filter(Boolean))];
        if (unique.length === 0 || !this.apiKey) return out;
        try {
            for (let i = 0; i < unique.length; i += 50) {
                const chunk = unique.slice(i, i + 50);
                const res = await axios.get(`${this.baseUrl}/videos`, {
                    params: { part: 'snippet,contentDetails,statistics', id: chunk.join(','), key: this.apiKey },
                    timeout: 10000,
                });
                for (const v of (res.data?.items || []) as any[]) {
                    if (!v?.id) continue;
                    const th = v.snippet?.thumbnails?.maxres
                        || v.snippet?.thumbnails?.high
                        || v.snippet?.thumbnails?.medium
                        || v.snippet?.thumbnails?.default;
                    const secs = YouTubeClient.durationSeconds(v.contentDetails?.duration);
                    out.set(String(v.id), {
                        video_id: String(v.id),
                        title: v.snippet?.title || '',
                        thumbnail: th?.url || null,
                        durationSeconds: secs,
                        isShort: secs !== null && secs <= 180,
                        publishedAt: v.snippet?.publishedAt || null,
                        viewCount: Number(v.statistics?.viewCount) || 0,
                        likeCount: Number(v.statistics?.likeCount) || 0,
                        commentCount: Number(v.statistics?.commentCount) || 0,
                    });
                }
            }
        } catch (error: any) {
            Logger.warn('YouTubeClient', `getVideoDetails failed | Context: ${error?.message}`);
        }
        return out;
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
     *
     * `newest` is the true newest playlist item (may be a short or a live) — the
     * notification scanner uses it so lives alert immediately and everything
     * else is queued for the daily digest. `latest` stays the display-card
     * picker (newest non-short upload) used by the public profile page.
     */
    async getLatestVideoAndShorts(uploadsPlaylistId: string, shortsSourceUrl?: string): Promise<{ latest: any, shorts: any[], newest: any }> {
        if (!this.apiKey) {
            // Public display paths degrade to "no data" instead of throwing;
            // the scanner never gets here (checkAllChannels gates on isConfigured).
            return { latest: null, shorts: [], newest: null };
        }
        const playlist = await axios.get(`${this.baseUrl}/playlistItems`, {
            params: { part: 'snippet,contentDetails', playlistId: uploadsPlaylistId, maxResults: 50, key: this.apiKey }
        });
        const items: any[] = playlist.data.items || [];
        if (!items.length) return { latest: null, shorts: [], newest: null };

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
                available: !!v,
            };
        };

        // Only consider videos the API actually returned (unlisted/removed ones
        // never confirm here). 'Newest upload' = a real video: skip shorts AND
        // lives (an ended live isn't a profile video), else hide the card.
        const all = items.map(make).filter((r: any) => r.videoId && r.available);
        const latest = all.find((r: any) => !r.isShort && !r.isLive) ?? all.find((r: any) => !r.isShort) ?? null;
        const newest = all[0] || null;

        // Shorts: prefer the channel's /shorts tab (the real shorts source),
        // fall back to the uploads-playlist heuristic (<= 3 min) if the scrape
        // fails or the channel has no /shorts tab.
        let shorts: any[] = [];
        if (shortsSourceUrl) {
            const shortIds = await this.scrapeShortsTab(shortsSourceUrl).catch(() => [] as string[]);
            if (shortIds.length) shorts = (await this.fetchVideoSummaries(shortIds.slice(0, 5))).filter((s: any) => !s.isLive);
        }
        if (!shorts.length) shorts = all.filter((r: any) => r.isShort && !r.isLive).slice(0, 5);

        return { latest, shorts, newest };
    }

    /** Scrape a channel's /shorts tab for the real short video ids (no API key). */
    private async scrapeShortsTab(channelUrl: string): Promise<string[]> {
        const mHandle = channelUrl.match(/youtube\.com\/@([A-Za-z0-9._-]+)/);
        const mCid = channelUrl.match(/youtube\.com\/channel\/(UC[-_A-Za-z0-9]+)/);
        let tabUrl: string | null = null;
        if (mHandle) tabUrl = `https://www.youtube.com/@${mHandle[1]}/shorts`;
        else if (mCid) tabUrl = `https://www.youtube.com/channel/${mCid[1]}/shorts`;
        else if (/^UC[-_A-Za-z0-9]{20,}$/.test(channelUrl)) tabUrl = `https://www.youtube.com/channel/${channelUrl}/shorts`;
        if (!tabUrl) return [];

        const res = await fetch(tabUrl, {
            headers: { 'Accept-Language': 'en', 'User-Agent': 'Mozilla/5.0 (compatible; WashodoWard-Bot/1.0)' },
            signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) return [];
        const html = await res.text();
        const ids = new Set<string>();
        for (const m of html.matchAll(/\/shorts\/([A-Za-z0-9_-]{11})/g)) {
            if (m[1]) ids.add(m[1]);
        }
        return [...ids];
    }

    /** Batch metadata for known video ids (used for the /shorts tab results). */
    private async fetchVideoSummaries(videoIds: string[]): Promise<any[]> {
        if (!videoIds.length) return [];
        const videos = await axios.get(`${this.baseUrl}/videos`, {
            params: { part: 'snippet,contentDetails,statistics', id: videoIds.join(','), key: this.apiKey }
        });
        return (videos.data.items || []).map((v: any) => ({
            videoId: v.id,
            title: v.snippet.title,
            publishedAt: v.snippet.publishedAt,
            url: `https://www.youtube.com/watch?v=${v.id}`,
            thumbnail: v.snippet.thumbnails.high?.url || v.snippet.thumbnails.default?.url,
            isLive: !!v.liveStreamingDetails,
            isShort: !v.liveStreamingDetails,
            viewCount: Number(v.statistics?.viewCount) || 0,
        }));
    }

    async batchFetchChannelDetails(channelIds: string[]) {
        this.requireConfigured();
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

    /**
     * Per-channel subscriber / view / video counts for a batch of channel ids.
     * One API call per 50 ids (the `statistics` part of the channels endpoint
     * already carries all three numbers, so there is no extra cost).
     */
    async fetchChannelMetrics(channelIds: string[]): Promise<Map<string, { subscriberCount: number, viewCount: number, videoCount: number }>> {
        const map = new Map<string, { subscriberCount: number, viewCount: number, videoCount: number }>();
        if (!channelIds || channelIds.length === 0 || !this.apiKey) return map; // unconfigured → no API calls
        try {
            const items = await this.batchFetchChannelDetails(channelIds);
            for (const item of items) {
                map.set(item.id, {
                    subscriberCount: Number(item.statistics?.subscriberCount) || 0,
                    viewCount: Number(item.statistics?.viewCount) || 0,
                    videoCount: Number(item.statistics?.videoCount) || 0,
                });
            }
        } catch (error: any) {
            Logger.error('YouTubeClient', 'Error fetching channel metrics:', error.response?.data || error.message);
        }
        return map;
    }

    async fetchSubscriberCounts(channelIds: string[]): Promise<Map<string, number>> {
        const map = new Map<string, number>();
        const metrics = await this.fetchChannelMetrics(channelIds);
        for (const [id, m] of metrics) map.set(id, m.subscriberCount);
        return map;
    }
}
