import { Router } from 'express';
import { Logger } from '../services/logger.service';
import { analyticsReport } from '../services/warden-data';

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

    // Admin analytics endpoints are not part of the warden router, so they have
    // no inherited /api/admin cookie guard — add it here explicitly (returns
    // JSON 401 the admin panel can surface). /api/analytics/* stays public.
    router.use('/api/admin/analytics', (req: any, res: any, next: () => void) => {
        if (!req.cookies?.warden_auth) {
            Logger.warn('Warden Auth', `Rejected ${req.method} ${req.path} (missing warden_auth cookie).`);
            return res.status(401).json({ error: 'Unauthorized: Please login via /admin-login' });
        }
        next();
    });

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
            const report = await analyticsReport({ stateRepo, mainApp, twitch: null, ytRepo: mainApp?.ytRepo });

            // Best-effort: enrich Discord server names from the bot runner (the
            // shared report uses guild IDs; the runner provides human names).
            const rateLimited = await mainApp?.discordNotifier?.isRateLimited?.().catch(() => false) || false;
            const discord = [];
            for (const d of (report.discord || [])) {
                const entry = { ...d, serverName: 'Unknown Server' };
                if (!rateLimited && mainApp?.discordNotifier) {
                    try {
                        const integration = await stateRepo.getDiscordIntegration(d.guildId);
                        const details = await mainApp.discordNotifier.getGuildDetails(
                            d.guildId, integration?.bot_token || process.env.DISCORD_BOT_TOKEN
                        );
                        entry.serverName = details.name || 'Unknown Server';
                    } catch { /* keep Unknown Server */ }
                }
                discord.push(entry);
            }

            res.json({
                summary: report.summary,
                followers: report.followers,
                discord,
                youtube: report.youtube,
                snapshots: report.snapshots,
                twitchStreams: report.twitchStreams || [],
                liveSessions: report.liveSessions || [],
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
            return res.json({ success: true, started: false, inProgress: true, message: 'A metrics refresh is already in progress.' });
        }

        // Fire-and-forget: the collection is Twitch-paced and can take a while,
        // so never block the request. The admin page polls /api/analytics/summary
        // and reloads when lastUpdated advances.
        refreshInFlight = true;
        collector.collectAll()
            .catch((error: any) => Logger.error('Analytics API', 'Manual metrics refresh failed:', error))
            .finally(() => { refreshInFlight = false; });
        res.json({ success: true, started: true, message: 'Metrics refresh started' });
    });

    return router;
}
