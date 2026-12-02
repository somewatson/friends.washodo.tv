import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { TwitchClient } from './clients/twitch.client';
import { WebhookNotifier } from './webhookNotifier';
import { StreamerStateRepository } from './streamerStateRepository';
import { Logger } from './services/logger.service';
import axios from 'axios';
import cookieParser from 'cookie-parser';
import cronParser from 'cron-parser';
import path from 'path';
import { createAnalyticsRouter } from './routes/analytics.routes';

dotenv.config();

export class ApiServer {
    private app = express();
    private port = process.env.PORT || 3000;
    private apiKey = process.env.API_KEY;
    private adminUsername = process.env.ADMIN_USERNAME;
    private adminPassword = process.env.ADMIN_PASSWORD;
    private twitch = new TwitchClient({
        clientId: process.env.TWITCH_CLIENT_ID || '',
        clientSecret: process.env.TWITCH_CLIENT_SECRET || '',
    });
    private notifier = new WebhookNotifier();
    private stateRepo: StreamerStateRepository;
    private server: any;
    private mainApp: any;

    private WARDEN_ROUTES = {
        'warden-dashboard': '/warden-access',
        'warden-streamers': '/warden/streamers',
        'warden-discord': '/warden/discord',
        'warden-mattermost': '/warden/mattermost',
        'warden-broadcasts': '/warden/broadcasts',
        'warden-system': '/warden/system',
        'warden-logs': '/warden/logs',
        'warden-analytics': '/warden/analytics',
    };

    constructor(stateRepo: StreamerStateRepository, interactiveReceiver?: any, mainApp?: any) {
        this.stateRepo = stateRepo;
        this.mainApp = mainApp;
        this.setupMiddleware();
        this.setupRoutes(interactiveReceiver?.getApp());
    }

    private setupMiddleware() {
        this.app.use(express.urlencoded({ extended: true }));
        this.app.use(cookieParser());
        // EJS templating: views live in ../views (relative to dist/src at runtime).
        this.app.set('views', path.join(__dirname, '../views'));
        this.app.set('view engine', 'ejs');
        this.app.use(cors({
            origin: ['https://www.washodo.tv', 'http://localhost:3000']
        }));
        this.app.use(express.json());
        
        // API Key Authentication Middleware
        this.app.use((req, res, next) => {
            const providedKey = req.header('X-API-KEY');
            
            const PUBLIC_ROUTES = [
                '/',
                '/favicon.ico',
                '/favicon.png',
                '/warden-gate',
                '/warden-access',
                '/api/admin/login',
                '/api/visual-loop/routes',
                '/discord-setup',
                '/mattermost/webhook',
                '/api/discord/invite',
            ];

            const PUBLIC_PREFIXES = [
                '/status/',
                '/api/status/',
                '/api/streamers',
                '/api/thumbnail/',
                '/api/analytics',
                '/warden/',
                '/api/discord/callback',
                '/admin',
                '/api/admin',
                '/css/',
                '/js/',
                '/images/',
            ];

            const isPublic = PUBLIC_ROUTES.includes(req.path) || 
                             PUBLIC_PREFIXES.some(prefix => req.path.startsWith(prefix));

            if (isPublic) {
                return next();
            }
            
            if (!this.apiKey || providedKey === this.apiKey) {
                next();
            } else {
                Logger.warn('API Key Auth', `Rejected ${req.method} ${req.path} (missing or invalid X-API-KEY).`);
                res.status(401).json({ error: 'Unauthorized: Invalid or missing API key' });
            }
        });

        this.app.get('/api/visual-loop/routes', (req, res) => {
            res.json(this.WARDEN_ROUTES);
        });
    }

    private getUmamiId(): string {
        return process.env.UMAMI_WEBSITE_ID || 'cf5643bb-9645-4789-b5fd-a03e9944cf75';
    }

    private getEnv(): string {
        return process.env.APP_ENV || 'development';
    }

    private formatUptime(startTime: string | null): string {
        if (!startTime) return 'Unknown';
        const start = new Date(startTime);
        const now = new Date();
        const diffMs = now.getTime() - start.getTime();
        if (diffMs < 0) return 'Just started';

        const diffHrs = Math.floor(diffMs / 3600000);
        const diffMins = Math.floor((diffMs % 3600000) / 60000);
        const diffSecs = Math.floor((diffMs % 60000) / 1000);

        const parts = [];
        if (diffHrs > 0) parts.push(`${diffHrs}h`);
        if (diffMins > 0) parts.push(`${diffMins}m`);
        if (diffHrs === 0 && diffMins === 0) parts.push(`${diffSecs}s`);
        
        return parts.join(' ');
    }

    public static formatUptime(startTime: string | null): string {
        if (!startTime) return 'Unknown';
        const start = new Date(startTime);
        const now = new Date();
        const diffMs = now.getTime() - start.getTime();
        if (diffMs < 0) return 'Just started';

        const diffHrs = Math.floor(diffMs / 3600000);
        const diffMins = Math.floor((diffMs % 3600000) / 60000);
        const diffSecs = Math.floor((diffMs % 60000) / 1000);

        const parts = [];
        if (diffHrs > 0) parts.push(`${diffHrs}h`);
        if (diffMins > 0) parts.push(`${diffMins}m`);
        if (diffHrs === 0 && diffMins === 0) parts.push(`${diffSecs}s`);
        
        return parts.join(' ');
    }

    private formatNumber(n: number): string {
        return (n || 0).toLocaleString();
    }

    /**
     * Compute the stats-bar data (labels + formatted values). Zero-value boxes
     * are dropped, and the order is deliberate: Streamers, Twitch (biggest, in
     * the middle), Discord, YouTube. Rendering happens in views/partials/stats-bar.ejs.
     */
    private async computeStats(): Promise<{ stats: Array<{ label: string, metric: string, value: string }>, updatedNote: string }> {
        try {
            const summary = await this.stateRepo.getReachSummary();
            const discordSub = summary.servers > 0
                ? ` · ${summary.servers} ${summary.servers === 1 ? 'server' : 'servers'}`
                : '';
            const stats = [
                { label: 'Streamers Tracked', metric: 'streamers', display: this.formatNumber(summary.streamers), value: summary.streamers },
                { label: 'Twitch Followers', metric: 'twitchFollowers', display: this.formatNumber(summary.twitchFollowers), value: summary.twitchFollowers },
                { label: `Discord Members${discordSub}`, metric: 'discordMembers', display: this.formatNumber(summary.discordMembers), value: summary.discordMembers },
                { label: 'YouTube Subscribers', metric: 'youtubeSubscribers', display: this.formatNumber(summary.youtubeSubscribers), value: summary.youtubeSubscribers },
            ].filter(s => Number(s.value) > 0).map(s => ({ label: s.label, metric: s.metric, value: s.display }));

            let updatedNote = 'Reach data not collected yet';
            if (summary.lastUpdated) {
                const ts = new Date(summary.lastUpdated);
                if (!isNaN(ts.getTime())) {
                    updatedNote = `Reach data updated ${ts.toLocaleDateString()} at ${ts.toLocaleTimeString()}`;
                }
            }
            return { stats, updatedNote };
        } catch (err: any) {
            Logger.error('Status Page', 'Failed to build stats', err);
            return { stats: [], updatedNote: 'Reach data not collected yet' };
        }
    }

    /**
     * Build the data objects consumed by views/partials/streamer-card.ejs for a
     * list of tracked entities (live status resolved from Twitch).
     */
    private async buildCardData(list: any[], liveList: any[], userMap: Record<string, any>): Promise<any[]> {        return Promise.all((list || []).map(async (s: any) => {
            const username = String(s.username || '');
            const lowerUser = username.toLowerCase();
            const stream = (liveList || []).find((st: any) => String(st.user_login || '').toLowerCase() === lowerUser);
            const user = userMap[lowerUser];
            const isLive = !!stream;

            let uptimeText = '';
            if (isLive) {
                const actualStartTime = stream?.started_at || await this.stateRepo.getLiveSince(lowerUser);
                uptimeText = ` (Live for ${this.formatUptime(actualStartTime)})`;
            }

            return {
                username,
                isLive,
                uptimeText,
                profilePic: user?.profile_image_url || `https://api.dicebear.com/7.x/bottts/svg?seed=${username}`,
                thumbnail: stream?.thumbnail_url ? stream.thumbnail_url.replace('{width}', '400').replace('{height}', '225') : '',
                title: stream?.title || '',
                tagline: user?.description || '',
            };
        }));
    }

    // ---- Server-rendered admin helpers --------------------------------------

    private async prepStreamers(): Promise<any[]> {
        const streamers = await this.stateRepo.getStreamers();
        const usernames = (streamers || []).map((s: any) => String(s.username || '')).filter(Boolean);
        const userMap = new Map<string, any>();
        if (usernames.length) {
            const users = await this.twitch.getUsers(usernames);
            for (const u of users) userMap.set(String(u.login || '').toLowerCase(), u);
        }
        const metrics = await this.stateRepo.getReachMetrics();
        const metricBySource: Record<string, any> = {};
        for (const m of metrics || []) metricBySource[String(m.source)] = m;
        return (streamers || []).map((s: any) => {
            const lowerUser = String(s.username || '').toLowerCase();
            const user = userMap.get(lowerUser);
            const cached = metricBySource[`twitch:${lowerUser}`];
            return {
                username: s.username,
                category: s.category || 'streamer',
                notify_enabled: Boolean(s.notify_enabled),
                show_on_page: Boolean(s.show_on_page),
                followerCount: cached ? Number(cached.value) || 0 : 0,
                profileImage: user?.profile_image_url || null,
                profileUrl: `https://twitch.tv/${lowerUser}`,
            };
        });
    }

    private async prepStreamer(username: string): Promise<any> {
        const lowerUser = username.toLowerCase();
        const metrics = await this.stateRepo.getReachMetrics();
        const cached = (metrics || []).find((m: any) => m.source === `twitch:${lowerUser}`);
        const users = await this.twitch.getUsers([username]);
        const user = users[0];
        const youtube = await ((this.mainApp as any)?.ytRepo?.getChannelsByStreamer?.(lowerUser) || Promise.resolve([]));
        const links = await ((this.mainApp as any)?.ytRepo?.getLinksByStreamer?.(lowerUser) || Promise.resolve([]));
        return {
            username,
            profile: {
                displayName: user?.display_name || username,
                profileImage: user?.profile_image_url || null,
                followerCount: cached ? Number(cached.value) || 0 : 0,
                profileUrl: `https://twitch.tv/${lowerUser}`,
            },
            youtube,
            links,
        };
    }

    private async prepDiscord(): Promise<{ status: any, integrations: any[] }> {
        const status = await (this.mainApp as any).discordNotifier.getStatus();
        const integrations = await this.stateRepo.getDiscordIntegrations();
        const rateLimited = await (this.mainApp as any).discordNotifier.isRateLimited().catch(() => false);
        const hydrated = await Promise.all((integrations || []).map(async (integration: any) => {
            try {
                if (rateLimited) throw new Error('Rate limited');
                const details = await (this.mainApp as any).discordNotifier.getGuildDetails(
                    integration.guild_id, integration.bot_token || process.env.DISCORD_BOT_TOKEN
                );
                return { ...integration, serverName: details.name, memberCount: details.memberCount, serverIcon: details.icon };
            } catch {
                return { ...integration, serverName: 'Unknown Server', memberCount: 0, serverIcon: null };
            }
        }));
        return { status, integrations: hydrated };
    }

    private async analyticsReport(): Promise<any> {
        const summary = await this.stateRepo.getReachSummary();
        const metrics = await this.stateRepo.getReachMetrics();
        const streamers = await this.stateRepo.getStreamers();
        const integrations = await this.stateRepo.getDiscordIntegrations();
        const snapshots = await this.stateRepo.getReachSnapshots(30);
        const youtubeChannels = await ((this.mainApp as any)?.ytRepo?.getEnabledChannels?.() || Promise.resolve([]));

        const metricBySource: Record<string, any> = {};
        for (const m of metrics || []) metricBySource[String(m.source)] = m;

        const followers = (streamers || []).filter((s: any) => s.show_on_page).map((s: any) => {
            const username = String(s.username || '');
            const metric = metricBySource[`twitch:${username.toLowerCase()}`];
            return { username, followers: metric ? Number(metric.value) || 0 : 0 };
        }).sort((a: any, b: any) => b.followers - a.followers);

        const discord = (integrations || []).map((integration: any) => {
            const metric = metricBySource[`discord:${integration.guild_id}`];
            return {
                guildId: integration.guild_id,
                serverName: 'Server ' + integration.guild_id,
                isActive: Boolean(integration.is_active),
                members: metric ? Number(metric.value) || 0 : 0,
            };
        }).sort((a: any, b: any) => b.members - a.members);

        const youtube = (youtubeChannels || []).map((c: any) => {
            const id = String(c.channel_id || '');
            const metric = metricBySource[`youtube:${id}`];
            return { channelId: id, channelName: c.channel_name || id, subscribers: metric ? Number(metric.value) || 0 : 0 };
        }).sort((a: any, b: any) => b.subscribers - a.subscribers);

        return { summary, followers, discord, youtube, snapshots: (snapshots || []).slice(0, 30) };
    }

    private buildTrendSvg(snapshots: any[]): string {
        const data = (snapshots || []).slice().sort((a: any, b: any) => (String(a.date) < String(b.date) ? -1 : 1));
        const series = [
            { key: 'twitch_followers', color: '#b60076' },
            { key: 'discord_members', color: '#3c86d9' },
            { key: 'youtube_subscribers', color: '#a16207' },
        ].filter(m => data.some(d => Number(d[m.key]) > 0));
        if (data.length < 2 || series.length === 0) return '';

        const W = 640, H = 200, padL = 10, padR = 10, padT = 16, padB = 26;
        const iw = W - padL - padR, ih = H - padT - padB;
        const x = (i: number) => padL + (i / (data.length - 1)) * iw;
        const y = (v: number, min: number, max: number) => padT + ih - (max === min ? 0.5 : ((v - min) / (max - min)) * ih);

        const parts: string[] = [];
        for (const m of series) {
            const vals = data.map(d => Number(d[m.key]) || 0);
            const min = Math.min(...vals), max = Math.max(...vals);
            const pts = vals.map((v, i) => `${x(i).toFixed(1)},${y(v, min, max).toFixed(1)}`);
            const line = `M${pts.join(' L')}`;
            parts.push(`<path d="${line} L${x(data.length - 1).toFixed(1)},${padT + ih} L${x(0).toFixed(1)},${padT + ih} Z" fill="${m.color}" opacity="0.08"></path>`);
            parts.push(`<path d="${line}" fill="none" stroke="${m.color}" stroke-width="2"></path>`);
        }
        const mid = Math.floor((data.length - 1) / 2);
        [0, mid, data.length - 1].forEach((i, idx) => {
            parts.push(`<text x="${x(i).toFixed(1)}" y="${H - 7}" text-anchor="${idx === 0 ? 'start' : idx === 2 ? 'end' : 'middle'}" font-size="10" fill="#6b7280">${String(data[i].date).slice(5)}</text>`);
        });
        return `<svg viewBox="0 0 ${W} ${H}" style="width:100%; min-width:460px; display:block;" role="img" aria-label="Reach trend chart">${parts.join('')}</svg>`;
    }

    private setupRoutes(interactiveApp?: express.Application) {
        const path = require('path');
        if (interactiveApp) {
            this.app.use(interactiveApp);
        }
        
        // Inject dependencies for API access
        const ytRepo = (this.mainApp as any).ytRepo;
        const ytClient = (this.mainApp as any).ytNotificationService?.ytClient || new (require('./clients/youtube.client').YouTubeClient)();

        this.app.get('/api/streamer/:username/profile', async (req, res) => {
            const username = req.params.username.toLowerCase();
            try {
                const channels = await ytRepo.getChannelsByStreamer(username);
                const links = await ytRepo.getLinksByStreamer(username);
                res.json({
                    username,
                    youtube_channels: channels.filter((c: any) => c.is_visible),
                    links
                });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to fetch streamer profile data', details: error.message });
            }
        });

        this.app.get('/api/admin/streamers/:username/youtube', async (req, res) => {
            try {
                const username = req.params.username.toLowerCase();
                const channels = await ytRepo.getChannelsByStreamer(username);
                res.json(channels);
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to fetch YouTube channels', details: error.message });
            }
        });

        this.app.post('/api/admin/streamers/:username/youtube', async (req, res) => {
            try {
                const username = req.params.username.toLowerCase();
                const channelData = req.body;
                await ytRepo.saveChannel({ ...channelData, streamer_id: username });
                res.json({ success: true });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to save YouTube channel', details: error.message });
            }
        });

        this.app.delete('/api/admin/streamers/:username/youtube/:id', async (req, res) => {
            try {
                await ytRepo.removeChannel(parseInt(req.params.id));
                res.json({ success: true });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to remove YouTube channel', details: error.message });
            }
        });

        this.app.post('/api/admin/streamers/:username/youtube/:id/visibility', async (req, res) => {
            try {
                const { visible } = req.body;
                await ytRepo.setChannelVisibility(parseInt(req.params.id), Boolean(visible));
                res.json({ success: true });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to update YouTube visibility', details: error.message });
            }
        });

        this.app.post('/api/admin/streamers/:username/youtube/:id/notify', async (req, res) => {
            try {
                const { enabled } = req.body;
                await ytRepo.setChannelNotificationEnabled(parseInt(req.params.id), Boolean(enabled));
                res.json({ success: true });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to update YouTube notification', details: error.message });
            }
        });

        this.app.post('/api/admin/streamers/:username/youtube/reorder', async (req, res) => {
            try {
                const { order } = req.body;
                if (!Array.isArray(order)) return res.status(400).json({ error: 'Invalid order format' });
                
                for (let index = 0; index < order.length; index++) {
                    const entry = order[index];
                    const id = typeof entry === 'object' ? entry.id : entry;
                    await ytRepo.updateChannelOrder(parseInt(id), index);
                }
                res.json({ success: true });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to reorder YouTube channels', details: error.message });
            }
        });

        // Move a YouTube channel up/down within a streamer's ordered list.
        this.app.post('/api/admin/streamers/:username/youtube/:id/move', async (req, res) => {
            try {
                const id = parseInt(req.params.id, 10);
                const { direction } = req.body;
                const yt = await ytRepo.getChannelsByStreamer(req.params.username.toLowerCase());
                const idx = (yt || []).findIndex((c: any) => c.id === id);
                const to = direction === 'up' ? idx - 1 : idx + 1;
                if (idx < 0 || to < 0 || to >= (yt || []).length) return res.json({ success: true });
                await ytRepo.updateChannelOrder(id, yt[to].order_index);
                await ytRepo.updateChannelOrder(yt[to].id, yt[idx].order_index);
                res.json({ success: true });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to move channel', details: error.message });
            }
        });

        this.app.post('/api/admin/streamers/:username/youtube/fetch', async (req, res) => {
            try {
                const { channelId } = req.body;
                if (!channelId) return res.status(400).json({ error: 'channelId is required' });
                
                const details = await ytClient.fetchChannelDetails(channelId);
                res.json(details);
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to fetch YouTube channel details', details: error.message });
            }
        });

        this.app.get('/api/admin/streamers/:username/links', async (req, res) => {
            try {
                const username = req.params.username.toLowerCase();
                const links = await ytRepo.getLinksByStreamer(username);
                res.json(links);
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to fetch streamer links', details: error.message });
            }
        });

        this.app.post('/api/admin/streamers/:username/links', async (req, res) => {
            try {
                const username = req.params.username.toLowerCase();
                const linkData = req.body;
                await ytRepo.saveLink({ ...linkData, streamer_id: username });
                res.json({ success: true });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to save link', details: error.message });
            }
        });

        this.app.delete('/api/admin/streamers/:username/links/:id', async (req, res) => {
            try {
                await ytRepo.removeLink(parseInt(req.params.id));
                res.json({ success: true });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to remove link', details: error.message });
            }
        });

        this.app.post('/api/admin/streamers/:username/links/reorder', async (req, res) => {
            try {
                const { order } = req.body;
                if (!Array.isArray(order)) return res.status(400).json({ error: 'Invalid order format' });
                
                for (let index = 0; index < order.length; index++) {
                    const entry = order[index];
                    const id = typeof entry === 'object' ? entry.id : entry;
                    await ytRepo.updateLinkOrder(parseInt(id), index);
                }
                res.json({ success: true });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to reorder links', details: error.message });
            }
        });

        // Move a link up/down within a streamer's ordered list.
        this.app.post('/api/admin/streamers/:username/links/:id/move', async (req, res) => {
            try {
                const id = parseInt(req.params.id, 10);
                const { direction } = req.body;
                const links = await ytRepo.getLinksByStreamer(req.params.username.toLowerCase());
                const idx = (links || []).findIndex((l: any) => l.id === id);
                const to = direction === 'up' ? idx - 1 : idx + 1;
                if (idx < 0 || to < 0 || to >= (links || []).length) return res.json({ success: true });
                await ytRepo.updateLinkOrder(id, links[to].order_index);
                await ytRepo.updateLinkOrder(links[to].id, links[idx].order_index);
                res.json({ success: true });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to move link', details: error.message });
            }
        });

        // Warden Login
        this.app.get('/warden-gate', (req, res) => {
            res.render('warden-gate', { env: this.getEnv() });
        });

        this.app.post('/api/admin/login', (req, res) => {
            const { username, password } = req.body;
            if (username === this.adminUsername && password === this.adminPassword) {
                res.cookie('warden_auth', 'true', { httpOnly: true, secure: process.env.NODE_ENV === 'production' });
                res.redirect('/warden-access');
            } else {
                res.render('message', {
                    title: 'Login Failed',
                    description: 'Sign in to the admin panel.',
                    body: 'Invalid credentials. <a href="/warden-gate">Try again</a>',
                    env: this.getEnv(),
                    umamiWebsiteId: this.getUmamiId(),
                    bodyAttrs: '',
                });
            }
        });

        this.app.get('/api/admin/logout', (req, res) => {
            res.clearCookie('warden_auth');
            res.redirect('/warden-gate');
        });

        // Warden Interface — server-rendered pages (see views/admin/*.ejs)
        const requireAuth = (fn: (req: express.Request, res: express.Response) => Promise<void> | void) =>
            (req: express.Request, res: express.Response) => {
                const auth = req.cookies['warden_auth'];
                if (!auth) return res.redirect('/warden-gate');
                return fn(req, res);
            };

        this.app.get('/warden-access', requireAuth((req, res) => res.redirect('/warden/streamers')));

        this.app.get('/warden/streamers', requireAuth(async (req, res) => {
            const streamers = await this.prepStreamers();
            res.render('admin/streamers', { env: this.getEnv(), active: 'streamers', pageTitle: 'Manage Streamers | Washodo Ward', streamers });
        }));

        this.app.get('/warden/streamers/:username', requireAuth(async (req, res) => {
            const username = String(req.params.username || '').toLowerCase();
            const data = await this.prepStreamer(username);
            res.render('admin/streamer-detail', {
                env: this.getEnv(), active: 'streamers',
                pageTitle: `${data.username} | Streamer Profile`,
                username: data.username, profile: data.profile,
                youtube: data.youtube, links: data.links,
            });
        }));

        this.app.get('/warden/discord', requireAuth(async (req, res) => {
            const { status, integrations } = await this.prepDiscord();
            res.render('admin/discord', { env: this.getEnv(), active: 'discord', pageTitle: 'Discord Integrations | Washodo Ward', status, integrations });
        }));

        this.app.get('/warden/discord-logs', requireAuth(async (req, res) => {
            const logs = await this.stateRepo.getDiscordLogs();
            res.render('admin/discord-logs', { env: this.getEnv(), active: 'discord-logs', pageTitle: 'Discord Logs | Washodo Ward', logs });
        }));

        this.app.get('/warden/mattermost', requireAuth(async (req, res) => {
            const configs = await this.stateRepo.getMattermostConfigs();
            res.render('admin/mattermost', { env: this.getEnv(), active: 'mattermost', pageTitle: 'Mattermost Configs | Washodo Ward', configs });
        }));

        this.app.get('/warden/broadcasts', requireAuth(async (req, res) => {
            const announcements = await this.stateRepo.getAnnouncements();
            const hydrated = (announcements || []).map((a: any) => {
                let nextRun: string | null = null;
                if (a.cron_schedule) {
                    try { nextRun = cronParser.parse(a.cron_schedule).next().toString(); } catch { nextRun = null; }
                }
                return {
                    id: a.id,
                    text: a.text,
                    is_active: Boolean(a.is_active),
                    discord_enabled: Boolean(a.discord_enabled),
                    mattermost_enabled: Boolean(a.mattermost_enabled),
                    twitch_enabled: Boolean(a.twitch_enabled),
                    cron_schedule: a.cron_schedule || null,
                    order_index: a.order_index || 0,
                    next_run: nextRun,
                };
            });
            res.render('admin/broadcasts', { env: this.getEnv(), active: 'broadcasts', pageTitle: 'Community Broadcasts | Washodo Ward', announcements: hydrated });
        }));

        this.app.get('/warden/broadcasts/new', requireAuth(async (req, res) => {
            res.render('admin/announcement-form', { env: this.getEnv(), active: 'broadcasts', pageTitle: 'New Announcement | Washodo Ward', ann: null });
        }));

        this.app.get('/warden/broadcasts/:id/edit', requireAuth(async (req, res) => {
            const id = parseInt(String(req.params.id || ''), 10);
            const ann = (await this.stateRepo.getAnnouncements()).find((a: any) => a.id === id) || null;
            res.render('admin/announcement-form', { env: this.getEnv(), active: 'broadcasts', pageTitle: 'Edit Announcement | Washodo Ward', ann });
        }));

        this.app.get('/warden/analytics', requireAuth(async (req, res) => {
            const report = await this.analyticsReport();
            const trendSvg = this.buildTrendSvg(report.snapshots);
            res.render('admin/analytics', {
                env: this.getEnv(), active: 'analytics', pageTitle: 'Network Analytics | Washodo Ward',
                summary: report.summary, followers: report.followers, discord: report.discord,
                youtube: report.youtube, snapshots: report.snapshots, trendSvg,
            });
        }));

        this.app.get('/warden/system', requireAuth(async (req, res) => {
            const runtime = {
                'App Environment': process.env.APP_ENV || 'development',
                'Database': process.env.DATABASE_PATH || './data/streamers.db',
                'Poll Interval': process.env.CHECK_INTERVAL || '*/5 * * * *',
                'Metrics Interval': process.env.METRICS_COLLECT_INTERVAL || '0 * * * *',
                'Base URL': process.env.BASE_URL || '—',
            };
            res.render('admin/system', { env: this.getEnv(), active: 'system', pageTitle: 'System Tools | Washodo Ward', runtime });
        }));

        this.app.get('/warden/logs', requireAuth((req, res) => {
            const type = typeof req.query.type === 'string' ? req.query.type : undefined;
            const logs = Logger.getLogs(type);
            res.render('admin/logs', { env: this.getEnv(), active: 'logs', pageTitle: 'Application Logs | Washodo Ward', logs, type: type || '' });
        }));

        // Anything else under /warden/* falls back to the streamers page.
        this.app.get(/^\/warden\/.*/, requireAuth((req, res) => res.redirect('/warden/streamers')));

        // Admin APIs
        this.app.use('/api/admin', (req, res, next) => {
            const auth = req.cookies['warden_auth'];
            if (!auth) {
                Logger.warn('Warden Auth', `Rejected ${req.method} ${req.path} (missing warden_auth cookie).`);
                return res.status(401).json({ error: 'Unauthorized: Please login via /admin-login' });
            }
            next();
        });

        this.app.get('/api/admin/streamers', async (req, res) => {
            try {
                const streamers = await this.stateRepo.getStreamers();
                const usernames = streamers.map(s => s.username);
                
                // Bulk fetch user data from Twitch
                const twitchUsers = await this.twitch.getUsers(usernames);
                const userMap = new Map(twitchUsers.map(u => [u.login.toLowerCase(), u]));

                // Use cached reach metrics for follower counts wherever possible.
                // This avoids N sequential Twitch calls on every page load (rate-limit risk).
                const cachedMetrics = await this.stateRepo.getReachMetrics();
                const metricBySource: Record<string, any> = {};
                for (const m of cachedMetrics || []) {
                    metricBySource[String(m.source)] = m;
                }

                const hydratedStreamers = await Promise.all(streamers.map(async (s) => {
                    try {
                        const lowerUser = String(s.username || '').toLowerCase();
                        const user = userMap.get(lowerUser);
                        const cached = metricBySource[`twitch:${lowerUser}`];

                        let followerCount = cached ? Number(cached.value) || 0 : 0;
                        const isFresh = cached && cached.updated_at &&
                            (Date.now() - new Date(cached.updated_at).getTime()) < 24 * 60 * 60 * 1000;

                        // Fallback: fetch live follower count when we have no fresh cached value
                        if (!cached || !isFresh) {
                            if (user) {
                                try {
                                    // Follower counts must be fetched individually as there is no bulk endpoint
                                    const followers = await axios.get('https://api.twitch.tv/helix/channels/followers', {
                                        params: { broadcaster_id: user.id },
                                        headers: {
                                            'Client-ID': process.env.TWITCH_CLIENT_ID || 'dummy-id',
                                            'Authorization': `Bearer ${await this.twitch.getAccessToken()}`,
                                        },
                                        timeout: 10000,
                                    });
                                    followerCount = Number(followers.data?.total) || 0;
                                    await this.stateRepo.saveReachMetric(`twitch:${lowerUser}`, 'twitch', 'followers', followerCount);
                                } catch (e) {
                                    Logger.warn('Admin API', `Live follower fetch failed for ${s.username}; using cached value.`);
                                }
                            }
                        }
                        
                        return {
                            ...s,
                            followerCount,
                            profileImage: user?.profile_image_url || null,
                            profileUrl: user ? `https://twitch.tv/${user.login}` : `https://twitch.tv/${s.username}`
                        };
                    } catch (e) {
                        Logger.error('Admin API', `Failed to hydrate streamer ${s.username}:`, e);
                        return { ...s, followerCount: 0, profileImage: null, profileUrl: `https://twitch.tv/${s.username}` };
                    }
                }));
                
                res.json(hydratedStreamers);
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to fetch streamers', details: error.message });
            }
        });

        this.app.post('/api/admin/streamers', async (req, res) => {
            const { username, category } = req.body;
            await this.stateRepo.addTrackedEntity(username, category);
            res.json({ success: true });
        });

        this.app.delete('/api/admin/streamers/:username', async (req, res) => {
            await this.stateRepo.removeTrackedEntity(req.params.username);
            res.json({ success: true });
        });

        this.app.post('/api/admin/streamers/toggle-notify', async (req, res) => {
            const { username, enabled } = req.body;
            await this.stateRepo.toggleStreamerNotification(username, enabled);
            res.json({ success: true });
        });

        this.app.post('/api/admin/streamers/toggle-show', async (req, res) => {
            const { username, visible } = req.body;
            await this.stateRepo.toggleStreamerVisibility(username, visible);
            res.json({ success: true });
        });

        this.app.post('/api/admin/streamers/reorder', async (req, res) => {
            try {
                const { order } = req.body;
                if (!Array.isArray(order)) return res.status(400).json({ error: 'Invalid order format' });
                
                await this.stateRepo.updateStreamerOrder(order);
                res.json({ success: true });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to update order', details: error.message });
            }
        });

        // Move a streamer up/down in the tracked order (server-rendered admin).
        this.app.post('/api/admin/streamers/move', async (req, res) => {
            try {
                const { username, direction } = req.body;
                if (!username || !['up', 'down'].includes(direction)) {
                    return res.status(400).json({ error: 'username and direction (up|down) required' });
                }
                const streamers = await this.stateRepo.getStreamers();
                const idx = (streamers || []).findIndex((s: any) => String(s.username).toLowerCase() === String(username).toLowerCase());
                const to = direction === 'up' ? idx - 1 : idx + 1;
                if (idx < 0 || to < 0 || to >= (streamers || []).length) return res.json({ success: true });
                const a = streamers[idx], b = streamers[to];
                await this.stateRepo.updateStreamerOrder([
                    { username: a.username, orderIndex: b.order_index },
                    { username: b.username, orderIndex: a.order_index },
                ]);
                res.json({ success: true });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to move streamer', details: error.message });
            }
        });

        this.app.post('/api/admin/discord/sync-channel/:guildId', async (req, res) => {
            try {
                const guildId = req.params.guildId;
                const discordNotifier = (this.mainApp as any).discordNotifier;
                const channelId = await discordNotifier.findOrCreateAnnouncementChannel(guildId);
                
                const integration = await this.stateRepo.getDiscordIntegration(guildId);
                if (integration) {
                    await this.stateRepo.saveDiscordIntegration(
                        integration.guild_id, 
                        channelId, 
                        integration.owner_id, 
                        integration.bot_token
                    );
                } else {
                    return res.status(404).json({ error: 'Discord integration not found for this guild' });
                }
                
                res.json({ success: true, channelId });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to sync Discord channel', details: error.message });
            }
        });

        this.app.get('/api/admin/discord', async (req, res) => {
            try {
                const integrations = await this.stateRepo.getDiscordIntegrations();
                Logger.info('Admin API', `Discord integrations query returned ${integrations.length} row(s).`);

                const hydratedIntegrations = await Promise.all(integrations.map(async (integration) => {
                    try {
                        // Prevent pinging Discord if we know we are rate limited or not logged in
                        if (await (this.mainApp as any).discordNotifier.isRateLimited()) {
                            throw new Error('Rate limited');
                        }
                        
                        // Use the DiscordNotifier to get the logged-in client and guild details
                        const details = await (this.mainApp as any).discordNotifier.getGuildDetails(integration.guild_id, integration.bot_token || process.env.DISCORD_BOT_TOKEN);
                        Logger.info('Admin API', `Guild ${integration.guild_id} details fetched: name=${details.name ?? null}, members=${details.memberCount ?? null}.`);
                        return {
                            ...integration,
                            serverName: details.name,
                            memberCount: details.memberCount,
                            serverIcon: details.icon
                        };
                    } catch (e) {
                        Logger.error('Admin API', `Failed to fetch details for guild ${integration.guild_id}:`, e);
                        return {
                            ...integration,
                            serverName: 'Unknown Server',
                            memberCount: 0,
                            serverIcon: null
                        };
                    }
                }));
                
                Logger.info('Admin API', `Returning ${hydratedIntegrations.length} hydrated Discord integration(s).`);
                res.json(hydratedIntegrations);
            } catch (error: any) {
                Logger.error('Admin API', 'Failed to fetch Discord integrations:', error);
                res.status(500).json({ error: 'Failed to fetch Discord integrations', details: error.message });
            }
        });

        this.app.get('/api/admin/twitch/search', async (req, res) => {
            const { q } = req.query;
            if (!q) return res.status(400).json({ error: 'Query parameter q is required' });
            
            const query = q as string;
            if (query.length < 3) {
                if (process.env.DEBUG === 'true') {
                    Logger.debug('Admin API', `Twitch search query too short (${query.length} chars); skipping API call.`);
                }
                return res.json([]);
            }

            try {
                // 1. Search tracked streamers locally first for partial matches
                const tracked = await this.stateRepo.searchTrackedStreamers(query);
                
                // 2. Search Twitch API for prefix matches
                const twitchUsers = await this.twitch.searchUsers(query);
                
                // Merge results, prioritizing tracked streamers
                const results = [...tracked];
                for (const user of twitchUsers) {
                    if (!results.find(r => r.broadcaster_login.toLowerCase() === user.broadcaster_login.toLowerCase())) {
                        results.push(user);
                    }
                }
                
                res.json(results);
            } catch (error: any) {
                res.status(500).json({ error: 'Twitch search failed', details: error.message });
            }
        });

        this.app.post('/api/admin/discord/manual', async (req, res) => {
            const { guild_id, channel_id, owner_id, bot_token } = req.body;
            if (!guild_id || !channel_id || !bot_token) {
                return res.status(400).json({ error: 'Missing required fields: guild_id, channel_id, and bot_token are required.' });
            }
            await this.stateRepo.saveDiscordIntegration(guild_id, channel_id, owner_id, bot_token);
            res.json({ success: true });
        });

        this.app.delete('/api/admin/discord/:guildId', async (req, res) => {
            await this.stateRepo.removeDiscordIntegration(req.params.guildId);
            res.json({ success: true });
        });

        this.app.get('/api/admin/broadcast-settings', async (req, res) => {
            res.status(404).json({ error: 'Broadcast settings have been removed. Please use individual announcement toggles.' });
        });

        this.app.post('/api/admin/broadcast-settings', async (req, res) => {
            res.status(404).json({ error: 'Broadcast settings have been removed. Please use individual announcement toggles.' });
        });

        this.app.post('/api/admin/broadcast-now', async (req, res) => {
            try {
                if (!this.mainApp) {
                    return res.status(500).json({ error: 'Main app reference not initialized' });
                }
                
                const app = this.mainApp as any;
                
                await app.triggerForcedBroadcast(app.mattermostNotifier, app.discordNotifier, app.twitchChatClient);
                
                res.json({ success: true, message: 'Forced broadcast triggered for all active announcements' });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to trigger broadcast', details: error.message });
            }
        });

        this.app.get('/api/admin/broadcast-preview', async (req, res) => {
            try {
                if (!this.mainApp) {
                    return res.status(500).json({ error: 'Main app reference not initialized' });
                }
        
                const app = this.mainApp as any;
                const announcements = await this.stateRepo.getAnnouncements();
                const activeAnnouncements = announcements.filter((a: any) => a.is_active);

                const hasDiscord = activeAnnouncements.some((a: any) => a.discord_enabled);
                const hasMattermost = activeAnnouncements.some((a: any) => a.mattermost_enabled);

                const discordTargets = hasDiscord 
                    ? await app.discordNotifier.getActiveTargets() 
                    : [];
                const mattermostTargets = hasMattermost 
                    ? await app.mattermostNotifier.getActiveTargets() 
                    : [];

                res.json({
                    announcements: activeAnnouncements.map((a: any) => ({
                        id: a.id,
                        text: a.text,
                        discord_enabled: a.discord_enabled,
                        mattermost_enabled: a.mattermost_enabled,
                        twitch_enabled: a.twitch_enabled
                    })),
                    targets: {
                        discord: discordTargets.filter((t: any) => t.guildName !== 'Error'),
                        mattermost: mattermostTargets.filter((t: any) => t.label !== 'Error')
                    }
                });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to generate broadcast preview', details: error.message });
            }
        });

        this.app.get('/api/admin/announcements', async (req, res) => {
            try {
                const announcements = await this.stateRepo.getAnnouncements();
                
                const hydratedAnnouncements = await Promise.all(announcements.map(async (a) => {
                    let nextRun = null;
                    if (a.cron_schedule) {
                        try {
                            const interval = cronParser.parse(a.cron_schedule);
                            nextRun = interval.next().toString();
                        } catch (e) {
                            nextRun = null;
                        }
                    }
                    return { ...a, next_run: nextRun };
                }));

                res.json(hydratedAnnouncements);
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to fetch announcements', details: error.message });
            }
        });

        this.app.post('/api/admin/announcements', async (req, res) => {
            try {
                const announcement = req.body;
                if (!announcement.text) {
                    return res.status(400).json({ error: 'Announcement text is required' });
                }
                
                if (announcement.cron_schedule) {
                    try {
                        const cronParserAny = cronParser as any;
                        if (typeof cronParserAny.parse === 'function') {
                            cronParserAny.parse(announcement.cron_schedule);
                        } else if (cronParserAny.default && typeof cronParserAny.default.parse === 'function') {
                            cronParserAny.default.parse(announcement.cron_schedule);
                        } else {
                            // Fallback for different import styles
                            const cp = require('cron-parser');
                            const parseFn = cp.parse || cp.default?.parse || cp.CronExpressionParser?.parse;
                            if (typeof parseFn !== 'function') {
                                throw new Error('cron-parser method .parse() not found');
                            }
                            parseFn(announcement.cron_schedule);
                        }
                    } catch (e: any) {
                        return res.status(400).json({ error: `Invalid cron schedule: ${e.message}` });
                    }
                }
                
                await this.stateRepo.saveAnnouncement(announcement);

                // Trigger reschedule in the main app if available
                if (this.mainApp && typeof this.mainApp.scheduleBroadcasts === 'function') {
                    const app = this.mainApp as any;
                    await app.scheduleBroadcasts(app.mattermostNotifier, app.discordNotifier, app.twitchChatClient);
                }

                res.json({ success: true });
            } catch (error: any) {
                Logger.error('Admin API', 'Failed to save announcement:', error);
                res.status(500).json({ error: 'Failed to save announcement', details: error.message });
            }
        });

        this.app.delete('/api/admin/announcements/:id', async (req, res) => {
            try {
                await this.stateRepo.deleteAnnouncement(parseInt(req.params.id));
                res.json({ success: true });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to delete announcement', details: error.message });
            }
        });

        this.app.post('/api/admin/announcements/reorder', async (req, res) => {
            try {
                const { order } = req.body;
                if (!Array.isArray(order)) return res.status(400).json({ error: 'Invalid order format' });
                await this.stateRepo.updateAnnouncementOrder(order);
                res.json({ success: true });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to update order', details: error.message });
            }
        });

        // Move an announcement up/down in order.
        this.app.post('/api/admin/announcements/move', async (req, res) => {
            try {
                const { id, direction } = req.body;
                const list = await this.stateRepo.getAnnouncements();
                const idx = (list || []).findIndex((a: any) => a.id === Number(id));
                const to = direction === 'up' ? idx - 1 : idx + 1;
                if (idx < 0 || to < 0 || to >= (list || []).length) return res.json({ success: true });
                await this.stateRepo.updateAnnouncementOrder([
                    { id: list[idx].id, orderIndex: list[to].order_index },
                    { id: list[to].id, orderIndex: list[idx].order_index },
                ]);
                res.json({ success: true });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to move announcement', details: error.message });
            }
        });

        // Toggle a single announcement field (is_active / discord_enabled / ...).
        this.app.post('/api/admin/announcements/:id/toggle', async (req, res) => {
            try {
                const allowed = ['is_active', 'discord_enabled', 'mattermost_enabled', 'twitch_enabled'];
                const { field, value } = req.body;
                if (!allowed.includes(field)) return res.status(400).json({ error: 'Invalid field' });
                const id = Number(req.params.id);
                const list = await this.stateRepo.getAnnouncements();
                const ann = (list || []).find((a: any) => a.id === id);
                if (!ann) return res.status(404).json({ error: 'Announcement not found' });
                const next = value === true || value === 1 || value === 'true';
                await this.stateRepo.saveAnnouncement({ ...ann, [field]: next });
                if (this.mainApp && typeof (this.mainApp as any).scheduleBroadcasts === 'function') {
                    await (this.mainApp as any).scheduleBroadcasts((this.mainApp as any).mattermostNotifier, (this.mainApp as any).discordNotifier, (this.mainApp as any).twitchChatClient);
                }
                res.json({ success: true });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to toggle announcement', details: error.message });
            }
        });

        this.app.get('/api/admin/analytics', async (req, res) => {
            try {
                const stats = await this.stateRepo.getNotificationStats();
                res.json(stats);
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to fetch analytics data', details: error.message });
            }
        });

        this.app.post('/api/admin/streamers/force-notify', async (req, res) => {
            try {
                const { username } = req.body;
                if (!username) return res.status(400).json({ error: 'Username is required' });

                // 1. Check if the streamer is actually live
                const liveStreams = await this.twitch.getLiveStreamers([username]);
                const streamData = liveStreams.find((s: any) => s.user_login.toLowerCase() === username.toLowerCase());

                if (!streamData) {
                    return res.status(400).json({ error: `Streamer ${username} is not currently live. Cannot force notification.` });
                }

                // 2. Reset cooldowns for this streamer
                await this.stateRepo.clearNotificationsForStreamer(username);

                // 3. Trigger immediate notifications
                if (this.mainApp) {
                    const app = this.mainApp as any;
                    const notifications = [];
                    
                    // Force Mattermost
                    notifications.push(app.mattermostNotifier.notify(streamData, false));
                    
                    // Force Discord
                    notifications.push(app.discordNotifier.notify(streamData, false));
                    
                    await Promise.allSettled(notifications);
                }

                res.json({ success: true, message: `Force notifications sent for ${username}` });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to force notification', details: error.message });
            }
        });

        this.app.get('/api/admin/discord/logs', async (req, res) => {
            try {
                const logs = await this.stateRepo.getDiscordLogs();
                res.json(logs);
            } catch (error: any) {
                Logger.error('Admin API', 'Failed to fetch Discord logs:', error);
                res.status(500).json({ error: 'Failed to fetch Discord logs', details: error.message });
            }
        });

        this.app.get('/api/admin/logs', async (req, res) => {
            try {
                const type = typeof req.query.type === 'string' ? req.query.type : undefined;
                const logs = Logger.getLogs(type);
                res.json(logs);
            } catch (error: any) {
                Logger.error('Admin API', 'Failed to fetch logs:', error);
                res.status(500).json({ error: 'Failed to fetch logs', details: error.message });
            }
        });


        this.app.get('/api/admin/cron-next', async (req, res) => {
            const { schedule } = req.query;
            if (!schedule) return res.status(400).json({ error: 'Schedule is required' });
            try {
                const interval = cronParser.parse(schedule as string);
                res.json({ next: interval.next().toString() });
            } catch (e: any) {
                res.status(400).json({ error: e.message });
            }
        });

        this.app.get('/api/admin/mattermost', async (req, res) => {
            res.json(await this.stateRepo.getMattermostConfigs());
        });

        this.app.post('/api/admin/mattermost', async (req, res) => {
            await this.stateRepo.addMattermostConfig(req.body);
            res.json({ success: true });
        });

        this.app.delete('/api/admin/mattermost/:id', async (req, res) => {
            await this.stateRepo.removeMattermostConfig(parseInt(req.params.id));
            res.json({ success: true });
        });

        this.app.post('/api/admin/mattermost/test/:id', async (req, res) => {
            try {
                const config = await this.stateRepo.getMattermostConfig(parseInt(req.params.id));
                if (!config) return res.status(404).json({ error: 'Mattermost config not found' });
                
                Logger.info('Admin Panel', `Sending Mattermost test notification for config ${req.params.id}`);
                const env = process.env.APP_ENV;
                const prefix = (env && env !== 'production') ? `[${env.toUpperCase()}] ` : '';
                
                await this.notifier.sendMattermostTest(`${prefix}Test message from Washodo Ward Admin Panel!`, config);
                res.json({ success: true });
            } catch (error: any) {
                res.status(500).json({ error: 'Mattermost test failed', details: error.message });
            }
        });

        // Discord Notifier Status
        this.app.get('/api/admin/discord/status', async (req, res) => {
            if (!this.mainApp) return res.status(500).json({ error: 'Main app not initialized' });
            const discordNotifier = (this.mainApp as any).discordNotifier;
            const status = await discordNotifier.getStatus();
            Logger.info('Admin API', `Discord Status Response: ${JSON.stringify(status)}`);
            res.json(status);
        });

        this.app.post('/api/admin/discord/retry', async (req, res) => {
            if (!this.mainApp) return res.status(500).json({ error: 'Main app not initialized' });
            try {
                const discordNotifier = (this.mainApp as any).discordNotifier;
                await discordNotifier.forceRetry();
                res.json({ success: true, message: 'Discord login retry triggered' });
            } catch (error: any) {
                res.status(500).json({ error: 'Retry failed', details: error.message });
            }
        });

        this.app.post('/api/admin/discord/toggle', async (req, res) => {
            const { guildId, active } = req.body;
            await this.stateRepo.toggleDiscordIntegration(guildId, active);
            res.json({ success: true });
        });

        this.app.post('/api/admin/discord/toggle-youtube', async (req, res) => {
            try {
                const { guildId, active } = req.body;
                if (!guildId || active === undefined) return res.status(400).json({ error: 'guildId and active are required' });
                await this.stateRepo.toggleDiscordYouTubeNotifications(guildId, Boolean(active));
                res.json({ success: true });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to update Discord YouTube setting', details: error.message });
            }
        });

        this.app.post('/api/admin/mattermost/toggle', async (req, res) => {
            const { id, active } = req.body;
            await this.stateRepo.toggleMattermostConfig(id, active);
            res.json({ success: true });
        });

        this.app.post('/api/admin/mattermost/toggle-youtube', async (req, res) => {
            try {
                const { id, active } = req.body;
                if (id === undefined || active === undefined) return res.status(400).json({ error: 'id and active are required' });
                await this.stateRepo.toggleMattermostYouTubeNotifications(id, Boolean(active));
                res.json({ success: true });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to update Mattermost YouTube setting', details: error.message });
            }
        });

        this.app.post('/api/admin/mattermost/update', async (req, res) => {
            try {
                const { id, label } = req.body;
                if (!id || label === undefined) return res.status(400).json({ error: 'ID and label are required' });
                
                await this.stateRepo.updateMattermostLabel(id, label);
                res.json({ success: true });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to update label', details: error.message });
            }
        });

        this.app.post('/api/admin/discord/test/:guildId', async (req, res) => {
            try {
                const integration = await this.stateRepo.getDiscordIntegration(req.params.guildId);
                if (!integration) return res.status(404).json({ error: 'Discord integration not found' });
                
                Logger.info('Admin Panel', `Sending Discord test notification for guild ${req.params.guildId}`);
                const discordNotifier = (this.mainApp as any).discordNotifier;
                await discordNotifier.sendTestMessage(integration);
                res.json({ success: true });
            } catch (error: any) {
                res.status(500).json({ error: 'Discord test failed', details: error.message });
            }
        });


        // Database Portability APIs
        this.app.get('/api/admin/db/export', async (req, res) => {
            const dbPath = process.env.DATABASE_PATH || './data/streamers.db';
            const { DatabaseSync } = require('node:sqlite');
            const db = new DatabaseSync(dbPath);
            const tables = ['streamer_status', 'notification_log', 'discord_integrations', 'mattermost_configs', 'tracked_entities'];
            const data: any = {};
            for (const table of tables) {
                data[table] = db.prepare(`SELECT * FROM ${table}`).all();
            }
            res.setHeader('Content-Disposition', 'attachment; filename=export.json');
            res.setHeader('Content-Type', 'application/json');
            res.send(JSON.stringify(data, null, 2));
        });

        this.app.post('/api/admin/db/import', async (req, res) => {
            try {
                const data = req.body;
                if (!data || typeof data !== 'object') {
                    return res.status(400).json({ error: 'Invalid JSON body' });
                }
                await this.stateRepo.importData(data);
                res.json({ success: true, message: 'Database import completed successfully' });
            } catch (error: any) {
                Logger.error('DB Import', 'Error:', error);
                res.status(500).json({ error: 'Import failed', details: error.message });
            }
        });

        // Discord OAuth2 Setup Callback
        this.app.get('/api/discord/callback', async (req, res) => {
            const { code, state, error } = req.query as { code?: string, state?: string, error?: string };

            const renderFlow = (title: string, content: string, isError: boolean = false, status = 200) => {
                res.status(status).render('oauth-callback', {
                    title,
                    content,
                    isError,
                    env: this.getEnv(),
                    umamiWebsiteId: this.getUmamiId(),
                });
            };

            if (error === 'access_denied') {
                return renderFlow('❌ Access Denied', 'You declined the authorization request. The bot cannot be set up without the necessary permissions.');
            }

            if (!code) {
                return renderFlow('❌ Setup Error', 'Missing authorization code from Discord. Please try again.', false, 400);
            }

            try {
                const tokenResponse = await axios.post('https://discord.com/api/oauth2/token', 
                    new URLSearchParams({
                        client_id: process.env.DISCORD_CLIENT_ID!,
                        client_secret: process.env.DISCORD_CLIENT_SECRET!,
                        grant_type: 'authorization_code',
                        code: code,
                        redirect_uri: process.env.BASE_URL + '/api/discord/callback',
                    }), 
                    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
                );
    
                const accessToken = tokenResponse.data.access_token;
                
                const guildsResponse = await axios.get('https://discord.com/api/users/@me/guilds', {
                    headers: { Authorization: `Bearer ${accessToken}` }
                });
                
                const guilds = guildsResponse.data;
                
                // We need to find a guild that the USER has MANAGE_GUILD (0x20) 
                // AND the BOT is already invited to.
                let authorizedGuild = null;
                for (const g of guilds) {
                    const hasManageGuild = (g.permissions & 0x20) === 0x20;
                    if (!hasManageGuild) {
                        if (process.env.DEBUG === 'true') {
                            Logger.debug('Discord OAuth', `User lacks MANAGE_GUILD permission for guild ${g.id}; skipping.`);
                        }
                        continue;
                    }
                    
                    try {
                        const discordNotifier = (this.mainApp as any).discordNotifier;
                        await discordNotifier.client.guilds.fetch(g.id);
                        authorizedGuild = g;
                        break;
                    } catch {
                        if (process.env.DEBUG === 'true') {
                            Logger.debug('Discord OAuth', `Bot is not a member of guild ${g.id}; skipping.`);
                        }
                        // Bot not in this guild
                        continue;
                    }
                }
                
                if (!authorizedGuild) {
                    return renderFlow('❌ Setup Failed', 'You do not have "Manage Server" permissions for any of the servers you authorized the bot for.', true, 400);
                }
                
                const guild_id = authorizedGuild.id;
                const discordNotifier = (this.mainApp as any).discordNotifier;
                const channelId = await discordNotifier.createNotificationChannel(guild_id);
                await this.stateRepo.saveDiscordIntegration(guild_id, channelId);
    
                renderFlow('✅ Setup Complete!', 'The announcement channel has been created or linked successfully. You can now close this window or return to the dashboard.');
            } catch (error: any) {
                Logger.error('Discord OAuth', 'Setup error:', error.response?.data || error.message);
                renderFlow('❌ Setup Failed', `An unexpected error occurred: ${error.message}`, true, 500);
            }
        });

        this.app.get('/streamer/:username', async (req, res) => {
            const username = req.params.username.toLowerCase();
            const members = await this.stateRepo.getEntitiesByCategory('member');
            const friends = await this.stateRepo.getEntitiesByCategory('friend');
            const allStreamers = [...members, ...friends].map((u: any) =>
                (u && typeof u === 'object' && u.username) ? String(u.username) : String(u)
            ).filter(Boolean).map(u => u.toLowerCase());

            if (!allStreamers.includes(username)) {
                return res.status(404).render('message', {
                    title: 'Streamer Not Found',
                    description: 'The requested streamer is not part of the Washodo community list.',
                    body: `The requested streamer "${username}" is not part of the Washodo community list.`,
                    env: this.getEnv(),
                    umamiWebsiteId: this.getUmamiId(),
                    bodyAttrs: '',
                });
            }

            try {
                const liveList = await this.twitch.getLiveStreamers([username]);
                const userList = await this.twitch.getUsers([username]);
                const youtubeChannels = (await ytRepo.getChannelsByStreamer(username)).filter((c: any) => c.is_visible);
                const links = await ytRepo.getLinksByStreamer(username);
                const stream = liveList[0];
                const user = userList[0];
                const isLive = !!stream;

                const profilePic = user?.profile_image_url || `https://api.dicebear.com/7.x/bottts/svg?seed=${username}`;
                const thumbnail = stream?.thumbnail_url ? stream.thumbnail_url.replace('{width}', '800').replace('{height}', '450') : '';
                const title = stream?.title || 'Offline';
                const tagline = user?.description || '';
                const twitchUrl = `https://twitch.tv/${username}`;

                let uptimeText = '';
                if (isLive) {
                    const actualStartTime = stream?.started_at || await this.stateRepo.getLiveSince(username);
                    uptimeText = ` (Live for ${this.formatUptime(actualStartTime)})`;
                }

                const html = `
                    <div class="streamer-detail">
                        <div class="detail-header">
                            <img src="${profilePic}" class="detail-profile-pic" alt="${username}'s avatar">
                            <div class="detail-user-info">
                                <div class="detail-username">${username}</div>
                                <div class="detail-status-label ${isLive ? 'live' : 'offline'}">${isLive ? 'LIVE' + uptimeText : 'Offline'}</div>
                            </div>
                        </div>
                        ${isLive ? `<img src="${thumbnail}" class="detail-thumbnail" alt="Live stream thumbnail">` : '<div class="detail-offline-placeholder">Streamer is currently offline</div>'}
                        <div class="detail-body">
                            <div class="detail-title">${title}</div>
                            ${tagline ? `<div class="detail-tagline">${tagline}</div>` : ''}
                            <a href="${twitchUrl}" target="_blank" class="detail-watch-button">Watch on Twitch</a>
                        </div>
                        ${youtubeChannels.length > 0 || links.length > 0 ? `
                        <div class="detail-links">
                            ${youtubeChannels.length > 0 ? `
                                <div class="links-section">
                                    <h3 class="links-title">📺 YouTube Channels</h3>
                                    <div class="links-grid">
                                        ${youtubeChannels.map((ch: any) => `
                                            <a href="${ch.url}" target="_blank" class="link-card">
                                                <div class="link-icon"></div>
                                                <span class="link-name">${ch.channel_name}</span>
                                            </a>
                                        `).join('')}
                                    </div>
                                </div>` : ''}
                            ${links.length > 0 ? `
                                <div class="links-section">
                                    <h3 class="links-title">🔗 Other Links</h3>
                                    <div class="links-grid">
                                        ${links.map((link: any) => `
                                            <a href="${link.url}" target="_blank" class="link-card">
                                                <div class="link-icon">🌐</div>
                                                <span class="link-name">${link.label}</span>
                                            </a>
                                        `).join('')}
                                    </div>
                                </div>` : ''}
                        </div>` : ''}
                        <div class="detail-footer">
                            <a href="/" class="detail-back-link">← Back to all streamers</a>
                        </div>
                    </div>
                `;

                const { stats, updatedNote } = await this.computeStats();
                res.render('streamer-detail', {
                    pageTitle: `${username} | Washodo Stream Status`,
                    description: `${isLive ? 'Live' : 'Offline'} streamer ${username} on Washodo Friends.`,
                    env: this.getEnv(),
                    umamiWebsiteId: this.getUmamiId(),
                    bodyAttrs: ' data-loaded="true" data-route="streamer-detail"',
                    stats,
                    updatedNote,
                    username,
                    profilePic,
                    isLive,
                    uptimeText,
                    thumbnail,
                    streamTitle: title,
                    tagline,
                    twitchUrl,
                    youtubeChannels,
                    links,
                });
            } catch (error) {
                Logger.error('Status Page', `Error rendering status page for ${username}:`, error);
                res.status(500).render('message', {
                    title: 'Internal Server Error',
                    description: 'Something went wrong while rendering this page.',
                    body: 'An unexpected error occurred while loading this streamer.',
                    env: this.getEnv(),
                    umamiWebsiteId: this.getUmamiId(),
                    bodyAttrs: '',
                });
            }
        });

        this.app.get('/', async (req, res) => {
            const members = await this.stateRepo.getEntitiesByCategory('member');
            const friends = await this.stateRepo.getEntitiesByCategory('friend');
            
            const filteredMembers = members.filter(m => m.show_on_page);
            const filteredFriends = friends.filter(f => f.show_on_page);
            
            try {
                const usernames = [...filteredMembers, ...filteredFriends].map(s => s.username);
                const liveList = await this.twitch.getLiveStreamers(usernames);
                const userList = await this.twitch.getUsers(usernames);
                
                const userMap: Record<string, any> = {};
                userList.forEach(u => {
                    userMap[u.login.toLowerCase()] = u;
                });

                const { stats, updatedNote } = await this.computeStats();
                res.render('status', {
                    title: 'Washodo Stream Status | Who\'s Live?',
                    description: 'Track the live status of your favorite Washodo community streamers in one place.',
                    env: this.getEnv(),
                    umamiWebsiteId: this.getUmamiId(),
                    bodyAttrs: ' data-loaded="true" data-route="status"',
                    stats,
                    updatedNote,
                    members: await this.buildCardData(filteredMembers, liveList, userMap),
                    friends: await this.buildCardData(filteredFriends, liveList, userMap),
                });
            } catch (error) {
                Logger.error('Status Page', 'Error rendering status page:', error);
                res.status(500).render('message', {
                    title: 'Internal Server Error',
                    description: 'Failed to fetch streamer status.',
                    body: 'An unexpected error occurred while loading the status page.',
                    env: this.getEnv(),
                    umamiWebsiteId: this.getUmamiId(),
                    bodyAttrs: '',
                });
            }
        });

        this.app.get('/api/discord/invite', (req, res) => {
            try {
                if (!this.mainApp) return res.status(500).json({ error: 'Main app not initialized' });
                const discordNotifier = (this.mainApp as any).discordNotifier;
                res.json({ url: discordNotifier.getInviteUrl() });
            } catch (error: any) {
                Logger.error('Discord Setup', 'Error generating invite link:', error.message);
                res.status(500).json({ error: error.message });
            }
        });

        this.app.get('/api/streamers', async (req, res) => {
            res.json({
                members: await this.stateRepo.getEntitiesByCategory('member'),
                friends: await this.stateRepo.getEntitiesByCategory('friend')
            });
        });

        this.app.get('/api/status/all', async (req, res) => {
            try {
                const members = await this.stateRepo.getEntitiesByCategory('member');
                const friends = await this.stateRepo.getEntitiesByCategory('friend');
                const allStreamers = [...members, ...friends].map((e: any) =>
                    (e && typeof e === 'object' && e.username) ? String(e.username) : String(e)
                ).filter(Boolean);

                const liveList = await this.twitch.getLiveStreamers(allStreamers);
                const liveUsernames = liveList.map(s => String(s.user_login || '').toLowerCase());
                const result: Record<string, any> = {};

                for (const username of allStreamers) {
                    const lowerUser = String(username).toLowerCase();
                    const isLive = liveUsernames.includes(lowerUser);
                    const liveSince = await this.stateRepo.getLiveSince(lowerUser);

                    result[lowerUser] = {
                        isLive: isLive,
                        lastLive: liveSince || (isLive ? new Date().toISOString() : 'Never')
                    };
                }
                res.json(result);
            } catch (error) {
                res.status(500).json({ error: 'Failed to fetch bulk status from Twitch' });
            }
        });

        this.app.get('/api/status/:username', async (req, res) => {
            const username = req.params.username.toLowerCase();
            
            try {
                const liveList = await this.twitch.getLiveStreamers([username]);
                const isLive = liveList.length > 0;
                const liveSince = await this.stateRepo.getLiveSince(username);
                
                res.json({
                    username,
                    isLive: isLive,
                    lastLive: liveSince || (isLive ? new Date().toISOString() : 'Never')
                });
            } catch (error) {
                return res.status(500).json({ error: 'Failed to fetch data from Twitch' });
            }
        });

        // Discord authorization setup page
        this.app.get('/discord-setup', async (req, res) => {
            res.render('discord-setup', {
                env: this.getEnv(),
                umamiWebsiteId: this.getUmamiId(),
                bodyAttrs: '',
            });
        });

        this.app.get('/api/thumbnail/:username', async (req, res) => {
            const username = req.params.username.toLowerCase();
            
            try {
                const isLive = await this.stateRepo.isKnownLive(username);
                
                if (isLive) {
                    const thumbnailUrl = await this.stateRepo.getLastThumbnailUrl(username);
                    if (thumbnailUrl) {
                        // Replace Twitch's placeholders with actual dimensions
                        const targetUrl = thumbnailUrl.replace('{width}', '400').replace('{height}', '225');
                        
                        try {
                            const response = await axios.get(targetUrl, { responseType: 'arraybuffer' });
                            res.setHeader('Content-Type', String(response.headers['content-type'] || 'image/jpeg'));
                            return res.send(response.data);
                        } catch (error) {
                            Logger.error('Thumbnail Proxy', `Error proxying thumbnail for ${username}:`, error);
                            // Fallback to redirect if proxy fails
                            return res.redirect(302, targetUrl);
                        }
                    }
                }
                
                // Offline state: For now, we are disabling the SVG generator and returning a 404 or placeholder
                // as thumbnails are removed from notifications.
                res.status(404).send('Thumbnail not available');
            } catch (error) {
                Logger.error('Thumbnail Proxy', `Error serving thumbnail for ${username}:`, error);
                res.status(500).send('Internal Server Error');
            }
        });

        this.app.get('/api/test-webhook', async (req, res) => {
            const testStreamer = {
                user_name: 'Test Bot',
                user_login: 'testbot',
                game_name: 'Testing',
                title: 'This is a test notification from Washodo Ward!'
            };
        
            try {
                await this.notifier.sendNotification(testStreamer, 'System Test');
                res.json({ message: 'Test notification sent successfully' });
            } catch (error: any) {
                res.status(500).json({ error: 'Failed to send test notification', details: error.message });
            }
        });

        // Browsers request /favicon.ico by default even when the page links an
        // explicit icon; serve the app's actual icon (favicon.png) there.
        this.app.get('/favicon.ico', (req, res) => {
            res.redirect('/favicon.png');
        });

        // Analytics / Network-Impact API (kept in a separate module to keep this file manageable)
        try {
            this.app.use(createAnalyticsRouter({ stateRepo: this.stateRepo, mainApp: this.mainApp, twitch: this.twitch }));
        } catch (error: any) {
            Logger.error('API Server', 'Failed to mount analytics routes:', error);
        }

        this.app.use(express.static('public', {
            // Static assets (css/js/images) are served with ETags and
            // Cache-Control: no-cache, so browsers revalidate on every load:
            // unchanged files get a fast 304, changed files arrive immediately.
            // This removes the need for ?v= cache-busting queries entirely.
            etag: true,
            index: false,
            setHeaders: (res) => {
                res.setHeader('Cache-Control', 'no-cache');
            }
        }));
    }

    public async start() {
        const portNumber = typeof this.port === 'string' ? parseInt(this.port, 10) : this.port;
        this.server = this.app.listen(portNumber, () => {
            Logger.info('API Server', `API Server running on port ${portNumber}`);
        })
        .on('error', (err: any) => {
            if (err.code === 'EADDRINUSE') {
                Logger.error('API Server', `Port ${portNumber} is already in use. Retrying in 1 second...`);
                setTimeout(() => this.start(), 1000);
            } else {
                Logger.error('API Server', 'API Server Error:', err);
                process.exit(1);
            }
        });
    }

    public stop() {
        if (this.server) {
            Logger.info('API Server', 'Closing API Server...');
            return new Promise<void>((resolve) => {
                const timer = setTimeout(() => {
                    Logger.info('API Server', 'Server close timed out, forcing resolve.');
                    resolve();
                }, 2000);

                this.server.close(() => {
                    Logger.info('API Server', 'API Server closed.');
                    clearTimeout(timer);
                    resolve();
                });
            });
        }
        return Promise.resolve();
    }
}
