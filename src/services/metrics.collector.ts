import axios from 'axios';
import { TwitchClient } from '../clients/twitch.client';
import { YouTubeClient } from '../clients/youtube.client';
import { StreamerStateRepository } from '../streamerStateRepository';
import { YouTubeStateRepository } from '../youtubeStateRepository';
import { Logger } from './logger.service';

/**
 * Collects "reach" metrics from external platforms (Twitch follower counts,
 * Discord guild member counts, YouTube subscriber counts) and persists them in
 * SQLite via `reach_metrics`. Aggregate numbers are computed from the cached
 * values so we never hammer external APIs on every page load.
 *
 * This module is deliberately resilient: failures in one source (e.g., Discord
 * rate limits) must not block or cancel collection for the other sources.
 */

const TWITCH_FOLLOWERS_URL = 'https://api.twitch.tv/helix/channels/followers';
// Twitch enforces 1 req/sec per broadcaster on this endpoint.
const TWITCH_PACE_MS = 1100;
const HTTP_TIMEOUT_MS = 10000;

export class MetricsCollector {
    constructor(
        private stateRepo: StreamerStateRepository,
        private twitch: TwitchClient,
        private discordNotifier: any,
        private ytRepo: YouTubeStateRepository,
        private ytClient: YouTubeClient,
        private feedRepo?: any
    ) {}

    private sleep(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    /**
     * On-demand, YouTube-only subscriber refresh (used by the admin "refresh
     * subscribers" action). Much faster than a full collectAll because it does
     * not pace against Twitch's per-broadcaster rate limit.
     */
    async refreshYouTubeSubscribers(): Promise<void> {
        await this.collectYouTubeSubscribers();
        const summary = await this.stateRepo.getReachSummary();
        Logger.info('MetricsCollector', `On-demand YouTube subscriber refresh complete. Total: ${summary.youtubeSubscribers} subs.`);
    }

    /**
     * Run a full collection pass across all sources. Each source is isolated;
     * one failing source never prevents the others from being refreshed.
     * Returns a summary of what was refreshed.
     */
    async collectAll(): Promise<any> {        Logger.info('MetricsCollector', 'Starting reach metrics collection cycle...');
        const started = Date.now();

        const results = await Promise.allSettled([
            this.collectTwitchFollowers(),
            this.collectDiscordMembers(),
            this.collectYouTubeSubscribers(),
        ]);

        const status: any = { twitch: 'ok', discord: 'ok', youtube: 'ok' };
        results.forEach((r, i) => {
            const key = ['twitch', 'discord', 'youtube'][i];
            if (r.status === 'rejected') {
                status[key || 'unknown'] = `failed: ${(r.reason as Error)?.message || 'unknown error'}`;
            }
        });

        try {
            const summary = await this.stateRepo.getReachSummary();
            if (summary.twitchFollowers > 0 || summary.discordMembers > 0 || summary.youtubeSubscribers > 0) {
                await this.stateRepo.saveReachSnapshot(summary);
            }
            Logger.info('MetricsCollector', `Collection complete in ${Date.now() - started}ms. ` +
                `Twitch: ${summary.twitchFollowers} followers, Discord: ${summary.discordMembers} members, ` +
                `YouTube: ${summary.youtubeSubscribers} subs. | Context: ${JSON.stringify(status)}`);
        } catch (err: any) {
            Logger.error('MetricsCollector', 'Failed to record reach snapshot:', err);
        }

        return status;
    }

    private async collectTwitchFollowers(): Promise<void> {
        let entities: any[];
        try {
            entities = await this.stateRepo.getStreamers();
        } catch (err: any) {
            Logger.error('MetricsCollector', 'Failed to load tracked entities for Twitch metrics.');
            throw err;
        }

        const usernames = (entities || [])
            .map((e: any) => (e && typeof e === 'object' && e.username) ? String(e.username) : String(e))
            .filter((u: string) => u && u.trim() !== '')
            .map((u: string) => u.toLowerCase());

        if (usernames.length === 0) {
            Logger.info('MetricsCollector', 'No tracked streamers; skipping Twitch follower collection.');
            return;
        }

        const users = await this.twitch.getUsers(usernames);
        const clientId = process.env.TWITCH_CLIENT_ID || '';
        if (!clientId) {
            Logger.warn('MetricsCollector', 'TWITCH_CLIENT_ID not set; skipping Twitch follower collection.');
            return;
        }

        let recorded = 0;
        for (const user of users) {
            const login = (user.login || '').toLowerCase();
            if (!login) continue;

            try {
                const token = await this.twitch.getAccessToken();
                const response = await axios.get(TWITCH_FOLLOWERS_URL, {
                    params: { broadcaster_id: user.id },
                    headers: {
                        'Client-ID': clientId,
                        'Authorization': `Bearer ${token}`,
                    },
                    timeout: HTTP_TIMEOUT_MS,
                });
                const total = Number(response.data?.total) || 0;
                await this.stateRepo.saveReachMetric(`twitch:${login}`, 'twitch', 'followers', total);

                // Milestone feed event (crossed 1,000 followers etc.). Non-critical.
                await Promise.resolve(this.feedRepo?.recordMilestone?.(login, 'twitch', total)).catch((err: any) =>
                    Logger.warn('MetricsCollector', `Twitch milestone check failed for ${login}. | Context: ${err?.message}`)
                );

                recorded++;
                // Pace ourselves against Twitch's per-broadcaster rate limit.
                await this.sleep(TWITCH_PACE_MS);
            } catch (err: any) {
                Logger.warn('MetricsCollector', `Failed to fetch follower count for ${login}; skipping. | Context: ${err.message}`);
            }
        }

        Logger.info('MetricsCollector', `Twitch follower collection finished: ${recorded}/${users.length} streamers recorded.`);
    }

    private async collectDiscordMembers(): Promise<void> {
        let integrations: any[];
        try {
            integrations = await this.stateRepo.getDiscordIntegrations();
        } catch (err: any) {
            Logger.error('MetricsCollector', 'Failed to load Discord integrations for metrics.');
            throw err;
        }

        if (!integrations || integrations.length === 0) {
            Logger.info('MetricsCollector', 'No Discord integrations; skipping guild member collection.');
            return;
        }

        if (await this.discordNotifier?.isRateLimited()) {
            Logger.info('MetricsCollector', 'Discord rate limit is active; skipping guild member collection.');
            return;
        }

        let recorded = 0;
        for (const integration of integrations) {
            const guildId = String(integration.guild_id || '').trim();
            if (!guildId) continue;

            if (!integration.is_active) {
                Logger.info('MetricsCollector', `Skipping inactive Discord integration for guild ${guildId}.`);
                continue;
            }

            try {
                const token = integration.bot_token || process.env.DISCORD_BOT_TOKEN;
                const details = await this.discordNotifier.getGuildDetails(guildId, token);
                const memberCount = Number(details?.memberCount) || 0;
                await this.stateRepo.saveReachMetric(`discord:${guildId}`, 'discord', 'members', memberCount);
                recorded++;
            } catch (err: any) {
                Logger.warn('MetricsCollector', `Failed to fetch member count for guild ${guildId}; skipping. | Context: ${err.message}`);
            }
        }

        Logger.info('MetricsCollector', `Discord member collection finished: ${recorded}/${integrations.length} guilds recorded.`);
    }

    private async collectYouTubeSubscribers(): Promise<void> {
        let channels: any[];
        try {
            // Collect for ALL channels (not just notification-enabled ones) so the
            // admin page / analytics have a count for every channel, including
            // newly added ones that haven't had a metrics cycle yet.
            channels = await this.ytRepo.getAllChannels();
        } catch (err: any) {
            Logger.error('MetricsCollector', 'Failed to load YouTube channels for metrics.');
            throw err;
        }

        if (!channels || channels.length === 0) {
            Logger.info('MetricsCollector', 'No YouTube channels configured; skipping subscriber collection.');
            return;
        }

        const channelIds = (channels || [])
            .map((c: any) => (c && typeof c === 'object' && c.channel_id) ? String(c.channel_id) : String(c))
            .filter((id: string) => id && id.trim() !== '');

        if (channelIds.length === 0) {
            Logger.info('MetricsCollector', 'No valid YouTube channel IDs found; skipping subscriber collection.');
            return;
        }

        const metrics = await this.ytClient.fetchChannelMetrics(channelIds);
        let recorded = 0;
        for (const channel of channels) {
            const id = String(channel.channel_id || '');
            const m = metrics.get(id);
            const count = m?.subscriberCount ?? 0;
            await this.stateRepo.saveReachMetric(`youtube:${id}`, 'youtube', 'subscribers', count);
            await this.stateRepo.saveReachMetric(`youtube:${id}:views`, 'youtube', 'views', m?.viewCount ?? 0);
            await this.stateRepo.saveReachMetric(`youtube:${id}:videos`, 'youtube', 'videos', m?.videoCount ?? 0);

            // Milestone feed event (crossed 1,000 subscribers etc.). Non-critical.
            await Promise.resolve(this.feedRepo?.recordMilestone?.(channel.streamer_id, 'youtube', count)).catch((err: any) =>
                Logger.warn('MetricsCollector', `YouTube milestone check failed for ${channel.streamer_id}. | Context: ${err?.message}`)
            );

            recorded++;
        }

        Logger.info('MetricsCollector', `YouTube metric collection finished: ${recorded}/${channels.length} channels recorded (subs/views/videos).`);
    }
}
