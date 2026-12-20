import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { TwitchClient } from './clients/twitch.client';
import { WebhookNotifier } from './webhookNotifier';
import { StreamerStateRepository } from './streamerStateRepository';
import { Logger } from './services/logger.service';
import { YouTubeClient } from './clients/youtube.client';
import { enrichDigestRow, YouTubeNotificationService } from './services/youtube.notification.service';
import axios from 'axios';
import cookieParser from 'cookie-parser';
import path from 'path';
import { createAnalyticsRouter } from './routes/analytics.routes';
import { createAssetRouter } from './routes/assets.routes';
import { createWardenRouter } from './routes/warden.routes';
import { createChatRouter } from './routes/chat.routes';
import { fetchLinkMetadata } from './services/link-metadata.service';
import { UMAMI_WEBSITE_ID, UMAMI_SCRIPT_URL } from './services/umami.service';
import { ErrorReporter } from './services/error.reporter';
import { getSupportEmail, getSupportDiscordUrl } from './services/kofiSettings.service';
import { FeedEvent, FeedEventType } from './feedRepository';
import { linkifyMentions } from './utils/feedText';
import { buildFeedRss, RssFeedItem } from './utils/feedRss';
import { createMachineRouter } from './routes/machine.routes';
import { loadJoinConfig, publicJoinConfig } from './utils/joinConfig';
import { JoinService } from './services/join.service';
import { createAuthRouter } from './routes/auth.routes';
import { createAccountRouter } from './routes/account.routes';
import { createOAuthRouter } from './routes/oauth.routes';
import { createNotificationRouter } from './routes/notification.routes';
import { createPostRouter } from './routes/post.routes';
import { createClipsPublicRouter } from './routes/clips.public.routes';
import { createMomentsPublicRouter } from './routes/moments.public.routes';
import { createGrantsRouter } from './routes/grants.routes';
import { GrantRepository } from './repositories/grantRepository';
import { createBillingRouter } from './routes/billing.routes';
import { createScribeRouter } from './routes/scribe.routes';
import { createVodClipsRouter } from './routes/vodclips.routes';
import { createToolsRouter } from './routes/tools.routes';
import { ensureCsrfCookie, sessionMiddleware } from './services/auth.middleware';
import { AuthService } from './services/auth.service';
import { PushService } from './services/push.service';
import { UserRepository } from './repositories/userRepository';
import { PostRepository } from './repositories/postRepository';
import { PostService } from './services/post.service';
import { GrantService } from './services/grant.service';
import { StripeService } from './services/stripe.service';
import { TwitchChatbotService } from './services/twitch-chatbot.service';
import { TwitchClipsService } from './services/twitch-clips.service';
import { discordSetupRedirectUri } from './config/oauth-callbacks';
dotenv.config();

function relativeTime(iso: string): string {
    const diff = Date.now() - new Date(iso).getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    if (days < 30) return `${days}d ago`;
    const months = Math.floor(days / 30);
    if (months < 12) return `${months}mo ago`;
    return `${Math.floor(months / 12)}y ago`;
}

/** 1234 → "1.2K", 3450000 → "3.5M" (used by the digest feed). '' when the stat
 * is missing (unenriched legacy digests) so blank rows don't show "0". */
function compactNumber(n: number | null | undefined): string {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return '';
    const x = Number(n);
    if (x >= 1e6) return `${(x / 1e6).toFixed(x >= 1e7 ? 0 : 1).replace(/\.0$/, '')}M`;
    if (x >= 1e3) return `${(x / 1e3).toFixed(x >= 1e4 ? 0 : 1).replace(/\.0$/, '')}K`;
    return String(x);
}

/** Seconds → "1:02:33" / "4:05" (digest video card duration chip). */
function durationLabel(secs: number | null | undefined): string {
    const s = Number(secs) || 0;
    if (!s) return '';
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (h) return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
    return `${m}:${String(sec).padStart(2, '0')}`;
}

/** ISO date → "7 Dec" (digest video card published date). */
function shortDate(iso: string | null | undefined): string {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

// Short-TTL cache for public-profile YouTube enrichment (description, video
// count, newest upload, latest shorts). Keeps profile renders from hammering the YouTube API.
const ytProfileCache = new Map<string, { at: number, details: any, data: { latest: any, shorts: any[] } }>();

const FEED_TYPES = new Set<FeedEventType>(['twitch_live', 'twitch_offline', 'youtube_live', 'youtube_upload', 'milestone', 'admin_post', 'member_post']);

/** Parse a comma-separated `type=` query param into valid feed event types. */
function parseFeedTypes(raw: string | undefined): FeedEventType[] | undefined {
    if (!raw) return undefined;
    const types = String(raw).split(',').map(s => s.trim()).filter(t => FEED_TYPES.has(t as FeedEventType));
    return types.length ? types as FeedEventType[] : undefined;
}

/** Resolve a Twitch thumbnail template ({width}x{height}) to a fixed card size. */
function twitchThumb(url: string | null | undefined, w = 320, h = 180): string {
    if (!url) return '';
    return String(url).replace(/\{width\}/g, String(w)).replace(/\{height\}/g, String(h));
}

// Go-live feed cards store Twitch's *live-preview* thumbnail URL, which only
// exists while the stream is up — once a streamer goes offline those cards show
// a broken image. When the actor isn't live we swap in their latest VOD
// thumbnail (per-broadcaster cache, ~1h success / 5m negative), falling back to
// the streamer's profile image (never broken).
const vodThumbCache = new Map<string, { at: number, url: string | null }>();
const VOD_THUMB_TTL = 60 * 60 * 1000;
const VOD_THUMB_NEG_TTL = 5 * 60 * 1000;
const LIVE_PREVIEW_RE = /previews-ttv\/live_user_/i;

async function resolveStableThumb(twitch: any, opts: { broadcasterId: string | null, isLive: boolean, stored: string, profilePic: string }): Promise<string> {
    const stored = String(opts.stored || '');
    // Live now (or not a live-preview URL) → keep what we have.
    if (opts.isLive || !LIVE_PREVIEW_RE.test(stored)) return twitchThumb(stored);
    if (opts.broadcasterId) {
        const cached = vodThumbCache.get(opts.broadcasterId);
        const ttl = cached && cached.url ? VOD_THUMB_TTL : VOD_THUMB_NEG_TTL;
        if (cached && Date.now() - cached.at < ttl) {
            if (cached.url) return cached.url;
        } else if (twitch?.getLatestVodThumbnail) {
            const url = await twitch.getLatestVodThumbnail(opts.broadcasterId).catch(() => null) as string | null;
            vodThumbCache.set(opts.broadcasterId, { at: Date.now(), url });
            if (url) return url;
        }
    }
    return opts.profilePic || twitchThumb(stored);
}

/** Backfill broken go-live thumbs on a set of decorated feed items (async). */
async function enrichFeedThumbs(twitch: any, items: any[], deps: { liveLogins: Set<string>, idByLogin: Map<string, string>, profileByLogin: Map<string, string> }): Promise<void> {
    for (const it of items) {
        if (!it || it.type !== 'twitch_live') continue;
        const actor = String(it.actor || '').toLowerCase();
        it.thumb = await resolveStableThumb(twitch, {
            broadcasterId: deps.idByLogin.get(actor) || null,
            isLive: deps.liveLogins.has(actor),
            stored: String(it.payload?.thumbnail || ''),
            profilePic: deps.profileByLogin.get(actor) || String(it.profilePic || ''),
        });
    }
}

/** Live-state + id/profile maps for a set of feed actors (one batched lookup). */
async function buildFeedThumbDeps(twitch: any, usernames: string[]): Promise<{ liveLogins: Set<string>, idByLogin: Map<string, string>, profileByLogin: Map<string, string> }> {
    const liveLogins = new Set<string>();
    const idByLogin = new Map<string, string>();
    const profileByLogin = new Map<string, string>();
    const uniq = [...new Set(usernames.map((s) => String(s).toLowerCase()).filter(Boolean))];
    if (!uniq.length || !twitch) return { liveLogins, idByLogin, profileByLogin };
    const [liveList, userList] = await Promise.all([
        twitch.getLiveStreamers(uniq).catch(() => []),
        twitch.getUsers(uniq).catch(() => []),
    ]);
    for (const s of liveList || []) {
        const login = String(s.user_login || '').toLowerCase();
        if (!login) continue;
        liveLogins.add(login);
        if (s.id) idByLogin.set(login, String(s.id));
        if (s.profile_image_url) profileByLogin.set(login, String(s.profile_image_url));
    }
    for (const u of userList || []) {
        const login = String(u.login || '').toLowerCase();
        if (!login) continue;
        if (u.id) idByLogin.set(login, String(u.id));
        if (u.profile_image_url) profileByLogin.set(login, String(u.profile_image_url));
    }
    return { liveLogins, idByLogin, profileByLogin };
}

/** Date-group label for the feed timeline ("Today" / "Yesterday" / date). */
function dayLabel(occurredAt: string): string {
    const d = new Date(occurredAt);
    const now = new Date();
    const startOfDay = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diffDays = Math.round((startOfDay(now) - startOfDay(d)) / 86400000);
    if (Number.isNaN(d.getTime())) return 'Earlier';
    if (diffDays <= 0) return 'Today';
    if (diffDays === 1) return 'Yesterday';
    return d.toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        year: d.getFullYear() !== now.getFullYear() ? 'numeric' : undefined,
    });
}

/** Shape a raw feed event for templates / the JSON API (relative time + thumbnail + day group). */
function decorateFeedItem(item: FeedEvent, profilePic?: string): any {
    const payload = item.payload || {};
    return {
        id: item.id,
        type: item.type,
        actor: item.actor,
        occurredAt: item.occurredAt,
        relative: relativeTime(item.occurredAt),
        day: dayLabel(item.occurredAt),
        displayName: item.type === 'admin_post' || item.type === 'member_post'
            ? String(payload.author || 'Washodo Ward')
            : String(payload.display_name || payload.channel_name || item.actor),
        profilePic: profilePic || String(payload.profile_image_url || ''),
        // Admin/member-post body with validated @mentions rendered as profile links
        // (safe HTML; the text itself is fully escaped).
        textHtml: item.type === 'admin_post' || item.type === 'member_post'
            ? linkifyMentions(payload.text as string, (payload.mentions as string[]) || [])
            : undefined,
        payload,
        thumb: (item.type === 'twitch_live' || item.type === 'twitch_offline')
            ? twitchThumb(payload.thumbnail as string)
            : String(payload.thumbnail || ''),
        pinned: Number((item as any).pinned) || 0,
    };
}

export class ApiServer {
    private app = express();
    private port = process.env.PORT || 3000;
    private apiKey = process.env.API_KEY;
    private twitch = new TwitchClient({
        clientId: process.env.TWITCH_CLIENT_ID || '',
        clientSecret: process.env.TWITCH_CLIENT_SECRET || '',
    });
    private notifier: WebhookNotifier;
    private stateRepo: StreamerStateRepository;
    private server: any;
    private mainApp: any;
    private joinService: JoinService;

    private WARDEN_ROUTES = {
        'warden-dashboard': '/warden-access',
        'warden-streamers': '/warden/streamers',
        'warden-youtube': '/warden/youtube',
        'warden-discord': '/warden/discord',
        'warden-discord-logs': '/warden/discord-logs',
        'warden-mattermost': '/warden/mattermost',
        'warden-mattermost-logs': '/warden/mattermost-logs',
        'warden-webhooks': '/warden/webhooks',
        'warden-chat-history': '/warden/chat-history',
        'warden-broadcasts': '/warden/broadcasts',
        'warden-feed': '/warden/feed',
        'warden-system': '/warden/system',
        'warden-logs': '/warden/logs',
        'warden-analytics': '/warden/analytics',
        'warden-umami': '/warden/umami',
        'warden-bot': '/warden/bot',
        'warden-users': '/warden/users',
        'warden-posts': '/warden/posts',
        'warden-join': '/warden/join',
        'warden-twitch-logs': '/warden/twitch-logs',
        'warden-llm': '/warden/llm',
        'warden-moderation': '/warden/moderation',
        'warden-moderation-flag': '/warden/moderation/flag/1',
        'warden-recaps': '/warden/recaps',
        'warden-clips': '/warden/clips',
        'warden-vod-clips': '/warden/vod-clips',
        'warden-moment-editor': '/warden/moment-editor',
        'warden-oauth-callbacks': '/warden/oauth-callbacks',
    };

    constructor(stateRepo: StreamerStateRepository, interactiveReceiver?: any, mainApp?: any) {
        this.stateRepo = stateRepo;
        this.notifier = new WebhookNotifier(stateRepo);
        this.mainApp = mainApp;
        this.joinService = new JoinService(stateRepo);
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
        this.app.use(express.json({ verify: (req, _res, buf) => { ((req as any).rawBody = buf); } }));

        // Rehydrate the signed-in user from the `user_session` cookie onto every
        // request (req.user + res.locals.currentUser). Not present during boot
        // when accounts aren't wired yet — guard for it.
        const authService = (this.mainApp as any)?.authService as AuthService | undefined;
        if (authService) {
            this.app.use(sessionMiddleware(authService));
        }
        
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
                // Twitch clip-downloads OAuth callback: Twitch redirects the
                // browser here after consent — the API-key layer must never
                // 401 it (no X-API-KEY from a browser navigation).
                '/api/twitch/clips-callback',
                '/feed',
                '/feed.xml',
                '/privacy',
                '/terms',
                '/about',
                '/pricing',
                '/digest',
                '/api/join/network',
                '/chat',
                '/sitemap.xml',
                '/robots.txt',
                '/llms.txt',
                '/api/webhooks/ko-fi',
                '/hooks/scribe',
                '/moments',
                // user accounts (browser-visited; the API-key layer must never
                // 401 them — session/CSRF guards live inside the routers)
                '/login',
                '/signup',
                '/logout',
                '/verify-email',
                '/account',
                '/clips',
                // Streamer Tools (browser-visited; session + CSRF guards live
                // inside routes/tools.routes.ts)
                '/tools',
            ];

            const PUBLIC_PREFIXES = [
                '/status/',
                '/streamer/',
                '/api/status/',
                '/api/streamers',
                '/api/thumbnail/',
                '/api/analytics',
                '/api/feed',
                '/api/chat',
                '/warden/',
                '/tools/',
                '/moment/',
                '/api/discord/callback',
                '/api/twitch/callback',
                '/api/twitch-chatbot', // browser OAuth start for the Twitch chatbot (no X-API-KEY from the browser)
                '/admin',
                '/api/admin',
                '/css/',
                '/js/',
                '/images/',
                // Same-origin asset proxy (Google Fonts + Phosphor) — browsers
                // on public pages must be able to load it without X-API-KEY.
                '/assets',
                '/reset-password',
                '/api/auth',
                '/api/account',
                '/api/tools',
                '/api/notifications',
                '/api/billing',
                '/api/stripe/webhook',
                '/clip/',
                '/api/clips/',
                '/api/moments/',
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
        const svc = (this.mainApp as any)?.umamiSettingsService;
        return (svc?.getWebsiteId?.() || UMAMI_WEBSITE_ID) as string;
    }

    private getUmamiScriptUrl(): string {
        const svc = (this.mainApp as any)?.umamiSettingsService;
        return (svc?.getScriptUrl?.() || UMAMI_SCRIPT_URL) as string;
    }

    /** Locals shared by every public view that includes partials/head.ejs. */
    private umamiLocals(): { umamiWebsiteId: string, umamiScriptUrl: string, umamiEnv: string, umamiRelease: string } {
        return {
            umamiWebsiteId: this.getUmamiId(),
            umamiScriptUrl: this.getUmamiScriptUrl(),
            // Error-tracking labels: fed to data-environment / data-release on
            // the browser tracker so the Umami Errors tab can be filtered.
            umamiEnv: String(process.env.APP_ENV || '').trim() || 'production',
            umamiRelease: process.env.npm_package_version || 'dev',
        };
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
     * are dropped. Order: Streamers, Twitch, YouTube (subs, views, videos),
     * Discord. Rendering: views/partials/stats-bar.ejs.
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
                { label: 'YouTube Subscribers', metric: 'youtubeSubscribers', display: this.formatNumber(summary.youtubeSubscribers), value: summary.youtubeSubscribers },
                { label: 'YouTube Views', metric: 'youtubeViews', display: this.formatNumber(summary.youtubeViews), value: summary.youtubeViews },
                { label: 'YouTube Videos', metric: 'youtubeVideos', display: this.formatNumber(summary.youtubeVideos), value: summary.youtubeVideos },
                { label: `Discord Members${discordSub}`, metric: 'discordMembers', display: this.formatNumber(summary.discordMembers), value: summary.discordMembers },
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
    private async buildCardData(list: any[], liveList: any[], userMap: Record<string, any>, countVisibleYoutube?: (username: string) => Promise<number>, countVisibleLinks?: (username: string) => Promise<number>): Promise<any[]> {
        return Promise.all((list || []).map(async (s: any) => {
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

            const hasYoutube = countVisibleYoutube ? (await countVisibleYoutube(lowerUser)) > 0 : false;
            const hasLinks = countVisibleLinks ? (await countVisibleLinks(lowerUser)) > 0 : false;

            return {
                username,
                isLive,
                uptimeText,
                profilePic: user?.profile_image_url || `https://api.dicebear.com/7.x/bottts/svg?seed=${username}`,
                thumbnail: stream?.thumbnail_url ? stream.thumbnail_url.replace('{width}', '400').replace('{height}', '225') : '',
                title: stream?.title || '',
                tagline: user?.description || '',
                hasYoutube,
                hasLinks,
            };
        }));
    }

    private setupRoutes(interactiveApp?: express.Application) {
        if (interactiveApp) {
            this.app.use(interactiveApp);
        }

        // Same-origin proxy for Google Fonts + Phosphor icons: the browser only
        // ever fetches our origin, so LAN/dev boxes without public DNS stop
        // logging ERR_NAME_NOT_RESOLVED (the server fetches + caches upstream).
        this.app.use(createAssetRouter());
        // Scribe (clip/VOD cutter worker) webhook receiver — /hooks/scribe.
        // HMAC-verified against SCRIBE_WEBHOOK_SECRET; public by design
        // (Scribe signs its payloads; see src/routes/scribe.routes.ts).
        this.app.use(createScribeRouter({ mainApp: this.mainApp }));
        // Warden "VOD Clips" — internal cut UX over the Scribe worker.
        this.app.use(createVodClipsRouter({ stateRepo: this.stateRepo, twitch: this.twitch, mainApp: this.mainApp }));

        // Streamer Tools — the verified streamer's own panel (session-gated,
        // scoped to their pages; see routes/tools.routes.ts).
        this.app.use(createToolsRouter({ stateRepo: this.stateRepo, twitch: this.twitch, mainApp: this.mainApp }));
        
        // Inject dependencies for API access
        const ytRepo = (this.mainApp as any).ytRepo;

        // Warden admin surface (server-rendered pages + /api/admin/* endpoints)
        // lives in its own router module; the public site and admin stay decoupled.
        this.app.use(createWardenRouter({ stateRepo: this.stateRepo, twitch: this.twitch, mainApp: this.mainApp }));

        // User accounts: sign-up / sign-in / verification / reset + the signed-in
        // account area (CSRF + session guarded inside the routers).
        const authService = (this.mainApp as any)?.authService as AuthService | undefined;
        const pushService = (this.mainApp as any)?.pushService as PushService | undefined;
        const userRepo = (this.mainApp as any)?.userRepo as UserRepository | undefined;
        const postRepo = (this.mainApp as any)?.postRepo as PostRepository | undefined;

        // Machine surfaces (sitemap/robots/llms) — keep server.ts under the size cap.
        this.app.use(createMachineRouter({ stateRepo: this.stateRepo }));
        if (authService) {
            this.app.use(createAuthRouter({
                auth: authService,
                // Ping the join-CTA Mattermost channel for new account signups.
                onSignup: (user) => { this.joinService.postSignup(user.displayName, user.email).catch(() => { /* non-critical */ }); },
            }));
            this.app.use(createOAuthRouter({
                auth: authService,
                onSignup: (user) => { this.joinService.postSignup(user.displayName, user.email).catch(() => { /* non-critical */ }); },
            }));
            if (userRepo) {
                this.app.use(createAccountRouter({
                    auth: authService,
                    userRepo,
                    getTrackedStreamers: () => this.stateRepo.getStreamers(),
                    getVapidPublicKey: () => pushService?.publicKey || '',
                    getTiers: () => (postRepo?.getTiers ? postRepo.getTiers() : []),
                    isBillingEnabled: () => Boolean((this.mainApp as any)?.stripeService?.isConfigured),
                    streamerAccessRepo: (this.mainApp as any)?.streamerAccessRepo,
                }));
            }
            if (userRepo && pushService) {
                this.app.use(createNotificationRouter({ auth: authService, push: pushService, userRepo }));
            }
            if (userRepo && postRepo) {
                const feedRepo = (this.mainApp as any)?.feedRepo;
                this.app.use(createPostRouter({
                    userRepo,
                    postRepo,
                    postService: new PostService(postRepo, feedRepo),
                    interactions: (this.mainApp as any)?.interactionsRepo,
                }));
            }
            const grantService = (this.mainApp as any)?.grantService as GrantService | undefined;
            if (grantService) {
                const grantsRepo = (this.mainApp as any)?.grantRepo as GrantRepository | undefined;
                this.app.use(createGrantsRouter(grantsRepo ? { grants: grantService, grantRepo: grantsRepo } : { grants: grantService }));
                const stripe = (this.mainApp as any)?.stripeService as StripeService | undefined;
                if (userRepo && stripe) {
                    this.app.use(createBillingRouter({ stripe, grants: grantService, userRepo }));
                }
            }
        }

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

        // Discord OAuth2 Setup Callback
        this.app.get('/api/discord/callback', async (req, res) => {
            const { code, state, error } = req.query as { code?: string, state?: string, error?: string };

            const renderFlow = (title: string, content: string, isError: boolean = false, status = 200) => {
                res.status(status).render('oauth-callback', {
                    title,
                    content,
                    isError,
                    env: this.getEnv(),
                    ...this.umamiLocals(),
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
                        redirect_uri: discordSetupRedirectUri(),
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

        // Twitch Chatbot OAuth callback — exchange the authorization code for
        // the dedicated chatbot account's token (chat:read chat:edit) and store
        // it server-side, then tell the chat-runner to reconnect as the bot.
        this.app.get('/api/twitch/callback', async (req, res) => {
            const { code, error } = req.query as { code?: string, error?: string };

            const renderFlow = (title: string, content: string, isError: boolean = false, status = 200) => {
                res.status(status).render('oauth-callback', {
                    title,
                    content,
                    isError,
                    env: this.getEnv(),
                    ...this.umamiLocals(),
                    returnUrl: '/warden/bot',
                    flowLabel: 'Twitch Chatbot',
                });
            };

            if (error === 'access_denied') {
                return renderFlow('❌ Access Denied', 'You declined the authorization request. The chatbot account was not connected.');
            }
            if (!code) {
                return renderFlow('❌ Setup Error', 'Missing authorization code from Twitch. Please try again.', false, 400);
            }

            try {
                const service = new TwitchChatbotService(this.stateRepo);
                const profile = await service.exchangeCode(code);
                // Ask the chat-runner to reconnect with the new identity. The
                // runner may be mid-reconnect itself — 10s timeout + one retry
                // so a busy moment here can't flap the "timeout" warn.
                try {
                    const reload = async () => axios.post(`${process.env.TWITCH_CHAT_RUNNER_URL || 'http://localhost:3002'}/reload`, {}, { timeout: 10000 });
                    try {
                        await reload();
                    } catch {
                        await new Promise((r) => setTimeout(r, 1000));
                        await reload();
                    }
                } catch (e) {
                    Logger.warn('Twitch OAuth', `Chat runner reload after connect failed | Context: ${(e as any)?.message}`);
                }
                renderFlow('✅ Chatbot Connected', `${profile.display_name || profile.login} is now your Twitch chatbot. The chat runner will use this account for chat-back and broadcasts (modded channels only). You can now close this window or return to the dashboard.`);
            } catch (error: any) {
                Logger.error('Twitch OAuth', 'Chatbot setup error:', error.response?.data || error.message);
                renderFlow('❌ Setup Failed', `An unexpected error occurred: ${error.message}`, true, 500);
            }
        });

        // Twitch Clip-Downloads OAuth callback — same exchange, but for the
        // clips:edit consent that powers official clip-download URLs (the
        // reliable no-browser path on editor channels). Stored as bot_settings
        // twitch_clips_token; a separate redirect URI from the chat bot so the
        // two accounts can differ.
        this.app.get('/api/twitch/clips-callback', async (req, res) => {
            const { code, error, error_description } = req.query as { code?: string, error?: string, error_description?: string };

            const renderFlow = (title: string, content: string, isError: boolean = false, status = 200) => {
                res.status(status).render('oauth-callback', {
                    title,
                    content,
                    isError,
                    env: this.getEnv(),
                    ...this.umamiLocals(),
                    returnUrl: '/warden/clips',
                    flowLabel: 'Twitch Clips',
                });
            };

            if (error && error !== 'access_denied') {
                const detail = error_description ? ` — ${String(error_description).slice(0, 400)}` : '';
                const redirectUri = new TwitchClipsService(this.stateRepo).redirectUri;
                return renderFlow('❌ Setup Error', `Twitch rejected the authorization (${String(error)})${detail}.<br><br>Most likely the redirect URI <code>${redirectUri}</code> is not registered — add it in the <strong>Twitch Developer Console → your app → OAuth → Redirect URLs</strong>, and make sure <code>BASE_URL</code> is the public https:// URL.`, true, 400);
            }
            if (error === 'access_denied') {
                return renderFlow('❌ Access Denied', 'You declined the authorization request. No clip-download token was stored.');
            }
            if (!code) {
                return renderFlow('❌ Setup Error', 'Missing authorization code from Twitch. Please try again.', false, 400);
            }

            try {
                const service = new TwitchClipsService(this.stateRepo);
                const profile = await service.exchangeCode(code);
                renderFlow('✅ Clip Downloads Connected', `${profile.display_name || profile.login} is now authorized for official clip downloads (clips:edit). On channels where that account is an editor, captions can grab the real MP4 — Warden → Clips shows exactly which channels qualify. You can close this window.`);
            } catch (error: any) {
                Logger.error('Twitch OAuth', 'Clip-download setup error:', error.response?.data || error.message);
                renderFlow('❌ Setup Failed', `An unexpected error occurred: ${error.message}`, true, 500);
            }
        });

        this.app.get('/streamer/:username', async (req, res) => {
            const username = req.params.username.toLowerCase();
            const members = await this.stateRepo.getEntitiesByCategory('member');
            const friends = await this.stateRepo.getEntitiesByCategory('friend');
            const alwaysOn = await this.stateRepo.getEntitiesByCategory('247');
            const allStreamers = [...members, ...friends, ...alwaysOn].map((u: any) =>
                (u && typeof u === 'object' && u.username) ? String(u.username) : String(u)
            ).filter(Boolean).map(u => u.toLowerCase());

            if (!allStreamers.includes(username)) {
                return res.status(404).render('message', {
                    title: 'Streamer Not Found',
                    description: 'The requested streamer is not part of the Washodo community list.',
                    body: `The requested streamer "${username}" is not part of the Washodo community list.`,
                    env: this.getEnv(),
                    ...this.umamiLocals(),
                    bodyAttrs: '',
                });
            }

            try {
                const liveList = await this.twitch.getLiveStreamers([username]);
                const userList = await this.twitch.getUsers([username]);
                // Visible channels + subscriber counts from the reach-metrics cache.
                const metrics = await this.stateRepo.getReachMetrics();
                const metricBySource: Record<string, any> = {};
                for (const m of metrics || []) metricBySource[String(m.source)] = m;
                const youtubeChannels = (await ytRepo.getChannelsByStreamer(username))
                    .filter((c: any) => c.is_visible)
                    .map((ch: any) => ({
                        ...ch,
                        subscriberCount: metricBySource[`youtube:${ch.channel_id}`] ? Number(metricBySource[`youtube:${ch.channel_id}`].value) || 0 : 0,
                        viewCount: metricBySource[`youtube:${ch.channel_id}:views`] ? Number(metricBySource[`youtube:${ch.channel_id}:views`].value) || 0 : 0,
                        videoCount: metricBySource[`youtube:${ch.channel_id}:videos`] ? Number(metricBySource[`youtube:${ch.channel_id}:videos`].value) || 0 : 0,
                    }));
                const links = await ytRepo.getLinksByStreamer(username);

                // Link preview metadata: display host, and refresh stale cache in
                // the background (never blocks the page).
                (links || []).forEach((l: any) => {
                    try { l.host = new URL(l.url).hostname; } catch { l.host = l.url; }
                    const fresh = l.fetched_at && (Date.now() - new Date(l.fetched_at).getTime()) < 24 * 60 * 60 * 1000;
                    if (!fresh) {
                        void fetchLinkMetadata(l.url)
                            .then((meta) => { if (meta) return ytRepo.updateLinkMetadata(l.id, { title: meta.title, description: meta.description, icon_url: meta.iconUrl, image_url: meta.imageUrl }); })
                            .catch(() => { /* keep previous metadata */ });
                    }
                });

                const twitchFollowers = metricBySource[`twitch:${username}`] ? Number(metricBySource[`twitch:${username}`].value) || 0 : 0;
                // Baseline from the reach-metrics cache. Recomputed after the
                // live-API enrichment below so the pill matches the card: the
                // youtube: metric rows can be missing/stale on a fresh deploy,
                // which made the pill render 0 (hidden) while the card showed
                // the real count.
                let youtubeSubscribers = (youtubeChannels || []).reduce((sum: number, ch: any) => sum + (Number(ch.subscriberCount) || 0), 0);
                let youtubeViews = (youtubeChannels || []).reduce((sum: number, ch: any) => sum + (Number(ch.viewCount) || 0), 0);

                // Enrich with live YouTube API data (about/description, video
                // count, newest upload). Best-effort: failures keep what we have.
                const ytClient = (this.mainApp as any)?.ytNotificationService?.ytClient || null;
                if (ytClient) {
                    await Promise.all((youtubeChannels || []).map(async (ch: any) => {
                        try {
                            let cached = ytProfileCache.get(ch.channel_id);
                            if (!cached || Date.now() - cached.at > 10 * 60 * 1000) {
                                const details = await ytClient.fetchChannelDetails(ch.channel_id);
                                const data = details.uploadsPlaylistId
                                    ? await ytClient.getLatestVideoAndShorts(details.uploadsPlaylistId, ch.url)
                                    : { latest: null, shorts: [] };
                                cached = { at: Date.now(), details, data };
                                ytProfileCache.set(ch.channel_id, cached);
                                if (ytProfileCache.size > 100) ytProfileCache.clear();
                            }
                            ch.description = cached.details.description || '';
                            ch.videoCount = cached.details.videoCount || 0;
                            ch.viewCount = cached.details.viewCount || 0;
                            ch.subscriberCount = cached.details.subscriberCount || 0;
                            ch.latestVideo = cached.data.latest;
                            ch.shorts = cached.data.shorts || [];
                            const stamp = (v: any) => {
                                if (v?.publishedAt) {
                                    v.publishedLabel = new Date(v.publishedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
                                    v.publishedRelative = relativeTime(v.publishedAt);
                                }
                                v.viewsLabel = Number(v?.viewCount) > 0
                                    ? new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(Number(v.viewCount))
                                    : '';
                            };
                            stamp(ch.latestVideo);
                            for (const s of ch.shorts) stamp(s);
                        } catch { /* keep static data */ }
                    }));
                }

                // Prefer the live subscriber counts the enrichment just wrote
                // into each channel; keep the metrics-cache baseline only when
                // the API returned nothing usable. Same for the views aggregate.
                {
                    const ytSubLive = (youtubeChannels || []).reduce((sum: number, ch: any) => sum + (Number(ch.subscriberCount) || 0), 0);
                    if (ytSubLive > 0) youtubeSubscribers = ytSubLive;
                    const ytViewsLive = (youtubeChannels || []).reduce((sum: number, ch: any) => sum + (Number(ch.viewCount) || 0), 0);
                    if (ytViewsLive > 0) youtubeViews = ytViewsLive;
                }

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

                const { stats, updatedNote } = await this.computeStats();
                const sameAs: string[] = [twitchUrl, ...(youtubeChannels || []).map((c: any) => String(c?.url || '')).filter(Boolean)];
                const jsonLdPerson = JSON.stringify({
                    '@context': 'https://schema.org',
                    '@type': 'Person',
                    name: String(username),
                    url: `${process.env.BASE_URL || 'https://friends.washodo.tv'}/streamer/${encodeURIComponent(String(username).toLowerCase())}`,
                    image: profilePic && String(profilePic).startsWith('http') ? profilePic : undefined,
                    sameAs,
                }).replace(/</g, '\\u003c');

                // Signed-in follow state for the follow/unfollow button.
                const detailViewer = (req as any).user;
                let isFollowing = false;
                if (detailViewer) {
                    const detailRepo = (this.mainApp as any)?.userRepo;
                    isFollowing = Boolean(detailRepo?.hasFollow?.(detailViewer.id, username));
                }
                const csrfDetail = ensureCsrfCookie(req, res);

                // Their saved clips + published moments for the profile section,
                // plus counts so the "see all" links show the real totals.
                const lib = (this.mainApp as any)?.llmRepo;
                const profileClips = ((lib?.listClips?.({ limit: 6, savedOnly: true, visibleOnly: true, channel: username }) || []) as Array<Record<string, any>>).map((c: any) => ({
                    id: String(c.clip_id || ''),
                    title: String(c.title || '(untitled clip)').slice(0, 90),
                    thumbnail: String(c.thumbnail || ''),
                    permalink: `${String(process.env.BASE_URL || 'https://friends.washodo.tv').replace(/\/+$/, '')}/clip/${encodeURIComponent(String(c.clip_id || ''))}`,
                }));
                const profileMoments = ((lib?.listPublicMoments?.(8) || []) as Array<Record<string, any>>)
                    .filter((x: any) => String(x.channel || '').toLowerCase() === String(username).toLowerCase())
                    .slice(0, 6)
                    .map((x: any) => ({
                        id: String(x.id || ''),
                        title: String(x.title || 'a moment').slice(0, 90),
                        poster_url: String(x.poster_url || ''),
                        url: `/moment/${encodeURIComponent(String(x.id || ''))}`,
                    }));
                const profileClipCount = ((lib?.listClips?.({ limit: 300, savedOnly: true, visibleOnly: true, channel: username }) || []) as Array<Record<string, any>>).length;
                const profileMomentCount = ((lib?.listPublicMoments?.(200) || []) as Array<Record<string, any>>)
                    .filter((x: any) => String(x.channel || '').toLowerCase() === String(username).toLowerCase()).length;

                // Creator tools CTA: the signed-in visitor either OWNS this page
                // (→ /tools) or can claim it (they have a linked Twitch identity —
                // the actual eligibility check runs on /tools). Everything else stays quiet.
                const detailAccess = (this.mainApp as any)?.streamerAccessRepo;
                let creatorCta: { owned: boolean; canClaim: boolean } = { owned: false, canClaim: false };
                if (detailViewer && detailAccess) {
                    creatorCta.owned = Boolean(detailAccess.isVerified?.(detailViewer.id, username));
                    if (!creatorCta.owned) {
                        const dRepo = (this.mainApp as any)?.userRepo;
                        const twitchId = (dRepo?.getOAuthIdentitiesForUser?.(detailViewer.id) || []).find((i: any) => i.provider === 'twitch');
                        creatorCta.canClaim = Boolean(twitchId);
                    }
                }

                res.render('streamer-detail', {
                    pageTitle: `${username} | Washodo Stream Status`,
                    description: `${isLive ? 'Live' : 'Offline'} streamer ${username} on Washodo Friends.`,
                    env: this.getEnv(),
                    ...this.umamiLocals(),
                    bodyAttrs: ' data-loaded="true" data-route="streamer-detail"',
                    jsonLdPerson,
                    isFollowing,
                    csrf: csrfDetail,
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
                    twitchFollowers,
                    youtubeSubscribers,
                    youtubeViews,
                    youtubeChannels,
                    links,
                    profileClips,
                    profileMoments,
                    profileClipCount,
                    profileMomentCount,
                    creatorCta,
                });
            } catch (error) {
                Logger.error('Status Page', `Error rendering status page for ${username}:`, error);
                res.status(500).render('message', {
                    title: 'Internal Server Error',
                    description: 'Something went wrong while rendering this page.',
                    body: 'An unexpected error occurred while loading this streamer.',
                    env: this.getEnv(),
                    ...this.umamiLocals(),
                    bodyAttrs: '',
                });
            }
        });

        this.app.get('/', async (req, res) => {
            const members = await this.stateRepo.getEntitiesByCategory('member');
            const friends = await this.stateRepo.getEntitiesByCategory('friend');
            const alwaysOn = await this.stateRepo.getEntitiesByCategory('247');
            
            const filteredMembers = members.filter(m => m.show_on_page);
            const filteredFriends = friends.filter(f => f.show_on_page);
            const filteredAlwaysOn = alwaysOn.filter(a => a.show_on_page);

            // Homepage CTA icons: count a streamer's visible YouTube channels and links.
            const countVisibleYoutube = async (lowerUser: string): Promise<number> => {
                try {
                    const channels = await ytRepo.getChannelsByStreamer(lowerUser);
                    return (channels || []).filter((c: any) => c.is_visible).length;
                } catch { return 0; }
            };
            const countVisibleLinks = async (lowerUser: string): Promise<number> => {
                try {
                    const links = await ytRepo.getLinksByStreamer(lowerUser);
                    return (links || []).length;
                } catch { return 0; }
            };
            
            try {
                const usernames = [...filteredMembers, ...filteredFriends, ...filteredAlwaysOn].map(s => s.username);
                const liveList = await this.twitch.getLiveStreamers(usernames);
                const userList = await this.twitch.getUsers(usernames);
                
                const userMap: Record<string, any> = {};
                userList.forEach(u => {
                    userMap[u.login.toLowerCase()] = u;
                });

                // Latest delivered digest → homepage strip card (3 recent thumbs).
                // Before the first digest ever runs, fall back to the queued
                // upcoming items so the card always has something to show.
                let latestDigest: any[] = [];
                let latestDigestQueued = false;
                try {
                    const last = await (this.mainApp as any)?.ytRepo?.getLastDigest?.().catch(() => null);
                    let source: any[] | null = (last && last.items?.length) ? last.items : null;
                    if (!source) {
                        latestDigestQueued = true;
                        source = (await (this.mainApp as any)?.ytNotificationService?.buildDigestPayload?.().catch(() => [])) || [];
                    }
                    if (source?.length) {
                        latestDigest = source.slice(0, 3).map((i: any) => ({
                            url: i.url || '#',
                            thumbnail: i.thumbnail || '',
                            channel_name: i.channel_name || '',
                            title: i.title || '',
                        }));
                    }
                } catch { /* non-critical */ }

                const { stats, updatedNote } = await this.computeStats();

                // Signed-in follow state for the grid chips (fol/status).
                const viewer = (req as any).user;
                const followedSet = new Set<string>();
                const csrfStatus = ensureCsrfCookie(req, res);
                const viewerRepo = (this.mainApp as any)?.userRepo;
                if (viewer && viewerRepo?.getFollowsForUser) {
                    try {
                        for (const f of viewerRepo.getFollowsForUser(viewer.id)) followedSet.add(String(f.streamer).toLowerCase());
                    } catch { /* best-effort */ }
                }
                const withFollow = (cards: any[]): any[] => (cards || []).map((c: any) => ({
                    ...c,
                    isFollowing: followedSet.has(String(c.username || '').toLowerCase()),
                    canFollow: Boolean(viewer),
                    csrf: csrfStatus,
                }));
                const membersCards = withFollow(await this.buildCardData(filteredMembers, liveList, userMap, countVisibleYoutube, countVisibleLinks));
                const friendsCards = withFollow(await this.buildCardData(filteredFriends, liveList, userMap, countVisibleYoutube, countVisibleLinks));
                const alwaysOnCards = withFollow(await this.buildCardData(filteredAlwaysOn, liveList, userMap, countVisibleYoutube, countVisibleLinks));

                res.render('status', {
                    title: 'Washodo Stream Status | Who\'s Live?',
                    description: 'Track the live status of your favorite Washodo community streamers in one place.',
                    env: this.getEnv(),
                    ...this.umamiLocals(),
                    bodyAttrs: ' data-loaded="true" data-route="status"',
                    stats,
                    updatedNote,
                    latestDigest,
                    latestDigestQueued,
                    members: membersCards,
                    friends: friendsCards,
                    alwaysOn: alwaysOnCards,
                    join: publicJoinConfig(await loadJoinConfig(this.stateRepo)),
                });
            } catch (error) {
                Logger.error('Status Page', 'Error rendering status page:', error);
                res.status(500).render('message', {
                    title: 'Internal Server Error',
                    description: 'Failed to fetch streamer status.',
                    body: 'An unexpected error occurred while loading the status page.',
                    env: this.getEnv(),
                    ...this.umamiLocals(),
                    bodyAttrs: '',
                });
            }
        });

        // Public email sign-up for the homepage "build your own network" CTA.
        // Validates, stores the lead, then pings the configured Mattermost
        // channel (fire-and-forget — a slow MM target never blocks the visitor).
        this.app.post('/api/join/network', async (req, res) => {
            try {
                // Behind a proxy req.ip is the proxy's address — prefer the
                // first X-Forwarded-For entry so rate limiting buckets the
                // actual visitor, not the whole site.
                const xff = req.headers['x-forwarded-for'];
                const forwarded = typeof xff === 'string' ? (xff.split(',')[0] || '').trim() : '';
                const clientIp = forwarded || req.ip || req.socket?.remoteAddress || '';
                const result = await this.joinService.submit({ email: req.body?.email, ip: clientIp });
                res.status(result.ok ? 200 : 400).json(result);
            } catch (error: any) {
                Logger.error('Join', `Error handling join request: ${error.message}`);
                res.status(500).json({ ok: false, error: 'Something went wrong — please try again.' });
            }
        });

        // Community activity feed ("For You"): a live-now strip + a chronological
        // timeline of streamer activity (go-live, uploads, milestones).
        this.app.get('/feed', async (req, res) => {
            try {
                const members = await this.stateRepo.getEntitiesByCategory('member');
                const friends = await this.stateRepo.getEntitiesByCategory('friend');
                const alwaysOn = await this.stateRepo.getEntitiesByCategory('247');
                const shown = [...members, ...friends, ...alwaysOn].filter((s: any) => s.show_on_page);
                const usernames = [...new Set(shown.map((s: any) => String(s.username).toLowerCase()).filter(Boolean))];

                const [liveList, userList] = await Promise.all([
                    this.twitch.getLiveStreamers(usernames),
                    this.twitch.getUsers(usernames),
                ]);

                const userMap: Record<string, string> = {};
                for (const u of userList) userMap[String(u.login || '').toLowerCase()] = u.profile_image_url || '';
                for (const s of liveList) userMap[String(s.user_login || '').toLowerCase()] = s.profile_image_url || '';

                const profilePic = (actor: string) =>
                    userMap[String(actor).toLowerCase()] || `https://api.dicebear.com/7.x/bottts/svg?seed=${encodeURIComponent(actor)}`;

                // A shareable ?type= / ?actor= filter renders server-side too, so
                // a deep link never flashes the unfiltered feed before the JS runs.
                const activeFilter = parseFeedTypes(typeof req.query.type === 'string' ? req.query.type : undefined);
                const activeActors = typeof req.query.actor === 'string'
                    ? req.query.actor.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
                    : undefined;

                const feedRepo = (this.mainApp as any)?.feedRepo;
                const { items, nextBefore } = feedRepo?.getFeed
                    ? await feedRepo.getFeed({ limit: 30, types: activeFilter, actors: activeActors })
                    : { items: [], nextBefore: null };

                const decorated = (items as FeedEvent[]).map((raw: any) => decorateFeedItem(raw, profilePic(raw.actor)));
                // Go-live cards use Twitch's live-preview thumb, which dies when the
                // stream ends — swap in the VOD/profile image for offline actors.
                const liveLogins = new Set((liveList || []).map((s: any) => String(s.user_login || '').toLowerCase()).filter(Boolean));
                const idByLogin = new Map<string, string>();
                const profileByLogin = new Map<string, string>();
                for (const u of [...(userList || []), ...(liveList || [])]) {
                    const login = String(u?.login || u?.user_login || '').toLowerCase();
                    if (!login) continue;
                    if (u?.id || u?.user_id) idByLogin.set(login, String(u.id || u.user_id));
                    if (u?.profile_image_url) profileByLogin.set(login, String(u.profile_image_url));
                }
                await enrichFeedThumbs(this.twitch, decorated, { liveLogins, idByLogin, profileByLogin });

                // Date-group the timeline ("Today" / "Yesterday" / date).
                const groups: { label: string, items: any[] }[] = [];
                for (const item of decorated) {
                    const label = dayLabel(item.occurredAt);
                    const last = groups[groups.length - 1];
                    if (last && last.label === label) last.items.push(item);
                    else groups.push({ label, items: [item] });
                }

                // Pinned admin + member posts always sit above the timeline.
                let pinnedItems: any[] = [];
                if (feedRepo?.getFeed) {
                    const pinned = await feedRepo.getFeed({ types: ['admin_post', 'member_post'], pinnedOnly: true, limit: 10 });
                    const pinnedDec = pinned.items.map((raw: any) => decorateFeedItem(raw, profilePic(raw.actor)));
                    await enrichFeedThumbs(this.twitch, pinnedDec, { liveLogins, idByLogin, profileByLogin });
                    pinnedItems = pinnedDec;
                }

                // Active community broadcasts (configured on /warden/broadcasts)
                // surface as a "Community" strip under the live-now row.
                let community: { text: string }[] = [];
                try {
                    const anns = await this.stateRepo.getAnnouncements();
                    community = (anns || []).filter((a: any) => a.is_active).map((a: any) => ({ text: String(a.text || '') }));
                } catch { community = []; }

                const liveNow = liveList.map((s: any) => ({
                    user_login: s.user_login,
                    displayName: s.displayName || s.user_login,
                    title: s.title || 'Live now',
                    profile_image_url: s.profile_image_url || '',
                    thumb: twitchThumb(s.thumbnail_url),
                }));

                // Posting state for the signed-in composer (tier + daily limit).
                let postState: { signedIn: boolean; tier?: string; dailyLimit?: number; usedToday?: number; remaining?: number } = { signedIn: false };
                const currentUser = (req as any).user;
                if (currentUser) {
                    try {
                        const postRepo = (this.mainApp as any)?.postRepo;
                        if (postRepo?.getTier) {
                            const tier = postRepo.getTier(currentUser.tier) || postRepo.getTier('free');
                            const dailyLimit = tier?.daily_post_limit || 0;
                            const usedToday = dailyLimit > 0 ? postRepo.countLivePostsOnDay(currentUser.id, new Date().toISOString().slice(0, 10)) : 0;
                            postState = {
                                signedIn: true,
                                tier: tier?.slug || 'free',
                                dailyLimit,
                                usedToday,
                                remaining: Math.max(0, dailyLimit - usedToday),
                            };
                        }
                    } catch { /* composer state is best-effort */ }
                }

                // Ensure the CSRF cookie so the signed-in composer can submit.
                const csrf = ensureCsrfCookie(req, res);

                // Today's member-digest bucket for the "From the community" section.
                let digestPosts: Array<{ id: number; author: string; body: string; url: string }> = [];
                try {
                    const postRepo = (this.mainApp as any)?.postRepo;
                    digestPosts = postRepo?.getDigestPostsForDate
                        ? await postRepo.getDigestPostsForDate(new Date().toISOString().slice(0, 10))
                        : [];
                } catch { digestPosts = []; }

                // Free-tier interactions for member posts (reactions + comments),
                // attached to the rendered cards so they render in place.
                try {
                    const interactionsRepo = (this.mainApp as any)?.interactionsRepo;
                    const viewerId = currentUser ? (currentUser as any).id : undefined;
                    const postItems = [...groups.flatMap((g) => g.items), ...pinnedItems]
                        .filter((it) => it.type === 'member_post' && Number((it.payload as any)?.post_id) > 0);
                    const postIds = postItems.map((it) => Number((it.payload as any).post_id));
                    if (interactionsRepo && postIds.length) {
                        const summaries = await interactionsRepo.getInteractionSummaries(postIds);
                        for (const it of postItems) {
                            const pid = Number((it.payload as any).post_id);
                            const s = summaries.get(pid);
                            if (s) { it.reactions = s.reactions; it.commentCount = s.commentCount; }
                            it.myReactions = viewerId && typeof viewerId === 'number' ? await interactionsRepo.getUserReactions(pid, viewerId) : [];
                        }
                    }
                } catch { /* interaction enrichment is best-effort */ }

                res.render('feed', {
                    title: 'For You | Washodo Activity Feed',
                    description: 'See what the Washodo community has been up to — streams, uploads, and milestones in one feed.',
                    env: this.getEnv(),
                    ...this.umamiLocals(),
                    bodyAttrs: ' data-loaded="true" data-route="feed"',
                    activeNav: 'feed',
                    activeFilter: activeFilter?.join(',') || '',
                    activeActor: activeActors?.join(',') || '',
                    feedAvatars: userMap,
                    pinnedItems,
                    community,
                    liveNow,
                    groups,
                    nextBefore,
                    postState,
                    csrf,
                    digestPosts,
                });
            } catch (error) {
                Logger.error('Feed Page', 'Error rendering feed page:', error);
                res.status(500).render('message', {
                    title: 'Internal Server Error',
                    description: 'Failed to load the activity feed.',
                    body: 'An unexpected error occurred while loading the feed.',
                    env: this.getEnv(),
                    ...this.umamiLocals(),
                    bodyAttrs: '',
                });
            }
        });

        // JSON feed endpoint: cursor-paginated, filterable, used by the client
        // for "Load more" and the auto-refresh poll. With ?live=1 it also
        // returns the current live-now strip so the page can refresh it.
        this.app.get('/api/feed', async (req, res) => {
            try {
                const feedRepo = (this.mainApp as any)?.feedRepo;
                if (!feedRepo?.getFeed) {
                    return res.json({ items: [], nextBefore: null });
                }
                const limit = Math.min(Math.max(1, Number(req.query.limit) || 50), 100);
                const beforeId = req.query.before ? Number(req.query.before) : undefined;
                const types = parseFeedTypes(typeof req.query.type === 'string' ? req.query.type : undefined);
                const actors = typeof req.query.actor === 'string'
                    ? req.query.actor.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
                    : undefined;

                const { items, nextBefore } = await feedRepo.getFeed({ limit, beforeId, types, actors });

                const decorated = (items as FeedEvent[]).map((i) => decorateFeedItem(i));
                const liveActors = decorated.filter((d: any) => d.type === 'twitch_live').map((d: any) => d.actor);
                if (liveActors.length) {
                    await enrichFeedThumbs(this.twitch, decorated, await buildFeedThumbDeps(this.twitch, liveActors));
                }

                const payload: any = { items: decorated, nextBefore };
                if (req.query.live === '1') {
                    try {
                        const members = await this.stateRepo.getEntitiesByCategory('member');
                        const friends = await this.stateRepo.getEntitiesByCategory('friend');
                        const alwaysOn = await this.stateRepo.getEntitiesByCategory('247');
                        const shown = [...members, ...friends, ...alwaysOn].filter((s: any) => s.show_on_page);
                        const usernames = [...new Set(shown.map((s: any) => String(s.username).toLowerCase()).filter(Boolean))];
                        const liveList = await this.twitch.getLiveStreamers(usernames);
                        payload.liveNow = liveList.map((s: any) => ({
                            user_login: s.user_login,
                            displayName: s.displayName || s.user_login,
                            title: s.title || 'Live now',
                            profile_image_url: s.profile_image_url || '',
                            thumb: twitchThumb(s.thumbnail_url),
                        }));
                    } catch {
                        payload.liveNow = [];
                    }
                }
                res.json(payload);
            } catch (error: any) {
                Logger.error('Feed API', `Error serving /api/feed. | Context: ${error?.message}`, error);
                res.status(500).json({ error: 'Failed to load feed' });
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

        // RSS 2.0 mirror of the activity feed (no auth; RSS readers only).
        this.app.get('/feed.xml', async (req, res) => {
            try {
                const feedRepo = (this.mainApp as any)?.feedRepo;
                const { items } = feedRepo?.getFeed ? await feedRepo.getFeed({
                    limit: 30,
                    types: parseFeedTypes(typeof req.query.type === 'string' ? req.query.type : undefined),
                    actors: typeof req.query.actor === 'string'
                        ? req.query.actor.split(',').map((s: string) => s.trim().toLowerCase()).filter(Boolean)
                        : undefined,
                }) : { items: [] };
                const base = process.env.BASE_URL || 'https://friends.washodo.tv';

                const decorated = (items as FeedEvent[]).map((it: any) => decorateFeedItem(it));
                const liveActors = decorated.filter((d: any) => d.type === 'twitch_live').map((d: any) => d.actor);
                if (liveActors.length) {
                    await enrichFeedThumbs(this.twitch, decorated, await buildFeedThumbDeps(this.twitch, liveActors));
                }

                const rssItems: RssFeedItem[] = decorated.map((it: any) => {
                    const p = it.payload || {};
                    const actor = it.actor;
                    let title: string;
                    let link: string;
                    let desc = '';
                    let thumb = '';
                    switch (it.type) {
                        case 'twitch_live':
                            title = `${actor} is live on Twitch`;
                            link = `https://twitch.tv/${actor}`;
                            desc = [String(p.title || ''), p.game ? `Playing ${p.game}` : '', Number(p.viewer_count) > 0 ? `${Number(p.viewer_count)} viewers` : ''].filter(Boolean).join(' · ');
                            thumb = String(it.thumb || '');
                            break;
                        case 'twitch_offline':
                            title = `${actor} ended their stream`;
                            link = `${base}/streamer/${actor}`;
                            desc = Number(p.duration_seconds) ? `Streamed for ${Math.floor(Number(p.duration_seconds) / 3600)}h ${Math.floor((Number(p.duration_seconds) % 3600) / 60)}m` : '';
                            break;
                        case 'youtube_live':
                        case 'youtube_upload':
                            title = `${actor} ${p.is_live ? 'went live' : 'posted'} on YouTube: ${String(p.title || '')}`;
                            link = String(p.url || `${base}/streamer/${actor}`);
                            desc = [String(p.channel_name || ''), p.is_short ? 'Short' : '', Number(p.view_count) > 0 ? `${Number(p.view_count)} views` : ''].filter(Boolean).join(' · ');
                            thumb = String(p.thumbnail || '');
                            break;
                        case 'milestone':
                            title = `${actor} reached ${Number(p.value || 0).toLocaleString()} ${p.source === 'youtube' ? 'YouTube subscribers' : 'Twitch followers'}`;
                            link = `${base}/streamer/${actor}`;
                            desc = '';
                            break;
                        case 'admin_post':
                        case 'member_post':
                            title = `${p.author || (it.type === 'admin_post' ? 'Washodo Ward' : 'Community member')}: ${String(p.text || '').slice(0, 140)}`;
                            link = String(p.url || `${base}/feed`);
                            desc = '';
                            break;
                        default:
                            title = `${actor}: ${it.type}`;
                            link = `${base}/feed`;
                    }
                    const item: RssFeedItem = { title, link, description: desc, pubDate: it.occurredAt, guid: String(it.id), category: it.type };
                    if (thumb) item.mediaThumbnail = thumb;
                    return item;
                });

                res.setHeader('Content-Type', 'application/rss+xml; charset=utf-8');
                res.send(buildFeedRss({
                    title: 'Washodo Friends — Activity Feed',
                    link: `${base}/feed`,
                    description: 'Streams, uploads, and milestones from the Washodo community.',
                    lastBuildDate: new Date().toISOString(),
                    ttl: 30,
                    items: rssItems,
                }));
            } catch (error: any) {
                Logger.error('Feed RSS', `Error serving /feed.xml. | Context: ${error?.message}`, error);
                res.status(500).send('Failed to generate feed');
            }
        });

        // ---- machine surfaces extracted to routes/machine.routes.ts ----
        // (sitemap.xml / robots.txt / llms.txt mount in setupRoutes)

        // Public pricing / features matrix. Numbers come straight from the DB
        // (tiers table) so the page can never drift from real limits.
        this.app.get('/pricing', async (req, res) => {
            const postRepo = (this.mainApp as any)?.postRepo;
            const tiers = (postRepo?.getTiers ? postRepo.getTiers() : []) as Array<{
                slug: string; name: string; price_cents: number; daily_post_limit: number; pin_eligible: number;
            }>;
            const billingEnabled = Boolean((this.mainApp as any)?.stripeService?.isConfigured);
            // Single source for the FAQ (rendered + exposed as FAQPage JSON-LD).
            const pricingFaq = [
                { q: 'How do the "featured posts" work?', a: 'Your tier gives you that many featured posts per day (UTC). A featured post shows on the feed right away. Anything past the limit is queued and surfaces the next day in the "From the community" digest — nothing is lost.' },
                { q: 'What happens if my subscription lapses?', a: 'You drop back to free: no new featured posts (your old ones stay up), and the daily digest email stops. Live alerts for streamers you follow keep working — those are free.' },
                { q: 'I already pay on Ko-fi. Do I need to pay twice?', a: 'No. We match your Ko-fi payment to the account with the same email, so the perks appear by themselves. If it doesn\u2019t link up, tell the crew in the Discord and they\u2019ll sort it from the admin panel.' },
                { q: 'Can I cancel anytime?', a: billingEnabled ? 'Yes. Stripe subscriptions are managed from the account page billing portal; Ko-fi cancellations are handled on Ko-fi\u2019s side.' : 'Yes. Ko-fi cancellations are handled on Ko-fi\u2019s side.' },
                { q: 'Do I get email and browser push on free?', a: 'Both, once your email is verified — you toggle each from the account page, and there\u2019s a test button to try it.' },
            ];
            const jsonLdFaq = JSON.stringify({
                '@context': 'https://schema.org',
                '@type': 'FAQPage',
                mainEntity: pricingFaq.map((f) => ({
                    '@type': 'Question',
                    name: f.q,
                    acceptedAnswer: { '@type': 'Answer', text: f.a },
                })),
            }).replace(/</g, '\\u003c');
            res.render('pricing', {
                title: 'Pricing — Support the community | Washodo Friends',
                description: 'Follow streamers and get live alerts for free. Supporting us on Ko-fi unlocks featured posts, next-day digests, and more perks.',
                env: this.getEnv(),
                ...this.umamiLocals(),
                bodyAttrs: ' data-loaded="true" data-route="pricing"',
                activeNav: 'pricing',
                csrf: ensureCsrfCookie(req, res),
                tiers,
                billingEnabled,
                supportEmail: getSupportEmail(),
                supportDiscordUrl: getSupportDiscordUrl(),
                pricingFaq,
                jsonLdFaq,
            });
        });

        // Per-post page: the shareable URL for a post + its comment thread.
        this.app.get('/post/:id', async (req, res) => {
            try {
                const postRepo = (this.mainApp as any)?.postRepo;
                const userRepo = (this.mainApp as any)?.userRepo;
                const interactions = (this.mainApp as any)?.interactionsRepo;
                const id = Number(req.params.id);
                const post = (postRepo?.getPost ? postRepo.getPost(id) : null) as { id: number; user_id: number; body: string; url: string | null; status: string; created_at: string } | null | undefined;
                if (!post || Number((post as any).hidden) !== 0) {
                    return res.status(404).render('message', {
                        title: 'Post not found', description: 'This post isn\'t available.', body: 'It may have been removed.',
                        env: this.getEnv(), ...this.umamiLocals(), bodyAttrs: '',
                    });
                }
                const author = userRepo?.getPublicUserById ? userRepo.getPublicUserById(post.user_id) : undefined;
                const viewer = (req as any).user;
                const summary = interactions ? (await interactions.getInteractionSummaries([post.id])).get(post.id) : undefined;
                const myReactions = viewer && interactions ? await interactions.getUserReactions(post.id, viewer.id) : [];
                const comments = interactions ? await interactions.getComments(post.id, { limit: 20 }) : { items: [], nextBefore: null };
                res.render('post', {
                    title: `${author?.displayName || 'Community post'} | Washodo Friends`,
                    description: String(post.body || '').slice(0, 140),
                    env: this.getEnv(),
                    ...this.umamiLocals(),
                    bodyAttrs: ' data-loaded="true" data-route="post"',
                    activeNav: 'feed',
                    csrf: ensureCsrfCookie(req, res),
                    post,
                    author,
                    authorName: author?.displayName || 'Community member',
                    authorAvatar: author?.avatarUrl || '',
                    reactionCounts: summary?.reactions || {},
                    commentTotal: summary?.commentCount || 0,
                    myReactions,
                    comments: comments.items,
                    nextBefore: comments.nextBefore,
                });
            } catch (err: any) {
                Logger.error('Post Page', `Error rendering post page | Context: ${err?.message}`, err);
                res.status(500).render('message', {
                    title: 'Error', description: 'Something went wrong.', body: 'An unexpected error occurred.',
                    env: this.getEnv(), ...this.umamiLocals(), bodyAttrs: '',
                });
            }
        });

        this.app.get('/api/streamers', async (req, res) => {
            res.json({
                members: await this.stateRepo.getEntitiesByCategory('member'),
                friends: await this.stateRepo.getEntitiesByCategory('friend'),
                alwaysOn: await this.stateRepo.getEntitiesByCategory('247')
            });
        });

        this.app.get('/api/status/all', async (req, res) => {
            try {
                const members = await this.stateRepo.getEntitiesByCategory('member');
                const friends = await this.stateRepo.getEntitiesByCategory('friend');
                const alwaysOn = await this.stateRepo.getEntitiesByCategory('247');
                const allStreamers = [...members, ...friends, ...alwaysOn].map((e: any) =>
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
                ...this.umamiLocals(),
                bodyAttrs: '',
            });
        });

        // Legal pages (no auth — linked from the site footer and the bot's
        // !privacy command; required by Discord's Developer ToS §5: a public,
        // up-to-date privacy policy that is accessible from the Application).
        this.app.get('/privacy', (req, res) => {
            res.render('privacy', {
                title: 'Privacy Policy | Washodo Ward',
                description: 'How the Washodo Ward bot and friends.washodo.tv handle your data.',
                env: this.getEnv(),
                ...this.umamiLocals(),
                bodyAttrs: ' data-loaded="true" data-route="privacy"',
                activeNav: '',
            });
        });

        this.app.get('/terms', (req, res) => {
            res.render('terms', {
                title: 'Terms of Service | Washodo Ward',
                description: 'The terms that apply when you use the Washodo Ward bot and friends.washodo.tv.',
                env: this.getEnv(),
                ...this.umamiLocals(),
                bodyAttrs: ' data-loaded="true" data-route="terms"',
                activeNav: '',
            });
        });

        // About page (no auth — public, linked from the top nav and footer).
        this.app.get('/about', (req, res) => {
            res.render('about', {
                title: 'About | Washodo Friends',
                description: 'What Washodo Friends is — a live-status hub and notification bot for the Washodo community.',
                env: this.getEnv(),
                ...this.umamiLocals(),
                bodyAttrs: ' data-loaded="true" data-route="about"',
                activeNav: 'about',
            });
        });

        // Styled public YouTube digest feed (`!digest` in chat links here).
        // One card per delivered digest (`youtube_digest_log`), newest first,
        // with ?before= paging. Enriched items (thumbnail/views/likes/comments/
        // duration) were captured at digest time, so rendering is API-free.
        this.app.get('/digest', async (req, res) => {
            try {
                const ytRepo = (this.mainApp as any)?.ytRepo;
                const pageSize = 10;
                const beforeId = req.query.before ? Number(req.query.before) : null;
                const page = (await ytRepo?.getDigests?.({ limit: pageSize + 1, beforeId }) || []);
                const hasOlder = page.length > pageSize;
                const digests = page.slice(0, pageSize);
                const nextBefore = (hasOlder && digests.length) ? digests[digests.length - 1].id : null;

                // Lazy refresh: any displayed digest still missing stats gets
                // fetched once from the YouTube API and persisted, so legacy
                // pre-enrichment rows self-heal on first view (and later loads
                // cost zero API calls). Never blocks on failure.
                try {
                    const ytClient = new YouTubeClient();
                    for (let ri = 0; ri < digests.length; ri++) {
                        const merged = await enrichDigestRow(ytRepo, ytClient, digests[ri]);
                        if (merged) digests[ri] = { ...digests[ri], items: merged };
                    }
                } catch (error: any) {
                    Logger.debug('Digest Page', `Lazy stats refresh skipped | Context: ${error?.message}`);
                }

                const decorate = (i: any) => ({
                    ...i,
                    viewsLabel: compactNumber(i.view_count),
                    likesLabel: compactNumber(i.like_count),
                    commentsLabel: compactNumber(i.comment_count),
                    durationText: durationLabel(i.duration_seconds),
                    publishedLabel: shortDate(i.published_at),
                });
                const feed = digests.map((d: any) => ({ ...d, items: (d.items || []).map(decorate) }));

                // Always show what's queued for the NEXT digest (even when
                // delivered history exists) — first page only, so ?before=
                // paging stays purely historical. Queued items get REAL stats
                // fetched live (one batched call) and rendered like delivered.
                let upcoming: any[] = [];
                if (!beforeId) {
                    try {
                        const pending = ((await (this.mainApp as any)?.ytNotificationService?.buildDigestPayload?.()) || []);
                        let enriched: any[] = pending;
                        if (pending.length) {
                            const client = new YouTubeClient();
                            const details = await client.getVideoDetails(pending.map((i: any) => i.video_id));
                            enriched = YouTubeNotificationService.mergeVideoDetails(pending, details);
                        }
                        upcoming = enriched.map(decorate);
                    } catch { /* fall back to empty */ }
                }

                res.render('digest', {
                    title: 'YouTube Digest | Washodo Community',
                    description: 'The Washodo crew\u2019s latest YouTube uploads, one digest per day.',
                    env: this.getEnv(),
                    ...this.umamiLocals(),
                    bodyAttrs: ' data-loaded="true" data-route="digest"',
                    activeNav: 'digest',
                    digests: feed,
                    nextBefore,
                    upcoming,
                    showQueued: !beforeId,
                });
            } catch (error: any) {
                Logger.error('Digest Page', `Error rendering /digest | Context: ${error?.message}`, error);
                res.status(500).render('message', {
                    title: 'Internal Server Error',
                    description: 'Failed to load the digest.',
                    body: 'An unexpected error occurred while loading the digest.',
                    env: this.getEnv(),
                    ...this.umamiLocals(),
                    bodyAttrs: '',
                });
            }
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

        // Community Chat page + history API (combined Twitch chats).
        try {
            this.app.use(createChatRouter({
                stateRepo: this.stateRepo,
                twitch: this.twitch,
                mainApp: this.mainApp,
                umamiLocals: () => this.umamiLocals(),
            }));
        } catch (error: any) {
            Logger.error('API Server', 'Failed to mount chat routes:', error);
        }

        // Public clip library — saved-clip pages, collection + comments (no session needed to read).
        try {
            this.app.use(createClipsPublicRouter({
                llmRepo: (this.mainApp as any)?.llmRepo,
                userRepo: (this.mainApp as any)?.userRepo,
                stateRepo: this.stateRepo,
                env: this.getEnv(),
                umamiLocals: () => this.umamiLocals(),
            }));
        } catch (error: any) {
            Logger.error('API Server', 'Failed to mount public clips routes:', error);
        }

        // Public "Moments" library — internal VOD clips the operator published
        // (inline playback from Copyparty; only public_visible rows are served).
        try {
            this.app.use(createMomentsPublicRouter({ mainApp: this.mainApp }));
        } catch (error: any) {
            Logger.error('API Server', 'Failed to mount public moments routes:', error);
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

        // Last stop for anything that fell through: log + surface to the MM
        // errors channel (throttled, via ErrorReporter) instead of a bare 500.
        // Never exposes internals — the response stays generic.
        this.app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
            const status = Number(err?.status) >= 400 && Number(err?.status) < 600 ? Number(err.status) : 500;
            if (status >= 500) {
                Logger.error('HTTP', `Unhandled route error (${status}): ${err?.message || err}`);
                ErrorReporter.report('http', `HTTP ${status}: ${err?.message || String(err)}`, { key: `http:${status}` });
            }
            if (!res.headersSent) res.status(status).json({ error: 'Internal server error' });
        });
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
