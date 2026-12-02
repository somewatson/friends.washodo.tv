import { Router } from 'express';
import { Logger } from '../services/logger.service';

/**
 * Analytics / Network-Impact API routes.
 *
 * Kept in a separate module so `server.ts` (already over the 1,000-line cap)
 * does not keep growing. Public summary endpoints are covered by the
 * `/api/analytics` public prefix; admin endpoints rely on the existing
 * `/api/admin` wardens-auth middleware mounted in the main server.
 */
export function createAnalyticsRouter(deps: {
    stateRepo: any;
    mainApp: any;
    twitch: any;
}): Router {
    const router = Router();
    const { stateRepo, mainApp } = deps;

    let refreshInFlight = false;

    /** Cached aggregate reach numbers. Fast: reads SQLite only. */
    router.get('/api/analytics/summary', async (req, res) => {
        try {
            const summary = await stateRepo.getReachSummary();
            res.json(summary);
        } catch (error: any) {
            Logger.error('Analytics API', 'Failed to fetch reach summary:', error);
            res.status(500).json({ error: 'Failed to fetch reach summary', details: error.message });
        }
    });

    /** Detailed impact report for the Warden admin: aggregates + breakouts. */
    router.get('/api/admin/analytics/impact', async (req, res) => {
        try {
            const [summary, metrics, streamers, integrations, snapshots, youtubeChannels] = await Promise.all([
                stateRepo.getReachSummary(),
                stateRepo.getReachMetrics(),
                stateRepo.getStreamers(),
                stateRepo.getDiscordIntegrations(),
                stateRepo.getReachSnapshots(30),
                (mainApp?.ytRepo?.getEnabledChannels?.() || Promise.resolve([])),
            ]);

            const metricBySource: Record<string, any> = {};
            for (const m of metrics || []) {
                metricBySource[String(m.source)] = m;
            }

            // Per-streamer follower counts (join reach_metrics with tracked entities)
            // Only shown streamers are included so this matches the public totals.
            const followers = (streamers || []).filter((s: any) => s.show_on_page).map((s: any) => {
                const username = (s && typeof s === 'object' && s.username) ? String(s.username) : String(s);
                const metric = metricBySource[`twitch:${username.toLowerCase()}`];
                return {
                    username,
                    category: s?.category || 'streamer',
                    followers: metric ? Number(metric.value) || 0 : 0,
                    lastUpdated: metric?.updated_at || null
                };
            }).sort((a: any, b: any) => b.followers - a.followers);

            // Per-guild member counts (best-effort name enrichment from the bot runner)
            const discord: any[] = [];
            const rateLimited = await mainApp?.discordNotifier?.isRateLimited?.().catch(() => false) || false;
            for (const integration of integrations || []) {
                const guildId = String(integration.guild_id || '');
                if (!guildId) continue;
                const metric = metricBySource[`discord:${guildId}`];
                let serverName = integration.server_name || null;
                if (!serverName && !rateLimited && mainApp?.discordNotifier) {
                    try {
                        const details = await mainApp.discordNotifier.getGuildDetails(
                            guildId, integration.bot_token || process.env.DISCORD_BOT_TOKEN
                        );
                        serverName = details.name || null;
                    } catch {
                        serverName = null;
                    }
                }
                discord.push({
                    guildId,
                    serverName: serverName || 'Unknown Server',
                    isActive: Boolean(integration.is_active),
                    members: metric ? Number(metric.value) || 0 : 0,
                    lastUpdated: metric?.updated_at || null
                });
            }
            discord.sort((a: any, b: any) => b.members - a.members);

            // Per-channel subscriber counts
            const youtube = (youtubeChannels || []).map((c: any) => {
                const channelId = (c && typeof c === 'object' && c.channel_id) ? String(c.channel_id) : String(c);
                const metric = metricBySource[`youtube:${channelId}`];
                return {
                    channelId,
                    channelName: c?.channel_name || channelId,
                    streamerId: c?.streamer_id || null,
                    subscribers: metric ? Number(metric.value) || 0 : 0,
                    lastUpdated: metric?.updated_at || null
                };
            }).sort((a: any, b: any) => b.subscribers - a.subscribers);

            res.json({
                summary,
                followers,
                discord,
                youtube,
                snapshots: (snapshots || []).slice(0, 30),
                refreshedAt: new Date().toISOString()
            });
        } catch (error: any) {
            Logger.error('Analytics API', 'Failed to fetch impact report:', error);
            res.status(500).json({ error: 'Failed to fetch impact report', details: error.message });
        }
    });

    /** Manually trigger a full metrics collection pass (admin only). */
    router.post('/api/admin/analytics/refresh', async (req, res) => {
        const collector = mainApp?.metricsCollector;
        if (!collector) {
            return res.status(501).json({ error: 'Metrics collector is not available on this instance.' });
        }
        if (refreshInFlight) {
            return res.status(409).json({ error: 'A metrics refresh is already in progress.' });
        }

        refreshInFlight = true;
        try {
            const status = await collector.collectAll();
            const summary = await stateRepo.getReachSummary();
            res.json({ success: true, status, summary });
        } catch (error: any) {
            Logger.error('Analytics API', 'Manual metrics refresh failed:', error);
            res.status(500).json({ error: 'Metrics refresh failed', details: error.message });
        } finally {
            refreshInFlight = false;
        }
    });

    return router;
}
