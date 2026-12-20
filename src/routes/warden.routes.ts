import { Router } from 'express';
import cronParser from 'cron-parser';
import { toString as cronToString } from 'cronstrue';
import fs from 'fs';
import path from 'path';
import axios from 'axios';
import multer from 'multer';
import { Logger } from '../services/logger.service';
import { prepStreamers, prepDiscord, prepStreamer, analyticsReport, buildTrendSvg, prepDashboardStats, prepTargets } from '../services/warden-data';
import { AnnouncementAssembler } from '../services/announcement.assembler';
import { getEnvPrefix } from '../utils/env';
import { fetchLinkMetadata, LinkMetadata } from '../services/link-metadata.service';
import { withRetry } from '../utils/resilience';
import { extractMentions } from '../utils/feedText';
import { UMAMI_WEBSITE_ID, UMAMI_SCRIPT_URL } from '../services/umami.service';
import { createYoutubeRouter, youtubeApiStatus } from './youtube.routes';
import { createUmamiRouter } from './umami.routes';
import { loadChatConfig, resetChatConfigCache, GIF_TYPES, GifType } from '../utils/smalltalk';
import { loadWelcome247Config, resetWelcome247Cache, WELCOME_MAX_CHARS, DEFAULT_WELCOME_247_MESSAGE } from '../utils/twitchWelcome';
import { ENDPOINT_ROLE_SUGGESTIONS, LlmRepository } from '../repositories/llmRepository';
import { mmAttachments, mmColor } from '../utils/mattermostAttachments';
import { loadJoinConfig, resetJoinConfigCache } from '../utils/joinConfig';
import { postJoinMessage } from '../services/join.service';
import { sendEmail, inviteEmailHtml, testEmail } from '../services/email.service';
import { SETUP_OWNERS_SETTING_KEY } from '../utils/discordSetup';
import { loadLiveAlertsTuning, saveLiveAlertsTuning } from '../utils/liveAlerts';
import { buildCrewCheckContent } from '../utils/crewCheck';
import { TwitchChatbotService } from '../services/twitch-chatbot.service';
import { isCommandAllowed } from '../services/command.responder';
import { OAUTH_PROVIDER_LABELS, OAUTH_PROVIDERS } from '../services/oauth.service';
import { TwitchClipsService } from '../services/twitch-clips.service';
import { OAUTH_CALLBACKS, oauthBaseUrl, twitchChatbotRedirectUri } from '../config/oauth-callbacks';
import { getSupportEmail, getSupportDiscordUrl } from '../services/kofiSettings.service';

/**
 * Database health for the System page: resolved file path, existence,
 * host writability, journal mode, sizes. Never throws. A non-writable DB is
 * the classic 'data disappears on redeploy' failure, so the UI flags it loudly.
 */
async function dbHealth(stateRepo: any): Promise<{ path: string, exists: boolean, writable: boolean, sizeMb: number | null, modified: string | null, walMb: number | null, journalMode: string | null }> {
    const dbPath = process.env.DATABASE_PATH || './data/streamers.db';
    const abs = path.resolve(dbPath);
    let exists: boolean;
    let writable: boolean;
    let sizeMb: number | null = null;
    let modified: string | null = null;
    let walMb: number | null = null;
    let journalMode: string | null;
    try { exists = fs.existsSync(abs); } catch { exists = false; }
    if (exists) {
        try {
            const st = fs.statSync(abs);
            sizeMb = +(st.size / 1048576).toFixed(2);
            modified = st.mtime.toISOString();
            const wal = abs + '-wal';
            if (fs.existsSync(wal)) walMb = +(fs.statSync(wal).size / 1048576).toFixed(2);
        } catch { /* stat failed */ }
    }
    try { fs.accessSync(exists ? abs : path.dirname(abs), fs.constants.W_OK); writable = true; } catch { writable = false; }
    try { journalMode = (await stateRepo.getJournalMode?.()) || null; } catch { journalMode = null; }
    return { path: abs, exists, writable, sizeMb, modified, walMb, journalMode };
}

/** Readable upstream error for the Mattermost channel listing. */
function mmChannelsError(message: string, err: any): Error {
    const data = err?.response?.data;
    let detail = err?.message || '';
    if (data && typeof data === 'object') detail = data.message || data.error || JSON.stringify(data);
    else if (typeof data === 'string') detail = data;
    if (detail === 'Error: timeout of 10000ms exceeded') detail = 'timed out';
    const status = err?.response?.status
        ? ` (HTTP ${err.response.status})`
        : (err?.code === 'ECONNABORTED' ? ' (timed out)' : err?.code === 'ECONNREFUSED' ? ' (connection refused)' : '');
    const e = new Error(`${message}${status}: ${detail}`);
    (e as any).status = err?.response?.status || (err?.code ? 502 : 500);
    return e;
}

/**
 * Parse /warden/clips query params into safe, whitelisted values:
 *   channel (normalized, no '#'), q (free-text search, ≤ 80 chars),
 *   spike (1/true → boolean), caption (all|captioned|missing), sort (whitelisted).
 */
function parseClipQuery(query: Record<string, any>): { channel: string; q: string; spike: boolean; caption: 'all' | 'captioned' | 'missing'; sort: string; tag: string; pub: string } {
    const raw = (k: string) => (Array.isArray(query[k]) ? String(query[k][0]) : String(query[k] || '')).trim();
    const channel = raw('channel').replace(/^#/, '').slice(0, 60);
    const q = raw('q').slice(0, 80);
    const spike = raw('spike') === '1' || raw('spike').toLowerCase() === 'true';
    const caption: 'all' | 'captioned' | 'missing' =
        (['captioned', 'missing'].indexOf(raw('caption').toLowerCase()) !== -1)
            ? raw('caption').toLowerCase() as 'captioned' | 'missing'
            : 'all';
    const sorts = ['newest', 'oldest', 'views', 'comments', 'title', 'channel'];
    const sort = sorts.indexOf(raw('sort').toLowerCase()) !== -1 ? raw('sort').toLowerCase() : 'newest';
    const tag = raw('tag').toLowerCase().replace(/^#/, '').slice(0, 32);
    const pub = ['shown', 'hidden', 'needs-save'].indexOf(raw('pub').toLowerCase()) !== -1 ? raw('pub').toLowerCase() : '';
    return { channel, q, spike, caption, sort, tag, pub };
}

/**
 * Warden admin surface (server-rendered pages + admin JSON APIs), kept as one
 * self-contained router so server.ts stays small. Everything under /api/admin
 * (except /login and /logout) requires the warden_auth cookie.
 */
export function createWardenRouter(deps: { stateRepo: any, twitch: any, mainApp: any }): Router {
    const { stateRepo, twitch, mainApp } = deps;
    const router = Router();

    // ----- helpers -----------------------------------------------------------

    const getEnv = () => process.env.APP_ENV || 'development';
    // Per-provider OAuth sign-in status for the System card. Keys are env-driven
    // (TWITCH_* / DISCORD_LOGIN_* / GOOGLE_*), so this is a live read — no DB.
    const oauthProviders = () => {
        const svc = (mainApp as any)?.authService?.oauth;
        return OAUTH_PROVIDERS.map((p) => ({
            provider: p,
            label: OAUTH_PROVIDER_LABELS[p],
            configured: Boolean(svc?.isConfigured?.(p)),
            redirectUri: svc?.redirectUri ? svc.redirectUri(p) : '',
            // For Discord, say explicitly WHICH app backs sign-in: the dedicated
            // login app (DISCORD_LOGIN_*) or the main bot app (DISCORD_CLIENT_*).
            discordApp: p === 'discord' && svc?.discordAppInfo ? svc.discordAppInfo() : undefined,
        }));
    };
    // Ko-fi payment card data: this instance's webhook URL, whether the token
    // is set, the identifier→tier mappings, the admin-configured forward
    // targets (staging/dev copies), and the public "different email?" support
    // contact. Tokens live in the DB — admin-only surface.
    const koFiConfig = () => {
        const grantsRepo = (mainApp as any)?.grantRepo;
        const webhookUrl = `${process.env.BASE_URL || ''}/api/webhooks/ko-fi`;
        const kofiSvc = (mainApp as any)?.kofiSettingsService;
        return {
            webhookUrl,
            tokenConfigured: Boolean(process.env.KO_FI_WEBHOOK_TOKEN),
            rewards: grantsRepo?.listKoFiRewards ? grantsRepo.listKoFiRewards() : [],
            forwards: grantsRepo?.listKoFiForwards ? grantsRepo.listKoFiForwards() : [],
            support: kofiSvc?.toPageModel
                ? kofiSvc.toPageModel()
                : { supportEmail: getSupportEmail(), supportDiscordUrl: getSupportDiscordUrl() },
        };
    };
    // Tracker locals for warden pages: DB-managed settings win, env is the legacy fallback.
    const umamiLocals = () => {
        const svc = (mainApp as any)?.umamiSettingsService;
        return {
            umamiWebsiteId: (svc?.getWebsiteId?.() || UMAMI_WEBSITE_ID) as string,
            umamiScriptUrl: (svc?.getScriptUrl?.() || UMAMI_SCRIPT_URL) as string,
        };
    };
    const ytRepo = mainApp?.ytRepo;
    const feedRepo = () => mainApp?.feedRepo;
    const userRepo = () => (mainApp as any)?.userRepo;
    const postRepo = () => (mainApp as any)?.postRepo;
    const wd = () => ({ stateRepo, twitch, mainApp, ytRepo });
    const chatbotService = new TwitchChatbotService(stateRepo);

    const FEED_TYPES = ['twitch_live', 'twitch_offline', 'youtube_live', 'youtube_upload', 'milestone', 'admin_post', 'member_post'];
    const parseAdminFeedTypes = (raw: string | undefined): string[] | undefined => {
        if (!raw) return undefined;
        const types = String(raw).split(',').map(s => s.trim()).filter(t => FEED_TYPES.includes(t));
        return types.length ? types : undefined;
    };

    /** One-line human summary of a feed event for the moderation table. */
    const feedSummary = (item: any): string => {
        const p = item.payload || {};
        const dur = (s: number) => s ? `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m` : '';
        switch (item.type) {
            case 'twitch_live': return p.title ? String(p.title) : 'Now streaming';
            case 'twitch_offline': {
                const label = dur(Number(p.duration_seconds) || 0);
                return label ? `Ended stream · ${label}` : 'Ended stream';
            }
            case 'youtube_live': return `Live · ${p.title || 'YouTube live'}`;
            case 'youtube_upload': return `${p.is_short ? 'Short' : 'Video'} · ${p.title || 'YouTube upload'}`;
            case 'milestone': return `Reached ${Number(p.value || 0).toLocaleString()} ${p.source === 'youtube' ? 'YouTube subscribers' : 'Twitch followers'}`;
            case 'admin_post': return p.text ? String(p.text) : 'Community note';
            case 'member_post': return p.text ? String(p.text) : 'Community post';
            default: return String(item.type);
        }
    };

    const requireAuth = (fn: (req: any, res: any) => Promise<void> | void) =>
        (req: any, res: any) => {
            if (!req.cookies['warden_auth']) return res.redirect('/warden-gate');
            return fn(req, res);
        };

    // Guard every admin API route with the warden login cookie.
    router.use('/api/admin', (req, res, next) => {
        if (req.path === '/login' || req.path === '/logout') return next();
        if (req.cookies['warden_auth']) return next();
        Logger.warn('Warden Auth', `Rejected ${req.method} ${req.path} (missing warden_auth cookie).`);
        return res.status(401).json({ error: 'Unauthorized: Please login via /admin-login' });
    });

    // ----- auth pages --------------------------------------------------------

    router.get('/warden-gate', (req, res) => res.render('warden-gate', { env: getEnv() }));

    router.post('/api/admin/login', (req, res) => {
        const { username, password } = req.body;
        if (username === process.env.ADMIN_USERNAME && password === process.env.ADMIN_PASSWORD) {
            res.cookie('warden_auth', 'true', { httpOnly: true, secure: process.env.NODE_ENV === 'production' });
            res.redirect('/warden/streamers');
        } else {
            res.render('message', {
                title: 'Login Failed',
                description: 'Sign in to the admin panel.',
                body: 'Invalid credentials. <a href="/warden-gate">Try again</a>',
                env: getEnv(),
                ...umamiLocals(),
                bodyAttrs: '',
            });
        }
    });

    router.get('/api/admin/logout', (req, res) => {
        res.clearCookie('warden_auth');
        res.redirect('/warden-gate');
    });

    // ----- user accounts (tiers, contact, moderation aid) ---------------------------

    router.get('/warden/users', requireAuth(async (req, res) => {
        const repo = userRepo();
        if (!repo?.listUsersForAdmin) {
            return res.render('message', {
                title: 'Users unavailable',
                description: 'User accounts are not enabled on this instance.',
                body: 'The user repository is not wired up.',
                env: getEnv(),
                ...umamiLocals(),
                bodyAttrs: '',
            });
        }
        const users = await repo.listUsersForAdmin(200);
        const tiers = postRepo()?.getTiers() || [];
        // Creator tools summary per user (which streamer pages they own).
        const access = (mainApp as any)?.streamerAccessRepo;
        const verifiedPagesByUser: Record<number, string[]> = {};
        if (access?.listAllVerifications) {
            for (const v of access.listAllVerifications() || []) {
                const uid = Number(v.userId);
                if (!verifiedPagesByUser[uid]) verifiedPagesByUser[uid] = [];
                if (!verifiedPagesByUser[uid].includes(String(v.username))) verifiedPagesByUser[uid].push(String(v.username));
            }
        }
        // Grants administration: pending claims + reward mappings for the
        // automatic intakes (Ko-fi webhook + Twitch channel points).
        const grantsRepo = (mainApp as any)?.grantRepo;
        const pendingGrants = grantsRepo?.getPendingGrants ? grantsRepo.getPendingGrants() : [];
        const koFiRewards = grantsRepo?.listKoFiRewards ? grantsRepo.listKoFiRewards() : [];
        const channelPointRewards = grantsRepo?.listChannelPointRewards ? grantsRepo.listChannelPointRewards() : [];
        const recentGrants = grantsRepo?.listGrantsWithUsers ? grantsRepo.listGrantsWithUsers(50) : [];
        res.render('admin/users', {
            env: getEnv(),
            active: 'users',
            pageTitle: 'Users | Washodo Ward',
            users,
            tiers,
            pendingGrants,
            koFiRewards,
            channelPointRewards,
            recentGrants,
            verifiedPagesByUser,
        });
    }));

    router.post('/api/admin/grants/:grantId/revoke', async (req, res) => {
        const service = (mainApp as any)?.grantService;
        if (!service?.revokeGrant) return res.status(500).json({ error: 'Grants are not enabled on this instance.' });
        const id = Number(req.params.grantId);
        if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid grant id.' });
        const result = await service.revokeGrant(id);
        if (!result.ok) return res.status(400).json({ error: result.error || 'Could not revoke that grant.' });
        res.json({ ok: true });
    });

    router.post('/api/admin/grants/:id/resolve', async (req, res) => {
        const service = (mainApp as any)?.grantService;
        if (!service?.resolvePending) return res.status(500).json({ error: 'Grants are not enabled on this instance.' });
        const id = Number(req.params.id);
        const userId = Number((req.body || {}).userId);
        if (!Number.isFinite(userId)) return res.status(400).json({ error: 'Pick the account to grant.' });
        const ok = await service.resolvePending(id, userId);
        if (!ok) return res.status(400).json({ error: 'That claim is already resolved or no longer pending.' });
        res.json({ ok: true });
    });

    router.post('/api/admin/grants/:id/ignore', async (req, res) => {
        const service = (mainApp as any)?.grantService;
        if (service?.ignorePending) service.ignorePending(Number(req.params.id));
        res.json({ ok: true });
    });

    router.post('/api/admin/rewards/ko-fi', async (req, res) => {
        const grantsRepo = (mainApp as any)?.grantRepo;
        if (!grantsRepo?.addKoFiReward) return res.status(500).json({ error: 'Grants are not enabled on this instance.' });
        const identifier = String((req.body || {}).identifier || '').trim();
        const tier = String((req.body || {}).tier || 'supporter');
        const days = (req.body || {}).days ? Number((req.body || {}).days) : null;
        if (!identifier) return res.status(400).json({ error: 'A Ko-fi item or tier name is required.' });
        if (days !== null && (!Number.isFinite(days) || days < 1 || days > 3650)) return res.status(400).json({ error: 'Days must be between 1 and 3650 (or empty for subscriptions).' });
        grantsRepo.addKoFiReward({ identifier, tier, days });
        res.json({ ok: true });
    });

    router.post('/api/admin/rewards/channel-points', async (req, res) => {
        const grantsRepo = (mainApp as any)?.grantRepo;
        if (!grantsRepo?.addChannelPointReward) return res.status(500).json({ error: 'Grants are not enabled on this instance.' });
        const title = String((req.body || {}).title || '').trim();
        const rewardId = String((req.body || {}).rewardId || '').trim();
        const tier = String((req.body || {}).tier || 'supporter');
        const days = Number((req.body || {}).days) || 30;
        if (!title && !rewardId) return res.status(400).json({ error: 'A reward title or id is required.' });
        grantsRepo.addChannelPointReward({ title, rewardId, tier, days });
        res.json({ ok: true });
    });

    // One-time invite to the leads who signed up via the "join the network" CTA.
    router.post('/api/admin/join/invite', async (req, res) => {
        try {
            const leads = await stateRepo.getUninvitedJoinRequests(50);
            if (!leads.length) return res.json({ ok: true, sent: 0, skipped: 0 });
            const base = process.env.BASE_URL || 'https://friends.washodo.tv';
            const results = await Promise.allSettled(leads.map((lead: { id: number; email: string }) => (async () => {
                const ok = await sendEmail({ to: lead.email, subject: 'Your Washodo Friends account is ready', html: inviteEmailHtml(`${base}/signup`), kind: 'invite' });
                if (ok) await stateRepo.markJoinRequestInvited(lead.id);
                return { ok, email: lead.email };
            })()));
            const sent = results.filter((r) => r.status === 'fulfilled' && (r.value as { ok: boolean }).ok).length;
            Logger.info('JOIN_INVITE', `Invited ${sent}/${leads.length} signup leads.`);
            res.json({ ok: true, sent, skipped: leads.length - sent });
        } catch (err: any) {
            res.status(500).json({ error: `Invite run failed: ${err?.message || err}` });
        }
    });

    router.post('/api/admin/users/:id/tier', async (req, res) => {
        const repo = userRepo();
        const tiersRepo = postRepo();
        if (!repo?.updateUser || !tiersRepo?.getTiers) {
            return res.status(500).json({ error: 'User accounts are not enabled on this instance.' });
        }
        const id = Number(req.params.id);
        const { tier, expiresAt } = (req.body || {}) as { tier?: string; expiresAt?: string };
        const valid = tiersRepo.getTiers().map((t: any) => t.slug);
        if (!tier || !valid.includes(String(tier))) {
            return res.status(400).json({ error: 'Unknown tier.' });
        }
        const user = repo.getUserById(id);
        if (!user) return res.status(404).json({ error: 'No such user.' });
        const tierExpiresAt = (expiresAt && String(expiresAt).trim())
            ? new Date(String(expiresAt)).toISOString()
            : null;
        repo.updateUser(id, { tier: String(tier), tierExpiresAt });
        Logger.info('Warden', `Manual tier change: user ${id} → ${tier}${tierExpiresAt ? ` (until ${tierExpiresAt})` : ' (no expiry)'}.`);
        res.json({ ok: true });
    });

    // ----- server-rendered pages ---------------------------------------------

    router.get('/warden-access', requireAuth((req, res) => res.redirect('/warden/streamers')));

    router.get('/warden/streamers', requireAuth(async (req, res) => {
        // prepStreamers resolves the real-time live set internally; reuse it for
        // the stat card so the page makes only ONE Twitch live query.
        const streamers = await prepStreamers(wd());
        const liveSet = new Set(streamers.filter((s: any) => s.isLive).map((s: any) => String(s.username || '').toLowerCase()));
        const stats = await prepDashboardStats(wd(), liveSet);
        res.render('admin/streamers', { env: getEnv(), active: 'streamers', pageTitle: 'Manage Streamers | Washodo Ward', streamers, stats });
    }));

    router.get('/warden/streamers/:username', requireAuth(async (req, res) => {
        const username = String(req.params.username || '').toLowerCase();
        const data = await prepStreamer(wd(), username);

        // Ordered neighbors for prev/next navigation through the streamer list.
        const streamers = await stateRepo.getStreamers();
        const list = (streamers || []).map((s: any) => String(s.username || ''));
        const idx = list.findIndex((u: string) => u.toLowerCase() === username);
        const prev = idx > 0 ? list[idx - 1] : null;
        const next = (idx >= 0 && idx < list.length - 1) ? list[idx + 1] : null;

        res.render('admin/streamer-detail', {
            env: getEnv(), active: 'streamers',
            pageTitle: `${data.username} | Streamer Profile`,
            username: data.username, profile: data.profile,
            youtube: data.youtube, links: data.links,
            prev, next, position: idx >= 0 ? idx + 1 : 0, total: list.length,
            ytApiStatus: await youtubeApiStatus(),
            creatorTools: await creatorToolsFor(username),
            allUsers: (userRepo()?.listUsersForAdmin ? userRepo().listUsersForAdmin(200) : []) as any[],
        });
    }));

    // Creator Tools ownership card data + confirm/deny (Streamer Tools).
    // A verified user gets the /tools panel for this page; claims come from the
    // streamer themselves via POST /api/tools/claim. The idMatch flag is the
    // strongest proof: the claimant's Twitch OAuth `sub` == the streamer's real
    // Twitch user id (same account, cryptographically).
    async function creatorToolsFor(username: string): Promise<any> {
        const access = (mainApp as any)?.streamerAccessRepo;
        const repo = userRepo();
        if (!access?.getClaimsForStreamer || !repo?.getUserById) {
            return { enabled: false, claims: [], verified: [], streamerTwitchId: null };
        }
        let streamerTwitchId: string | null = null;
        try {
            const users = await twitch.getUsers([username]).catch(() => []);
            streamerTwitchId = String(users?.[0]?.id || '') || null;
        } catch { streamerTwitchId = null; }
        const claims = (access.getClaimsForStreamer(username) || []).map((c: any) => {
            const u = repo.getUserById(c.userId);
            const identities = repo.getOAuthIdentitiesForUser ? repo.getOAuthIdentitiesForUser(c.userId) : [];
            const twitchId = identities.find((i: any) => i.provider === 'twitch') || null;
            return {
                id: c.id,
                userId: c.userId,
                status: c.status,
                displayName: u?.display_name || u?.email || `user#${c.userId}`,
                email: u?.email || '',
                twitchLogin: String(twitchId?.displayName || ''),
                twitchUserId: String(twitchId?.providerUserId || ''),
                idMatch: Boolean(streamerTwitchId && twitchId?.providerUserId && String(twitchId.providerUserId) === streamerTwitchId),
                createdAt: c.createdAt,
                resolvedBy: c.resolvedBy || null,
                resolvedAt: c.resolvedAt || null,
            };
        });
        const verified = (access.getVerificationsForStreamer(username) || []).map((v: any) => {
            const u = repo.getUserById(v.userId);
            return { userId: v.userId, user: u?.displayName || u?.email || `user#${v.userId}`, verifiedBy: v.verifiedBy, verifiedAt: v.verifiedAt };
        });
        return { enabled: true, claims, verified, streamerTwitchId };
    }

    router.post('/api/admin/streamers/:username/verify', requireAuth(async (req, res) => {
        try {
            const access = (mainApp as any)?.streamerAccessRepo;
            if (!access?.verify) return res.status(503).json({ ok: false, error: 'Creator tools are not enabled on this instance.' });
            const username = String(req.params.username || '').toLowerCase();
            const userId = Number((req.body || {}).userId);
            const user = userRepo()?.getUserById ? userRepo().getUserById(userId) : null;
            if (!Number.isFinite(userId) || !user) return res.status(400).json({ ok: false, error: 'Pick a valid account.' });
            const operator = String(process.env.ADMIN_USERNAME || 'warden');
            const ok = access.verify(username, userId, operator);
            if (!ok) return res.status(400).json({ ok: false, error: 'Could not verify that account.' });
            Logger.info('Warden', `Verified @${username} → user ${userId} for Streamer Tools | Context: { by: ${operator}, username: ${username}, userId: ${userId} }`);
            res.json({ ok: true });
        } catch (error: any) {
            res.status(500).json({ ok: false, error: error?.message || 'Verification failed.' });
        }
    }));

    router.post('/api/admin/streamers/:username/claims/:id/deny', requireAuth(async (req, res) => {
        try {
            const access = (mainApp as any)?.streamerAccessRepo;
            if (!access?.denyClaim) return res.status(503).json({ ok: false, error: 'Creator tools are not enabled on this instance.' });
            const ok = access.denyClaim(Number(req.params.id), String(process.env.ADMIN_USERNAME || 'warden'));
            if (!ok) return res.status(400).json({ ok: false, error: 'That claim is already resolved.' });
            Logger.info('Warden', `Denied creator claim | Context: { claim: ${String(req.params.id)}, username: ${String(req.params.username || '')} }`);
            res.json({ ok: true });
        } catch (error: any) {
            res.status(500).json({ ok: false, error: error?.message || 'Could not deny the claim.' });
        }
    }));

    // Remove-confirmation page. Every destructive action on the streamers list
    // and the streamer detail page links here instead of popping a confirm()
    // dialog: the page states exactly what will be deleted, lets the user go
    // back, and requires the streamer's name typed to proceed (GitHub-style).
    // Registered before the /warden/* catch-all below.
    router.get('/warden/streamers/:username/remove', requireAuth(async (req, res) => {
        const username = String(req.params.username || '').toLowerCase();
        const summary = await stateRepo.getCascadeSummary(username);
        if (!summary || !summary.entity) {
            Logger.warn('Warden Streamers', `Remove page requested for unknown streamer "${username}" — redirecting to the list. | Context: { username: ${username} }`);
            return res.redirect('/warden/streamers');
        }
        let backLink = `/warden/streamers/${username}`;
        try {
            const referer = req.get('Referer');
            const refererPath = referer ? new URL(referer).pathname : '';
            if (refererPath.startsWith('/warden/streamers') && !refererPath.endsWith('/remove')) backLink = refererPath;
        } catch { /* malformed referer — default to the detail page */ }
        res.render('admin/streamer-remove', {
            env: getEnv(), active: 'streamers',
            pageTitle: `Remove ${username} | Washodo Ward`,
            username, summary, backLink,
        });
    }));

    router.get('/warden/discord', requireAuth(async (req, res) => {
        const { status, integrations } = await prepDiscord(wd());
        const setupSetting = await stateRepo.getBotSetting(SETUP_OWNERS_SETTING_KEY).catch(() => null);
        const lastSetup = await stateRepo.getLastDiscordSetup().catch(() => null);
        res.render('admin/discord', {
            env: getEnv(),
            active: 'discord',
            pageTitle: 'Discord Integrations | Washodo Ward',
            status,
            integrations,
            setupOwnerIds: setupSetting ? String(setupSetting.value || '') : '',
            lastSetup,
        });
    }));

    // Per-guild recent-messages viewer (staff-only posting lock + delete).
    router.get('/warden/discord/messages', requireAuth(async (req, res) => {
        const guildId = typeof req.query.guild === 'string' ? String(req.query.guild).trim() : '';
        if (!guildId) return res.redirect('/warden/discord');
        const integration = await stateRepo.getDiscordIntegration(guildId).catch(() => null);
        if (!integration) {
            Logger.warn('Warden Discord', `Messages page for unknown guild ${guildId} — redirecting.`);
            return res.redirect('/warden/discord');
        }
        const serverName = String(integration.guild_name || integration.serverName || integration.guild_id || guildId);
        const notifier = (mainApp as any)?.discordNotifier;
        if (!notifier?.getChannelMessages) {
            return res.render('admin/discord-messages', {
                env: getEnv(), active: 'discord', pageTitle: 'Discord Messages | Washodo Ward',
                guildId, serverName, locked: Boolean(integration.lock_channels), channels: [],
                error: 'Discord notifier is unavailable — messages could not be loaded.',
            });
        }
        const liveId = String(integration.channel_id || '');
        const digestId = String(integration.announcements_channel_id || '') || liveId;
        const load = async (id: string, label: string) => {
            if (!id) return { id: '', name: label, messages: [], error: 'Not configured yet' };
            try {
                const data = await notifier.getChannelMessages(id, 25);
                return { id, name: data?.channelName || label, messages: data?.messages || [], error: '' };
            } catch (err: any) {
                return { id, name: label, messages: [], error: err?.response?.data?.error || err?.message || 'Failed to load' };
            }
        };
        const [live, digest] = await Promise.all([load(liveId, '📯-ward-live'), load(digestId, '📌-ward-digest')]);
        res.render('admin/discord-messages', {
            env: getEnv(), active: 'discord', pageTitle: 'Discord Messages | Washodo Ward',
            guildId, serverName, locked: Boolean(integration.lock_channels),
            channels: [live, digest], error: null,
        });
    }));

    // GitHub-style typed-confirmation page for removing an integration AND the
    // bot-created channels. Mirrors the streamer-remove flow: states exactly
    // what will be deleted, requires the word "delete" typed, then the client
    // shows a confirm popup before the destructive POST. Registered before the
    // /warden/* catch-all below.
    router.get('/warden/discord/remove', requireAuth(async (req, res) => {
        const guildId = typeof req.query.guild === 'string' ? String(req.query.guild).trim() : '';
        if (!guildId) return res.redirect('/warden/discord');
        const integration = await stateRepo.getDiscordIntegration(guildId).catch(() => null);
        if (!integration) {
            Logger.warn('Warden Discord', `Remove page for unknown guild ${guildId} — redirecting.`);
            return res.redirect('/warden/discord');
        }
        let backLink = '/warden/discord';
        try {
            const referer = req.get('Referer');
            const refererPath = referer ? new URL(referer).pathname : '';
            if (refererPath.startsWith('/warden/discord') && !refererPath.endsWith('/remove')) backLink = refererPath;
        } catch { /* malformed referer — default to the Discord page */ }
        res.render('admin/discord-remove', {
            env: getEnv(), active: 'discord',
            pageTitle: 'Remove Discord integration | Washodo Ward',
            guildId,
            serverName: String(integration.guild_name || integration.serverName || integration.guild_id || guildId),
            liveId: String(integration.channel_id || ''),
            digestId: String(integration.announcements_channel_id || ''),
            backLink,
        });
    }));

    router.get('/warden/discord-logs', requireAuth(async (req, res) => {
        const logs = await stateRepo.getDiscordLogs();
        res.render('admin/discord-logs', { env: getEnv(), active: 'discord-logs', pageTitle: 'Discord Logs | Washodo Ward', logs });
    }));

    router.get('/warden/mattermost-logs', requireAuth(async (req, res) => {
        const logs = await stateRepo.getMattermostLogs();
        res.render('admin/mattermost-logs', { env: getEnv(), active: 'mattermost-logs', pageTitle: 'Mattermost Logs | Washodo Ward', logs });
    }));

    // Bot-directed Twitch interactions (who talked TO washodobot and what it
    // replied) — captured by the chat-runner, kept 180 days.
    router.get('/warden/twitch-logs', requireAuth(async (req, res) => {
        const channel = typeof req.query.channel === 'string' && req.query.channel ? String(req.query.channel).trim() : null;
        const kind = typeof req.query.kind === 'string' && req.query.kind ? String(req.query.kind).trim() : null;
        const logs = await stateRepo.getTwitchBotInteractions({ limit: 200, channel, kind });
        res.render('admin/twitch-logs', { env: getEnv(), active: 'twitch-logs', pageTitle: 'Twitch Bot Interactions | Washodo Ward', logs, channel, kind });
    }));

    // --- Chat intelligence: LLM endpoints + one global analysis config -------
    // Everything is DB-driven (llm_endpoints + bot_settings analysis keys) and
    // read at the start of every run; the secret (LLM_API_KEY) only lives in .env.
    router.get('/warden/llm', requireAuth(async (req, res) => {
        const llmRepo = (mainApp as any)?.llmRepo;
        const llmClient = (mainApp as any)?.llmClient;
        const endpoints = llmRepo?.getEndpoints?.() || [];
        const requests = llmRepo?.listLlmRequests?.({ limit: 20 }) || [];
        const healthLog = llmRepo?.listHealthChecks?.({ limit: 20 }) || [];
        // Latest check per endpoint (first occurrence in the newest-first list).
        const latestChecks: Record<string, any> = {};
        for (const h of healthLog) {
            if (h && h.endpoint && latestChecks[h.endpoint] === undefined) latestChecks[h.endpoint] = h;
        }
        const configured = Boolean(llmClient?.isConfigured?.());
        // First visit seeds the built-in default rules so the editor is never
        // empty and no one has to write rules by hand.
        await (mainApp as any)?.chatIntelligence?.ensureDefaultRules?.().catch(() => null);
        const g = async (key: string): Promise<string> =>
            String((await stateRepo.getBotSetting(key).catch(() => null))?.value || '');
        // bot_settings stores lists either as JSON arrays or plain comma lists —
        // one tolerant parse for both (used for non-flag, exempt-bot, batch cats).
        const parseList = (raw: string): string[] => {
            const t = String(raw || '').trim();
            if (!t) return [];
            try { const p = JSON.parse(t); return Array.isArray(p) ? p.map(String) : []; } catch { /* fallthrough */ }
            return t.split(',').map((s) => String(s).trim()).filter(Boolean);
        };
        let nonFlagCategories: string[] = ['question_to_streamer'];
        try {
            const nfRaw = (await g('non_flag_categories')).trim();
            const nfParsed = nfRaw ? JSON.parse(nfRaw) : [];
            if (Array.isArray(nfParsed) && nfParsed.length) nonFlagCategories = nfParsed.map(String);
        } catch { /* keep default */ }
        const analysisSettings = {
            windowMinutes: Number(await g('llm_window_minutes')) || 60,
            maxMessages: Number(await g('llm_max_messages')) || 150,
            categories: (await g('channel_categories')).trim() || JSON.stringify(['on_topic', 'question_to_streamer', 'off_topic', 'self_promotion', 'spam_or_scam', 'harassment']),
            emoteGlossary: (await g('channel_emote_glossary')).trim(),
            rulesText: (await g('channel_rules_default')).trim(),
            nonFlagCategories,
            exemptBots: parseList(await g('exempt_bot_usernames')),
            exemptMods: String(await g('exempt_mods')) !== '0',
            dropDeletedFlags: String(await g('drop_deleted_flags')) !== '0',
            batchCategories: parseList(await g('flag_batch_categories')),
            batchMinutes: Number(await g('flag_batch_minutes')) || 30,
            batchMax: Number(await g('flag_batch_max')) || 12,
            raidHypeMinutes: Math.min(60, Math.max(0, Number(await g('raid_hype_window_minutes')) || 5)),
        };
        // Chatbot + runner status so the page can say what runs and what can't.
        const chatbot = await chatbotService.status().catch(() => ({ connected: false, reason: 'Could not load chatbot status' }));
        const runner = await (mainApp?.twitchChatClient?.getStatus?.().catch(() => ({})) || Promise.resolve({}));
        const errorsCount = ((await stateRepo.getActionChannels('errors').catch(() => [])) || []).length;
        const recentRaids = ((await stateRepo.getRecentRaidEvents(null, new Date(Date.now() - 24 * 3600000).toISOString(), 15).catch(() => [])) || []);
        res.render('admin/llm', {
            env: getEnv(), active: 'llm', pageTitle: 'Chat LLM | Washodo Ward',
            endpoints, requests, configured, analysisSettings,
            healthLog, latestChecks, chatbot, runner, errorsCount, recentRaids,
            endpointSuggestions: ENDPOINT_ROLE_SUGGESTIONS,
            llmApiKeySet: Boolean(process.env.LLM_API_KEY),
            crawlWindowHours: Number(await g('clip_crawl_window_hours').catch(() => null)) || 48,
        });
    }));

    // Probe a provider for its served models BEFORE the endpoint exists (the
    // form's "Load models" button): POST /api/admin/llm/models with the typed
    // base_url (+ optional api_key_env) → the OpenAI /models list.
    router.post('/api/admin/llm/models', async (req, res) => {
        try {
            const llmClient = (mainApp as any)?.llmClient;
            if (!llmClient?.listModels) return res.status(503).json({ ok: false, detail: 'LLM client not initialized', models: [] });
            const b = req.body || {};
            const baseUrl = String(b.base_url || '').trim();
            if (!baseUrl) return res.status(400).json({ ok: false, detail: 'base_url is required', models: [] });
            const tempRow = {
                name: String(b.name || 'probe'),
                base_url: baseUrl,
                model: String(b.model || ''),
                api_key_env: b.api_key_env ? String(b.api_key_env).trim() : (String(b.name || 'primary') === 'primary' ? 'LLM_API_KEY' : null),
                max_concurrency: 1,
                context_tokens: 8192,
                max_output_tokens: 1024,
                temperature: 0.2,
                timeout_seconds: 300,
                supports_images: 0,
                enabled: 1,
                updated_at: null,
                engine: String(b.engine || 'llama.cpp'),
            } as any;
            const result = await llmClient.listModels(tempRow);
            res.json(result);
        } catch (error: any) {
            res.status(500).json({ ok: false, detail: error?.message || String(error), models: [] });
        }
    });

    // Push a test line through the exact 'errors' channel path (diagnostics).
    router.post('/api/admin/llm/test-alert', async (req, res) => {
        try {
            const notifier = (mainApp as any)?.mattermostNotifier;
            if (!notifier?.postToAction) return res.status(503).json({ ok: false, detail: 'Mattermost notifier is not initialized' });
            const sent = await notifier.postToAction(
                'errors',
                '🧪 Test alert — the error channel is wired correctly.',
                mmAttachments({ color: mmColor('teal'), title: 'Test alert', text: 'This post is a diagnostic sent from Warden → Chat LLM.' }),
            );
            res.json({
                ok: sent > 0,
                sent,
                detail: sent > 0
                    ? `delivered to ${sent} channel(s)`
                    : 'no errors channel assigned — set one in Mattermost → Where messages go → Error alerts',
            });
        } catch (error: any) {
            res.status(500).json({ ok: false, detail: error?.message || String(error) });
        }
    });

    // One global analysis config (window / max messages / categories / emote
    // glossary / rules) — nothing is per-channel anymore.
    router.post('/api/admin/llm/settings', async (req, res) => {
        try {
            const b = req.body || {};
            const rules = String(b.rules_text || '').trim();
            if (rules.length > 4000) return res.status(400).json({ error: 'Rules are limited to 4,000 characters' });
            await stateRepo.setBotSetting('channel_rules_default', rules);
            const windowMinutes = Math.min(1440, Math.max(5, Math.round(Number(b.window_minutes)) || 60));
            const maxMessages = Math.min(500, Math.max(10, Math.round(Number(b.max_messages)) || 150));
            await stateRepo.setBotSetting('llm_window_minutes', String(windowMinutes));
            await stateRepo.setBotSetting('llm_max_messages', String(maxMessages));
            const categories = Array.isArray(b.categories)
                ? b.categories.map((c: any) => String(c)).filter(Boolean)
                : String(b.categories || '').split(',').map((c: any) => String(c).trim()).filter(Boolean);
            await stateRepo.setBotSetting('channel_categories', categories.length ? JSON.stringify(categories) : JSON.stringify(['on_topic', 'question_to_streamer', 'off_topic', 'self_promotion', 'spam_or_scam', 'harassment']));
            // Categories the analysis classifies but never flags (questions).
            const nonFlag = Array.isArray(b.non_flag_categories)
                ? b.non_flag_categories.map((c: any) => String(c)).filter(Boolean)
                : String(b.non_flag_categories || '').split(',').map((c: any) => String(c).trim()).filter(Boolean);
            await stateRepo.setBotSetting('non_flag_categories', JSON.stringify(nonFlag.length ? nonFlag : ['question_to_streamer']));
            const glossary = String(b.emote_glossary || '').trim();
            if (glossary && glossary !== '{}') {
                try { JSON.parse(glossary); } catch { return res.status(400).json({ error: 'Emote glossary must be valid JSON, e.g. {"Pog": "hype moment"}' }); }
            }
            await stateRepo.setBotSetting('channel_emote_glossary', glossary && glossary !== '{}' ? glossary : '');
            // Moderation knobs: mod/bot exemption + deleted-drop + spam batching.
            const toList = (v: any): string[] => Array.isArray(v)
                ? v.map((x: any) => String(x)).filter(Boolean)
                : String(v || '').split(',').map((s: any) => String(s).trim()).filter(Boolean);
            const chk = (v: any): '0' | '1' => (v === undefined || v === '' || v === '0' || v === false) ? '0' : '1';
            const exemptBots = toList(b.exempt_bot_usernames);
            await stateRepo.setBotSetting('exempt_bot_usernames', JSON.stringify(exemptBots));
            await stateRepo.setBotSetting('exempt_mods', chk(b.exempt_mods));
            await stateRepo.setBotSetting('drop_deleted_flags', chk(b.drop_deleted_flags));
            const batchCategories = toList(b.flag_batch_categories);
            await stateRepo.setBotSetting('flag_batch_categories', JSON.stringify(batchCategories.length ? batchCategories : ['spam_or_scam']));
            await stateRepo.setBotSetting('flag_batch_minutes', String(Math.min(1440, Math.max(1, Math.round(Number(b.flag_batch_minutes)) || 30))));
            await stateRepo.setBotSetting('flag_batch_max', String(Math.min(100, Math.max(3, Math.round(Number(b.flag_batch_max)) || 12))));
            await stateRepo.setBotSetting('raid_hype_window_minutes', String(Math.min(60, Math.max(0, Math.round(Number(b.raid_hype_window_minutes)) || 5))));
            res.json({ ok: true });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to save analysis settings', details: error.message });
        }
    });

    router.post('/api/admin/llm/endpoints', async (req, res) => {
        try {
            const llmRepo = (mainApp as any)?.llmRepo;
            const llmClient = (mainApp as any)?.llmClient;
            if (!llmRepo) return res.status(503).json({ error: 'LLM repository not initialized' });
            const b = req.body || {};
            const name = String(b.name || '').trim();
            const baseUrl = String(b.base_url || '').trim();
            if (!name || !baseUrl) return res.status(400).json({ error: 'name and base_url are required' });
            if (baseUrl.length > 400) return res.status(400).json({ error: 'base_url is too long' });
            // No model picked? Ask the provider which one it's serving and use
            // the first — an explicit choice isn't required.
            let model = b.model ? String(b.model).trim() : null;
            if (!model && llmClient?.listModels) {
                try {
                    const tempRow = {
                        name,
                        base_url: baseUrl,
                        model: '',
                        api_key_env: (b.api_key_env ? String(b.api_key_env).trim() : null) ?? (name === 'primary' ? 'LLM_API_KEY' : null),
                        max_concurrency: 1, context_tokens: 8192, max_output_tokens: 1024,
                        temperature: 0.2, timeout_seconds: 300, supports_images: 0, enabled: 1, updated_at: null,
                        engine: String(b.engine || 'llama.cpp'),
                    } as any;
                    const found = await llmClient.listModels(tempRow);
                    if (found.models && found.models.length) model = found.models[0];
                } catch { /* leave model blank — the prompt test will explain */ }
            }
            llmRepo.saveEndpoint({
                name,
                base_url: baseUrl,
                model,
                // The primary endpoint always authenticates with LLM_API_KEY;
                // a blank box still becomes 'LLM_API_KEY' so the key is actually
                // sent (a gateway that sees no header rejects with 401).
                api_key_env: (b.api_key_env ? String(b.api_key_env).trim() : null) ?? (name === 'primary' ? 'LLM_API_KEY' : null),
                engine: b.engine ? String(b.engine) : null,
                max_concurrency: Number(b.max_concurrency),
                context_tokens: Number(b.context_tokens),
                max_output_tokens: Number(b.max_output_tokens),
                temperature: Number(b.temperature),
                timeout_seconds: Number(b.timeout_seconds),
                supports_images: Boolean(b.supports_images),
                enabled: b.enabled === undefined ? true : Boolean(b.enabled),
            });
            res.json({ ok: true });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to save endpoint', details: error.message });
        }
    });

    router.post('/api/admin/llm/endpoints/remove', async (req, res) => {
        try {
            const llmRepo = (mainApp as any)?.llmRepo;
            if (!llmRepo) return res.status(503).json({ error: 'LLM repository not initialized' });
            llmRepo.removeEndpoint(String((req.body || {}).name || '').trim());
            res.json({ ok: true });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to remove endpoint', details: error.message });
        }
    });

    router.post('/api/admin/llm/test', async (req, res) => {
        try {
            const llmRepo = (mainApp as any)?.llmRepo;
            const llmClient = (mainApp as any)?.llmClient;
            const name = String((req.body || {}).name || '');
            // mode 'completion' = full prompt test (auth + model + JSON schema);
            // mode 'models' = list what the provider is serving; anything else
            // is the plain GET /health liveness probe.
            const mode = String((req.body || {}).mode || 'health');
            const row = name ? llmRepo?.getEndpoint?.(name) : (llmClient?.isConfigured?.() ? llmRepo?.getEnabledEndpoint?.('primary') || llmRepo?.getEndpoint?.('primary') : null);
            if (!row) return res.status(404).json({ ok: false, detail: 'Endpoint not found or disabled' });
            const result = mode === 'completion'
                ? await llmClient.promptProbe(row)
                : mode === 'models'
                    ? await llmClient.listModels(row)
                    : await llmClient.healthCheck(row);
            // Persist the result so the row + the log below keep history.
            llmRepo?.logHealthCheck?.({
                endpoint: String(row.name || name || 'primary'),
                ok: Boolean(result.ok),
                detail: result.detail,
                ms: result.ms,
                kind: mode === 'completion' ? 'completion' : (mode === 'models' ? 'models' : 'health'),
                prompt: (result as any).prompt ?? null,
                output: (result as any).output ?? null,
            });
            res.json(result);
        } catch (error: any) {
            res.status(500).json({ error: 'Test failed', details: error.message });
        }
    });

    // --- Chat intelligence: recaps / clips / moderation queue -----------------

    router.get('/warden/recaps', requireAuth(async (req, res) => {
        const llmRepo = (mainApp as any)?.llmRepo;
        const recaps = llmRepo?.listRecaps?.({ limit: 200 }) || [];
        res.render('admin/recaps', { env: getEnv(), active: 'recaps', pageTitle: 'Chat Recaps | Washodo Ward', recaps });
    }));

    // Backfill speech for a stored recap (the per-card "Add speech" button).
    router.post('/api/admin/recaps/:id/transcribe', requireAuth(async (req, res) => {
        const ci = (mainApp as any)?.chatIntelligence;
        if (!ci?.transcribeRecapSpeech) return res.status(503).json({ ok: false, error: 'Chat intelligence not initialized' });
        const out = await ci.transcribeRecapSpeech(Number((req.params || {}).id))
            .catch((err: any) => ({ ok: false, error: String(err?.message || err).slice(0, 300) }));
        return out.ok ? res.json(out) : res.status(400).json(out);
    }));

    router.get('/warden/clips', requireAuth(async (req, res) => {
        const llmRepo = (mainApp as any)?.llmRepo;
        const chatIntel = (mainApp as any)?.chatIntelligence;
        const { channel, q, spike, caption, sort, tag, pub } = parseClipQuery(req.query);
        // Per clip, resolve the on-disk video state so each card can show an
        // already-saved pill + "get file" link without a client round-trip.
        // Copyparty saves are the preferred state (cp_url in DB); a local file is
        // the transient pre-save state.
        let rawClips = llmRepo?.listClips?.({ limit: 200, channel, q, spikeOnly: spike, caption, sort, tag, withCounts: true }) || [];
        // The "Public" toolbar filter mirrors exactly what the visitor sees:
        // shown = saved AND visible, hidden = saved AND not visible, needs save
        // = not saved yet (a toggle on an unsaved clip would be a lie).
        if (pub === 'shown') rawClips = rawClips.filter((c: any) => String(c.cp_url || '') && Number(c.public_visible) === 1);
        else if (pub === 'hidden') rawClips = rawClips.filter((c: any) => String(c.cp_url || '') && Number(c.public_visible) !== 1);
        else if (pub === 'needs-save') rawClips = rawClips.filter((c: any) => !String(c.cp_url || ''));
        const clips = rawClips.map((c: any) => {
            const v = chatIntel?.getSavedClipVideo?.(String(c.clip_id || '')) || { exists: false, bytes: 0, name: '' };
            return {
                ...c,
                video_exists: !!v.exists, video_bytes: Number(v.bytes) || 0, video_name: String(v.name || ''),
                copyparty_saved: Boolean(String(c.cp_url || '').trim()),
                permalink: `${String(process.env.BASE_URL || 'https://friends.washodo.tv').replace(/\/+$/, '')}/clip/${encodeURIComponent(String(c.clip_id || ''))}`,
            };
        });
        const channels = llmRepo?.distinctChannels?.() || [];
        const tags = llmRepo?.distinctTags?.() || [];
        const copyparty = await (chatIntel?.copypartyStatus ? chatIntel.copypartyStatus() : Promise.resolve({ configured: false, verified: false, verifiedAt: null, serverUrl: '', publicBase: '', share: '', shareBase: '', user: '', userSource: '', envFolder: '' }));
        const clipsCount = ((await stateRepo.getActionChannels('clips').catch(() => [])) || []).length;
        const missingCount = (llmRepo?.listClips?.({ limit: 300, caption: 'missing' }) || []).length;
        const ffmpeg = await ((mainApp as any)?.chatIntelligence?.ffmpegStatus?.().catch(() => null)) || null;
        const browserless = await ((mainApp as any)?.chatIntelligence?.browserlessStatus?.().catch(() => null)) || null;
        const editors = await ((mainApp as any)?.chatIntelligence?.editorStatus?.().catch(() => null)) || null;
        let crawls: any[];
        try { crawls = (mainApp as any)?.chatIntelligence?.recentCrawls?.(8) || []; } catch { crawls = []; }
        const clipsConnectUrl = new TwitchClipsService(stateRepo).authorizeUrl();
        const clipsRedirectUri = new TwitchClipsService(stateRepo).redirectUri;
        // Whisper-transcript-in-captions toggle (bot_settings; '0'/'1', default on).
        const transcriptToggle = String((await stateRepo.getBotSetting('clip_caption_use_transcript').catch(() => null))?.value || '1') === '1' ? '1' : '0';
        res.render('admin/clips', {
            env: getEnv(), active: 'clips', pageTitle: 'Clip Captions | Washodo Ward',
            clips, channels, activeChannel: channel, q, spike, caption, sort, tag, pub,
            tags, currentUrl: String(req.originalUrl || '/warden/clips'),
            sortOptions: LlmRepository.CLIP_SORT_OPTIONS,
            clipsCount, missingCount, ffmpegOk: Boolean(ffmpeg?.ok),
            browserlessUrlSet: Boolean(browserless?.urlSet), browserlessTokenSet: Boolean(browserless?.tokenSet),
            editors, clipsConnectUrl, clipsRedirectUri, crawls, copyparty, transcriptToggle,
        });
    }));

    // Toggle whisper-transcript grounding for clip captions (bot_settings).
    router.post('/api/admin/llm/settings/transcript-in-captions', requireAuth(async (req, res) => {
        const v = String((req.body || {}).value || '');
        if (v !== '0' && v !== '1') return res.status(400).json({ ok: false, error: 'value must be "0" or "1"' });
        await stateRepo?.setBotSetting?.('clip_caption_use_transcript', v).catch(() => null);
        res.json({ ok: true, value: v });
    }));

    // --- Import Twitch clips: browse a streamer's clips and click to import -----
    // Registered BEFORE /warden/clips/:clipId so "import" is its own page rather
    // than a clip id (the edit-page route below would otherwise swallow it).

    router.get('/warden/clips/import', requireAuth(async (req, res) => {
        const streamers = (((await stateRepo?.getStreamers?.().catch(() => [])) || []) as any[])
            .filter((s: any) => s
                && String(s.platform || 'twitch') !== 'youtube'
                && Number(s.is_active) !== 0
                && Number(s.show_on_page) !== 0
                && String(s.username || '').trim())
            .map((s: any) => String(s.username || '').toLowerCase().replace(/^#/, '').trim())
            .filter(Boolean)
            .sort((a: string, b: string) => a.localeCompare(b));
        res.render('admin/clips-import', {
            env: getEnv(), active: 'clips', pageTitle: 'Import Twitch Clips | Washodo Ward',
            streamers: [...new Set(streamers)],
            backUrl: '/warden/clips',
        });
    }));

    // --- Caption missing: pick which clips lack a caption, then queue them ----
    // Registered BEFORE /warden/clips/:clipId too — "caption-missing" must be
    // its own page, not a clip id (same rule as "import" above).

    router.get('/warden/clips/caption-missing', requireAuth(async (req, res) => {
        const llmRepo = (mainApp as any)?.llmRepo;
        // SQL-level filter (caption IS NULL/empty) — clips that already have a
        // caption never appear here, so the operator only ever sees what still
        // needs one.
        const clips = (llmRepo?.listClips?.({ limit: 300, caption: 'missing' }) || [])
            .map((c: any) => ({
                clipId: String(c.clip_id || ''),
                title: String(c.title || '(untitled)').slice(0, 200),
                channel: String(c.channel || '').toLowerCase().replace(/^#/, ''),
                creator: String(c.creator || '').trim() || null,
                thumbnail: String(c.thumbnail || ''),
                url: String(c.url || ''),
                views: Number(c.view_count) || 0,
                clippedAt: String(c.created_at || ''),
            }));
        let recent: Array<Record<string, any>>;
        try { recent = ((mainApp as any)?.chatIntelligence?.recentMissingCaptionJobs?.(8) || []); } catch { recent = []; }
        // Embed the list as PRE-ESCAPED JSON: `\u003c`/`\u003e`/`\u0026` instead
        // of raw < > & so a clip title/url can never break OUT of the inline
        // <script> with a literal `</script>` (which would truncate the script,
        // dump the rest as HTML, and 404 the stray markup). The browser decodes
        // the escapes back to the real characters at runtime.
        const clipsJson = JSON.stringify(clips)
            .replace(/</g, '\\u003c')
            .replace(/>/g, '\\u003e')
            .replace(/&/g, '\\u0026');
        res.render('admin/clips-caption-missing', {
            env: getEnv(), active: 'clips', pageTitle: 'Caption Missing Clips | Washodo Ward',
            clips, clipsJson, recent, backUrl: '/warden/clips',
        });
    }));

    // List a streamer's recent Twitch clips (live from the API) with an
    // inLibrary flag so the page can show already-imported state.
    // The Twitch endpoint orders clips by view count (never chronology), so we
    // pull the whole requested window (paginated to CLIP_BROWSE_MAX), sort by
    // created_at descending ourselves, and cache briefly per (broadcaster,
    // window) so streamer-select reloads don't re-hit Twitch on every load.
    // `clips` reflects the date window; the lighter inLibrary lookups are
    // recomputed live for every request so a just-imported clip updates at once.
    const CLIP_BROWSE_TTL = 60000;
    const CLIP_BROWSE_MAX = 300;
    const CLIP_BROWSE_DAYS = 30;
    const clipBrowseCache = new Map<string, { fetchedAt: number, clips: any[] }>();
    router.get('/api/admin/twitch/clips', async (req, res) => {
        try {
            const username = String((req.query || {}).streamer || '').trim().toLowerCase().replace(/^#/, '');
            if (!username) return res.status(400).json({ ok: false, error: 'Pick a streamer first.' });
            const days = Math.min(90, Math.max(1, Math.floor(Number((req.query || {}).days) || CLIP_BROWSE_DAYS)));
            const users = await twitch.getUsers([username]).catch(() => []);
            const user = (users || [])[0];
            if (!user || !String(user.id || '')) return res.status(404).json({ ok: false, error: `Couldn't find @${username} on Twitch.` });
            const cacheKey = `${String(user.id)}:${days}`;
            const cached = clipBrowseCache.get(cacheKey);
            const clips = (cached && Date.now() - cached.fetchedAt < CLIP_BROWSE_TTL)
                ? cached.clips
                : await (async () => {
                    const startedAt = new Date(Date.now() - days * 86400000).toISOString();
                    // endedAt is REQUIRED: without it Twitch's implicit window is
                    // [started_at, started_at + 1 week] — "last 30 days" used to
                    // fetch clips from 3–4 weeks ago and "last 90 days" from
                    // 11–12 weeks ago (long purged), so the wider window returned
                    // FEWER clips than the narrower one.
                    const endedAt = new Date().toISOString();
                    const fetched = await twitch.getClips(String(user.id), { first: 100, startedAt, endedAt, maxTotal: CLIP_BROWSE_MAX }).catch(() => []);
                    const sorted = (fetched || []).sort((a: any, b: any) => new Date(String(b?.created_at || '')).getTime() - new Date(String(a?.created_at || '')).getTime());
                    const snap = [...sorted];
                    clipBrowseCache.set(cacheKey, { fetchedAt: Date.now(), clips: snap });
                    return snap;
                })();
            const llmRepo = (mainApp as any)?.llmRepo;
            const list = (clips || []).map((c: any) => ({
                clipId: String(c.id || ''),
                title: String(c.title || '(untitled clip)').slice(0, 300),
                url: String(c.url || ''),
                thumbnail: String(c.thumbnail_url || ''),
                creator: String(c.creator_name || c.broadcaster_name || '').trim() || null,
                views: Number(c.view_count) || 0,
                clippedAt: String(c.created_at || ''),
                inLibrary: llmRepo?.clipExists ? Boolean(llmRepo.clipExists(String(c.id || ''))) : false,
            }));
            res.json({ ok: true, streamer: username, broadcasterId: String(user.id), days, total: (clips || []).length, clips: list });
        } catch (err: any) {
            res.status(500).json({ ok: false, error: err?.message || 'Could not load clips.' });
        }
    });

    // Import one clip: re-fetch its metadata from Twitch by id, verify it
    // belongs to the streamer being browsed, then save it to the library
    // (metadata only — captions and the Copyparty save stay separate steps).
    router.post('/api/admin/twitch/clips/import', async (req, res) => {
        try {
            const llmRepo = (mainApp as any)?.llmRepo;
            if (!llmRepo?.upsertClip) return res.status(503).json({ ok: false, error: 'Clip library not initialized.' });
            const clipId = String((req.body || {}).clipId || '');
            const streamer = String((req.body || {}).streamer || '').trim().toLowerCase().replace(/^#/, '');
            if (!clipId || !streamer) return res.status(400).json({ ok: false, error: 'clipId and streamer are required.' });
            const users = await twitch.getUsers([streamer]).catch(() => []);
            const user = (users || [])[0];
            if (!user || !String(user.id || '')) return res.status(404).json({ ok: false, error: `Couldn't find @${streamer} on Twitch.` });
            const clips = await twitch.getClipsById([clipId]).catch(() => []);
            const clip = (clips || [])[0];
            if (!clip || !String(clip.id || '')) return res.status(404).json({ ok: false, error: 'That clip no longer exists on Twitch.' });
            if (String(clip.broadcaster_id || '') !== String(user.id || '')) {
                return res.status(400).json({ ok: false, error: `That clip doesn't belong to @${streamer} — not importing.` });
            }
            llmRepo.upsertClip({
                clip_id: clipId,
                channel: streamer,
                title: String(clip.title || '').trim() || null,
                url: String(clip.url || '').trim() || null,
                thumbnail: String(clip.thumbnail_url || '').trim() || null,
                creator: String(clip.creator_name || clip.broadcaster_name || '').trim() || null,
                views: Number(clip.view_count) || 0,
                clippedAt: String(clip.created_at || '') || null,
            });
            res.json({ ok: true, clipId, inLibrary: true });
        } catch (err: any) {
            res.status(500).json({ ok: false, error: err?.message || 'Could not import the clip.' });
        }
    });

    // --- Clip edit / history (manual title · caption · description · tags) ------

    router.get('/warden/clips/:clipId', requireAuth(async (req, res) => {
        const llmRepo = (mainApp as any)?.llmRepo;
        const clipId = String((req.params || {}).clipId || '');
        const clip = llmRepo?.getClip ? llmRepo.getClip(clipId) : null;
        if (!clip) return res.status(404).send('Clip not found.');
        let tagsList: string[] = [];
        try { const p = JSON.parse(String(clip.tags || '[]')); if (Array.isArray(p)) tagsList = p.map((t: any) => String(t)); } catch { tagsList = []; }
        const edits = llmRepo?.listClipEdits ? llmRepo.listClipEdits(clipId, 100) : [];
        const base = String(process.env.BASE_URL || 'https://friends.washodo.tv').replace(/\/+$/, '');
        res.render('admin/clip-edit', {
            env: getEnv(), active: 'clips', pageTitle: 'Edit Clip | Washodo Ward',
            clip, clipId, tagsList, edits,
            publicPermalink: `${base}/clip/${encodeURIComponent(clipId)}`,
            twitchUrl: String(clip.url || ''),
            backUrl: `/warden/clips`,
        });
    }));

    // Literal action routes under /clips/ MUST be registered before the :clipId
    // POST route below — Express matches in registration order, so otherwise a
    // literal like "test" is swallowed as a clip id and 404s with "Clip not
    // found." (same rule as /warden/clips/import and /warden/clips/caption-missing).

    // Push a sample caption through the exact 'clips' channel path (diagnostics).
    router.post('/api/admin/llm/clips/test', async (req, res) => {
        try {
            const notifier = (mainApp as any)?.mattermostNotifier;
            if (!notifier?.postToActionThreaded) return res.status(503).json({ ok: false, detail: 'Mattermost notifier is not initialized', sent: 0, replies: 0 });
            const out = await notifier.postToActionThreaded(
                'clips',
                '🧪 Test — clips caption post',
                [{ color: '#0d9488', title: 'Clips channel test', text: '**Generated caption:** a test caption\n\n**Description:** This is a diagnostic post sent from Warden → Clips to verify the channel is wired.' }],
                '🧪 Clips post internals',
                [{ color: '#0d9488', title: 'Caption prompt', text: 'system…\nuser…' }],
            );
            res.json({
                ok: out?.sent > 0,
                sent: out?.sent || 0,
                replies: out?.replies || 0,
                detail: out?.sent > 0
                    ? `delivered to ${out.sent} channel(s) + ${out.replies} thread reply/replies`
                    : 'no clips channel assigned — set one in Mattermost → Where messages go → Clip captions',
            });
        } catch (error: any) {
            res.status(500).json({ ok: false, sent: 0, replies: 0, detail: error?.message || String(error) });
        }
    });

    // Queue a caption job for exactly the clips the operator selected on the
    // "Caption missing" page — returns a jobId the page polls for progress.
    router.post('/api/admin/llm/clips/caption-missing/run', async (req, res) => {
        try {
            const im = (mainApp as any)?.chatIntelligence;
            if (!im?.startMissingCaptionJob) return res.status(503).json({ ok: false, error: 'Chat intelligence not initialized' });
            const raw = Array.isArray((req.body || {}).clipIds) ? (req.body as any).clipIds : [];
            const clipIds = raw.map((s: any) => String(s || '').trim()).filter(Boolean);
            if (!clipIds.length) return res.status(400).json({ ok: false, error: 'no clips selected' });
            const out = await im.startMissingCaptionJob(clipIds);
            if (!out.ok) return res.status(400).json({ ok: false, error: out?.error || 'could not start caption job' });
            res.status(202).json({ ok: true, jobId: out.jobId });
        } catch (error: any) {
            res.status(500).json({ ok: false, error: 'Caption job failed', details: error.message });
        }
    });

    // Save manual edits — snapshots before + after into clip_edits.
    router.post('/api/admin/llm/clips/:clipId', async (req, res) => {
        try {
            const llmRepo = (mainApp as any)?.llmRepo;
            const clipId = String((req.params || {}).clipId || '');
            const row = llmRepo?.getClip ? llmRepo.getClip(clipId) : null;
            if (!row) return res.status(404).json({ ok: false, error: 'Clip not found.' });
            const body = (req.body || {}) as Record<string, any>;
            const before = { title: row.title ?? null, caption: row.caption ?? null, description: row.description ?? null, tags: row.tags ?? null };
            const updated = llmRepo.updateClipEditable(clipId, {
                title: body.title !== undefined ? String(body.title) : undefined,
                caption: body.caption !== undefined ? String(body.caption) : undefined,
                description: body.description !== undefined ? String(body.description) : undefined,
                tags: body.tags !== undefined ? String(body.tags) : undefined,
            });
            if (!updated) return res.status(400).json({ ok: false, error: 'Could not save the clip.' });
            llmRepo.addClipEdit({
                clipId, editor: 'warden', action: 'edit', before,
                after: { title: updated.title ?? null, caption: updated.caption ?? null, description: updated.description ?? null, tags: updated.tags ?? null },
            });
            res.json({ ok: true });
        } catch (err: any) {
            res.status(500).json({ ok: false, error: err?.message || 'Could not save the clip.' });
        }
    });

    // Show / hide on the public library.
    router.post('/api/admin/llm/clips/:clipId/visibility', async (req, res) => {
        const llmRepo = (mainApp as any)?.llmRepo;
        const clipId = String((req.params || {}).clipId || '');
        const visible = Number((req.body || {}).visible) === 1 || (req.body || {}).visible === true;
        const ok = llmRepo?.setClipPublicVisible ? llmRepo.setClipPublicVisible(clipId, visible) : false;
        if (!ok) return res.status(404).json({ ok: false, error: 'Clip not found.' });
        res.json({ ok: true, visible: visible ? 1 : 0 });
    });

    // One-click revert: restore the before-state of a logged edit, and log the
    // revert itself as another history row (so nothing is ever lost).
    router.post('/api/admin/llm/clips/:clipId/revert', async (req, res) => {
        try {
            const llmRepo = (mainApp as any)?.llmRepo;
            const clipId = String((req.params || {}).clipId || '');
            const editId = Number((req.body || {}).editId);
            const row = llmRepo?.getClip ? llmRepo.getClip(clipId) : null;
            if (!row) return res.status(404).json({ ok: false, error: 'Clip not found.' });
            const edit = llmRepo?.getClipEdit ? llmRepo.getClipEdit(editId) : null;
            if (!edit || String(edit.clip_id || '') !== clipId) {
                return res.status(400).json({ ok: false, error: 'That history entry does not belong to this clip.' });
            }
            const before = { title: row.title ?? null, caption: row.caption ?? null, description: row.description ?? null, tags: row.tags ?? null };
            let tagsBefore: string[] | null = null;
            try { tagsBefore = String(edit.tags_before || '').trim() ? JSON.parse(String(edit.tags_before)) : null; } catch { tagsBefore = null; }
            const updated = llmRepo.updateClipEditable(clipId, {
                title: edit.title_before ?? null,
                caption: edit.caption_before ?? null,
                description: edit.description_before ?? null,
                tags: tagsBefore !== null ? (Array.isArray(tagsBefore) ? tagsBefore : String(tagsBefore)) : null,
            });
            if (!updated) return res.status(400).json({ ok: false, error: 'Could not revert.' });
            llmRepo.addClipEdit({
                clipId, editor: 'warden', action: 'revert', before,
                after: { title: updated.title ?? null, caption: updated.caption ?? null, description: updated.description ?? null, tags: updated.tags ?? null },
            });
            res.json({ ok: true, revertedTo: editId });
        } catch (err: any) {
            res.status(500).json({ ok: false, error: err?.message || 'Could not revert.' });
        }
    });

    // --- OAuth callback reference ----------------------------------------------------
    // Every redirect URI in one copy-pasteable list, fed from
    // src/config/oauth-callbacks.ts so the page can never drift from the code.
    // Also carries the account sign-in provider status (moved from /warden/system).

    router.get('/warden/oauth-callbacks', requireAuth(async (req, res) => {
        res.render('admin/oauth-callbacks', {
            env: getEnv(),
            active: 'oauth-callbacks',
            pageTitle: 'OAuth Callbacks | Washodo Ward',
            baseUrl: oauthBaseUrl(),
            callbacks: OAUTH_CALLBACKS.map((c) => ({ ...c, value: c.uri() })),
            oauth: { providers: oauthProviders() },
        });
    }));

    // Probe the Browserless connection (header pill 'Test connection' button).
    router.post('/api/admin/llm/browserless-test', async (req, res) => {
        try {
            const im = (mainApp as any)?.chatIntelligence;
            const out = await (im?.testBrowserless ? im.testBrowserless() : Promise.resolve({ ok: false, detail: 'Chat intelligence not initialized', ms: 0 }));
            res.json(out);
        } catch (error: any) {
            res.status(500).json({ ok: false, detail: error?.message || String(error), ms: 0 });
        }
    });

    router.get('/warden/moderation', requireAuth(async (req, res) => {
        const llmRepo = (mainApp as any)?.llmRepo;
        // Two independent filter sets — Flags (rule violations, `f*` params) and
        // Noteworthy Chats (`n*` params) — so each section keeps its own filters.
        const raw = (name: string, def = ''): string => {
            const v = req.query[name];
            return typeof v === 'string' && v ? String(v).slice(0, 80) : def;
        };
        const read = (verdictK: string, sortK: string, chK: string, searchK: string) => ({
            verdict: raw(verdictK, 'pending'),
            sort: raw(sortK, 'newest'),
            channel: raw(chK),
            search: raw(searchK),
        });
        const f = read('fv', 'fs', 'fch', 'fq');
        const n = read('nv', 'ns', 'nch', 'nq');
        const flags = llmRepo?.listFlags?.({ limit: 200, kind: 'flags', verdict: f.verdict, sort: f.sort, channel: f.channel || null, search: f.search || null }) || [];
        const notables = llmRepo?.listFlags?.({ limit: 200, kind: 'notable', verdict: n.verdict, sort: n.sort, channel: n.channel || null, search: n.search || null }) || [];
        const channels = llmRepo?.flagChannels?.() || [];
        res.render('admin/moderation', {
            env: getEnv(), active: 'moderation', pageTitle: 'Moderation Queue | Washodo Ward',
            flags, notables, f, n, channels,
        });
    }));

    // One flag / notable chat in detail — the deep link the MM cards point at so
    // the reader can see + manage the actual chat message, not just the queue.
    router.get('/warden/moderation/flag/:id', requireAuth(async (req, res) => {
        const llmRepo = (mainApp as any)?.llmRepo;
        const id = Number((req.params || {}).id);
        const flag = id && llmRepo?.getFlag ? llmRepo.getFlag(id) : null;
        if (!flag) {
            return res.status(404).render('admin/flag-detail', {
                env: getEnv(), active: 'moderation', pageTitle: 'Flag not found | Washodo Ward',
                flag: null, context: [],
            });
        }
        const context = llmRepo?.chatContextAround
            ? llmRepo.chatContextAround(String(flag.channel || ''), String(flag.msg_id || '') || null, 5)
            : [];
        const notable = Number(flag.rule_violation) !== 1;
        res.render('admin/flag-detail', {
            env: getEnv(), active: 'moderation',
            pageTitle: `${notable ? 'Notable Chat' : 'Flag'} #${flag.id} | Washodo Ward`,
            flag, context, notable,
        });
    }));

    // Human review: update a flag's verdict (+ optional reason) from the warden
    // UI. The verdict is reflected in the flag's Mattermost thread when known.
    router.post('/api/admin/llm/flags/:id/verdict', async (req, res) => {
        try {
            const im = (mainApp as any)?.chatIntelligence;
            if (!im?.updateFlagVerdict) return res.status(503).json({ ok: false, error: 'Chat intelligence not initialized' });
            const out = await im.updateFlagVerdict(
                Number((req.params || {}).id),
                String((req.body || {}).verdict || ''),
                String((req.body || {}).reason || '').trim() || null,
                'warden',
            );
            if (!out?.ok) return res.status(400).json({ ok: false, error: out?.error || 'could not update flag' });
            res.json({ ok: true });
        } catch (error: any) {
            res.status(500).json({ ok: false, error: error?.message || String(error) });
        }
    });

    router.post('/api/admin/llm/trigger', async (req, res) => {
        try {
            const im = (mainApp as any)?.chatIntelligence;
            if (!im) return res.status(503).json({ error: 'Chat intelligence not initialized' });
            const job = String((req.body || {}).job || 'analysis');
            if (job === 'analysis') { const r = await im.runAnalysis(); return res.json({ ok: true, ...r }); }
            if (job === 'stats') { const r = await im.runDailyStats(); return res.json({ ok: true, ...r }); }
            if (job === 'clips') {
                // Async background crawl with progress (the caption pass is slow).
                const hours = Number((req.body || {}).hours) || undefined;
                const out = await im.startClipCrawlJob({ captions: true, ...(hours ? { hours } : {}) });
                if (!out.ok) return res.status(400).json({ ok: false, error: out?.error || 'could not start crawl' });
                return res.status(202).json({ ok: true, jobId: out.jobId });
            }
            res.status(400).json({ error: 'job must be analysis | stats | clips' });
        } catch (error: any) {
            res.status(500).json({ error: 'Job failed', details: error.message });
        }
    });

    // Re-caption one clip, as an async streaming job (the per-card button on
    // /warden/clips) — returns a jobId to poll for progress (+ live token count).
    // `hint` (optional) is operator guidance woven into the caption prompt.
    router.post('/api/admin/llm/clips/:id/caption', async (req, res) => {
        try {
            const im = (mainApp as any)?.chatIntelligence;
            if (!im?.startRecaptionJob) return res.status(503).json({ ok: false, error: 'Chat intelligence not initialized' });
            const hint = String((req.body || {}).hint || '').trim().slice(0, 300) || undefined;
            const out = await im.startRecaptionJob(String((req.params || {}).id || ''), undefined, hint);
            if (!out.ok) return res.status(400).json({ ok: false, error: out?.error || 'could not start re-caption' });
            res.status(202).json({ ok: true, jobId: out.jobId });
        } catch (error: any) {
            res.status(500).json({ ok: false, error: 'Re-caption failed', details: error.message });
        }
    });

    // Progress for an in-flight background job (re-caption / frame-grab / crawl).
    router.get('/api/admin/llm/jobs/:runId', async (req, res) => {
        try {
            const im = (mainApp as any)?.chatIntelligence;
            const job = (im?.getJob ? im.getJob(String((req.params || {}).runId || '')) : null) || null;
            if (!job) return res.status(404).json({ error: 'job not found', job: null });
            res.json({ ok: true, job });
        } catch (error: any) {
            res.status(500).json({ ok: false, error: error?.message || String(error) });
        }
    });

    // "Grab frames" step: run ONLY the frame pipeline (poster + sampled frames
    // via browserless) with a full attempt log — no LLM call. Lets the
    // operator test frames first; successful frames are persisted to disk.
    router.post('/api/admin/llm/clips/:id/frames', async (req, res) => {
        try {
            const im = (mainApp as any)?.chatIntelligence;
            if (!im?.startFramesJob) return res.status(503).json({ ok: false, error: 'Chat intelligence not initialized' });
            const out = await im.startFramesJob(String((req.params || {}).id || ''));
            if (!out.ok) return res.status(400).json({ ok: false, error: out?.error || 'could not start frame grab' });
            res.status(202).json({ ok: true, jobId: out.jobId });
        } catch (error: any) {
            res.status(500).json({ ok: false, error: 'Frame grab failed', details: error.message });
        }
    });

    // Frames persisted for one clip (data/clip-frames/<clipId>/*) — the clips
    // card's "📸 Saved frames" lazy-loader reads these as base64.
    router.get('/api/admin/llm/clips/:id/frames', async (req, res) => {
        try {
            const im = (mainApp as any)?.chatIntelligence;
            if (!im?.getSavedClipFrames) return res.status(503).json({ ok: false, error: 'Chat intelligence not initialized', frames: [] });
            const frames = im.getSavedClipFrames(String((req.params || {}).id || ''));
            res.json({ ok: true, frames });
        } catch (error: any) {
            res.status(500).json({ ok: false, error: error?.message || String(error), frames: [] });
        }
    });

    // "📥 Download video": isolated browserless download of the REAL clip MP4 into
    // data/clip-videos/<clipId>.mp4 — no caption, no frame capture (the card button).
    // Downloads are gated: Copyparty must be configured AND verified first, because
    // the local MP4 is deleted right after the verified Copyparty upload.
    router.post('/api/admin/llm/clips/:id/video', async (req, res) => {
        try {
            const im = (mainApp as any)?.chatIntelligence;
            if (!im?.startVideoDownloadJob) return res.status(503).json({ ok: false, error: 'Chat intelligence not initialized' });
            const cp = await (im.copypartyStatus ? im.copypartyStatus() : Promise.resolve({ configured: false, verified: false }));
            if (!(cp?.configured && cp?.verified)) {
                return res.status(503).json({ ok: false, error: 'Downloads are disabled until Copyparty is configured and verified (Test connection).' });
            }
            const out = await im.startVideoDownloadJob(String((req.params || {}).id || ''));
            if (!out.ok) return res.status(400).json({ ok: false, error: out?.error || 'could not start video download' });
            res.status(202).json({ ok: true, jobId: out.jobId });
        } catch (error: any) {
            res.status(500).json({ ok: false, error: 'Video download failed', details: error.message });
        }
    });

    // Manual "📤 Save to Copyparty" for clips whose local MP4 predates the gate.
    router.post('/api/admin/llm/clips/:id/save', async (req, res) => {
        try {
            const im = (mainApp as any)?.chatIntelligence;
            if (!im?.saveClipToCopyparty) return res.status(503).json({ ok: false, error: 'Chat intelligence not initialized' });
            const out = await im.saveClipToCopyparty(String((req.params || {}).id || ''));
            if (!out.ok) return res.status(400).json({ ok: false, error: out?.error || 'could not save to Copyparty' });
            res.json({ ok: true, url: out.url, bytes: out.bytes });
        } catch (error: any) {
            res.status(500).json({ ok: false, error: 'Copyparty save failed', details: error.message });
        }
    });

    // Copyparty admin config card: status / save / test.
    router.get('/api/admin/copyparty/status', async (req, res) => {
        try {
            const im = (mainApp as any)?.chatIntelligence;
            const out = await (im?.copypartyStatus ? im.copypartyStatus() : Promise.resolve({ configured: false, verified: false, verifiedAt: null, serverUrl: '', publicBase: '', share: '', shareBase: '', user: '', userSource: '', envFolder: '', error: 'Chat intelligence not initialized' }));
            res.json({ ok: true, ...out });
        } catch (error: any) {
            res.status(500).json({ ok: false, error: error?.message || String(error) });
        }
    });

    router.post('/api/admin/copyparty/config', async (req, res) => {
        try {
            const im = (mainApp as any)?.chatIntelligence;
            if (!im?.saveCopypartyConfig) return res.status(503).json({ ok: false, error: 'Chat intelligence not initialized' });
            const out = await im.saveCopypartyConfig({
                serverUrl: String((req.body || {}).server_url || '').trim(),
                share: String((req.body || {}).share || '').trim(),
                publicBase: String((req.body || {}).public_base || '').trim(),
                authMode: Number((req.body || {}).usernames) === 1 ? 'username' : 'password',
            });
            if (!out.ok) return res.status(400).json({ ok: false, error: out.error || 'invalid config' });
            res.json({ ok: true, ...(out.reverify ? { reverify: true } : {}) });
        } catch (error: any) {
            res.status(500).json({ ok: false, error: error?.message || String(error) });
        }
    });

    router.post('/api/admin/copyparty/test', async (req, res) => {
        try {
            const im = (mainApp as any)?.chatIntelligence;
            if (!im?.testCopyparty) return res.status(503).json({ ok: false, detail: 'Chat intelligence not initialized' });
            const out = await im.testCopyparty();
            res.json(out);
        } catch (error: any) {
            res.status(500).json({ ok: false, detail: error?.message || String(error) });
        }
    });

    // Saved MP4 state for one clip (exists/bytes/name) — the clips card pill.
    router.get('/api/admin/llm/clips/:id/video/status', async (req, res) => {
        try {
            const im = (mainApp as any)?.chatIntelligence;
            if (!im?.getSavedClipVideo) return res.status(503).json({ ok: false, error: 'Chat intelligence not initialized', exists: false, bytes: 0, name: '' });
            res.json({ ok: true, ...im.getSavedClipVideo(String((req.params || {}).id || '')) });
        } catch (error: any) {
            res.status(500).json({ ok: false, error: error?.message || String(error), exists: false, bytes: 0, name: '' });
        }
    });

    // Serve the saved clip MP4 as an attachment download.
    router.get('/api/admin/llm/clips/:id/video', async (req, res) => {
        try {
            const im = (mainApp as any)?.chatIntelligence;
            if (!im?.getSavedClipVideo) return res.status(503).json({ ok: false, error: 'Chat intelligence not initialized' });
            const info = im.getSavedClipVideo(String((req.params || {}).id || ''));
            if (!info.exists) return res.status(404).json({ ok: false, error: 'no saved video for this clip yet' });
            res.download(path.join(process.cwd(), 'data', 'clip-videos', info.name), info.name);
        } catch (error: any) {
            res.status(500).json({ ok: false, error: error?.message || String(error) });
        }
    });

    // Editor status: which eligible channels accept official clip-download URLs
    // for the connected clips:edit account (cached 6h; refresh to re-probe).
    router.get('/api/admin/llm/clips/editors', async (req, res) => {
        try {
            const im = (mainApp as any)?.chatIntelligence;
            const out = await (im?.editorStatus ? im.editorStatus() : Promise.resolve({ connected: false, missingScope: false, scopes: [], editor: [], notEditor: [], unchecked: [], checkedAt: 0, error: 'Chat intelligence not initialized' }));
            res.json({ ok: true, ...out });
        } catch (error: any) {
            res.status(500).json({ ok: false, error: error?.message || String(error) });
        }
    });

    router.post('/api/admin/llm/clips/editors/refresh', async (req, res) => {
        try {
            const im = (mainApp as any)?.chatIntelligence;
            const out = await (im?.refreshEditorStatus ? im.refreshEditorStatus() : Promise.resolve({ connected: false, missingScope: false, scopes: [], editor: [], notEditor: [], unchecked: [], checkedAt: 0, error: 'Chat intelligence not initialized' }));
            res.json({ ok: true, ...out });
        } catch (error: any) {
            res.status(500).json({ ok: false, error: error?.message || String(error) });
        }
    });

    router.post('/api/admin/llm/clips/editors/disconnect', async (req, res) => {
        try {
            await stateRepo?.setBotSetting?.('twitch_clips_token', '').catch(() => null);
            (mainApp as any)?.chatIntelligence?.clearClipsCredential?.();
            res.json({ ok: true });
        } catch (error: any) {
            res.status(500).json({ ok: false, error: error?.message || String(error) });
        }
    });

    // Probe whether a Mattermost config's bot can upload FILES to the given
    // channel (the clip screen-grab attachments need the bot in the channel +
    // upload_file). '⬆ test upload' on the Where-messages-go picks.
    router.post('/api/admin/mattermost/upload-test', async (req, res) => {
        try {
            const serverUrl = String((req.body || {}).server_url || '').trim().replace(/\/$/, '');
            const channelId = String((req.body || {}).channel_id || '').trim();
            const configs = (await stateRepo.getMattermostConfigs().catch(() => [])) || [];
            const cfg = configs.find((c: any) => String(c.server_url || '').trim().replace(/\/$/, '') === serverUrl && String(c.channel_id || '').trim() === channelId)
                || configs.find((c: any) => String(c.server_url || '').trim().replace(/\/$/, '') === serverUrl);
            if (!serverUrl || !channelId || !cfg?.bot_token) {
                return res.status(400).json({ ok: false, detail: 'No Mattermost config with a bot token for that server/channel' });
            }
            // 1×1 PNG — tiny but exercises the exact upload path the frames use.
            const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
            const form = new FormData();
            const bytes = new Uint8Array(PNG_1PX.byteLength);
            bytes.set(PNG_1PX);
            form.append('files', new Blob([bytes], { type: 'image/png' }), 'upload-test.png');
            const r = await axios.post(
                `${serverUrl}/api/v4/files?channel_id=${encodeURIComponent(channelId)}`,
                form,
                { headers: { Authorization: `Bearer ${cfg.bot_token}` }, timeout: 15000, maxBodyLength: 4 * 1024 * 1024 },
            ).catch((e: any) => e);
            const status = r?.response?.status ?? r?.status ?? 0;
            if (status >= 200 && status < 300) {
                const n = Array.isArray(r?.data?.file_infos) ? r.data.file_infos.length : 0;
                return res.json({ ok: n > 0, status, detail: n > 0 ? `Upload OK — the bot can attach files here (${n} file accepted)` : 'Upload responded but returned no file_infos' });
            }
            const msg = String((r?.response?.data?.message) || r?.message || `no response (${r?.code || '?'})`).slice(0, 200);
            const hint = status === 403
                ? ' — add the bot as a channel member (Invite People → the bot) and/or allow Upload files in Channel Permissions.'
                : '';
            return res.json({ ok: false, status, detail: `HTTP ${status} — ${msg}${hint}` });
        } catch (error: any) {
            res.status(500).json({ ok: false, detail: error?.message || String(error) });
        }
    });

    // Chat captured in the window around a clip (the lazily-loaded block).
    router.get('/api/admin/llm/clips/:id/chat', async (req, res) => {
        try {
            const im = (mainApp as any)?.chatIntelligence;
            if (!im?.getClipChat) return res.status(503).json({ error: 'Chat intelligence not initialized', messages: [] });
            const messages = await im.getClipChat(String((req.params || {}).id || ''));
            res.json({ messages });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to load clip chat', details: error.message, messages: [] });
        }
    });

    // On-demand per-channel re-scan: fresh recap + not-yet-flagged flags.
    router.post('/api/admin/llm/analysis/:channel', async (req, res) => {
        try {
            const im = (mainApp as any)?.chatIntelligence;
            if (!im?.rerunChannel) return res.status(503).json({ error: 'Chat intelligence not initialized' });
            const out = await im.rerunChannel(String((req.params || {}).channel || ''));
            if (!out?.ok) return res.status(400).json({ ok: false, ...out });
            res.json(out);
        } catch (error: any) {
            res.status(500).json({ error: 'Re-run failed', details: error.message });
        }
    });

    router.get('/warden/mattermost', requireAuth(async (req, res) => {
        const configs = await stateRepo.getMattermostConfigs();
        // Crew channel info (read-only here — the control lives in the
        // "Where messages go" card on this page / Chat Rules).
        const volume = await loadLiveAlertsTuning(stateRepo).catch(() => null);
        const rows = ((await stateRepo.getActionChannels().catch(() => [])) || []) as any[];
        const actionChannels: Record<string, any[]> = { crew: [], signup: [], live: [], youtube: [], moderation: [], errors: [], clips: [] };
        for (const r of rows || []) {
            const key = String(r?.action || '');
            if (!key) continue;
            if (!actionChannels[key]) actionChannels[key] = [];
            actionChannels[key].push(r);
        }
        res.render('admin/mattermost', { env: getEnv(), active: 'mattermost', pageTitle: 'Mattermost Configs | Washodo Ward', configs, volume, actionChannels });
    }));

    router.get('/warden/webhooks', requireAuth(async (req, res) => {
        const webhooks = await stateRepo.getWebhooks();
        res.render('admin/webhooks', { env: getEnv(), active: 'webhooks', pageTitle: 'Webhooks | Washodo Ward', webhooks });
    }));

    router.get('/warden/broadcasts', requireAuth(async (req, res) => {
        const announcements = await stateRepo.getAnnouncements();
        const todayISO = new Date().toISOString().slice(0, 10);
        const hydrated = (announcements || []).map((a: any) => {
            let nextRun: string | null = null;
            let nextRunIso: string | null = null;
            if (a.cron_schedule) {
                try {
                    // cron-parser returns its own CronDate (a Date subclass with
                    // narrower typing) — treat it opaquely and stringify.
                    const nd: any = cronParser.parse(a.cron_schedule).next();
                    nextRun = nd.toString();
                    nextRunIso = nd.toISOString();
                } catch { nextRun = null; nextRunIso = null; }
            }
            let cronExplain: string | null = null;
            if (a.cron_schedule) {
                try { cronExplain = cronToString(a.cron_schedule); } catch { cronExplain = null; }
            }
            // "M H * * *" (minute, hour, rest-daily) → "HH:MM" in UTC. The list
            // pill shows both zones: "At 9:38 AM local (17:38 UTC)"; more complex
            // crons fall back to the plain cronstrue explanation.
            const cronUtc = (() => {
                const m = String(a.cron_schedule || '').trim().match(/^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/);
                if (!m) return null;
                return `${String(m[2]).padStart(2, '0')}:${String(m[1]).padStart(2, '0')}`;
            })();
            // Date-window check: an announcement only counts as schedulable
            // when today is inside its start→end range (when either is set).
            let inWindow = true;
            if (a.start_date && todayISO < String(a.start_date).slice(0, 10)) inWindow = false;
            if (a.end_date && todayISO > String(a.end_date).slice(0, 10)) inWindow = false;
            return {
                id: a.id,
                text: a.text,
                is_active: Boolean(a.is_active),
                is_schedule: Number(a.is_schedule) === 1,
                discord_enabled: Boolean(a.discord_enabled),
                mattermost_enabled: Boolean(a.mattermost_enabled),
                twitch_enabled: Boolean(a.twitch_enabled),
                cron_schedule: a.cron_schedule || null,
                cron_explain: cronExplain,
                cron_utc: cronUtc,
                start_date: a.start_date || null,
                end_date: a.end_date || null,
                start_date_only: a.start_date ? String(a.start_date).slice(0, 10) : null,
                end_date_only: a.end_date ? String(a.end_date).slice(0, 10) : null,
                in_window: inWindow,
                order_index: a.order_index || 0,
                next_run: nextRun,
                next_run_iso: nextRunIso,
                last_sent_at: a.last_sent_at || null,
                last_sent_summary: a.last_sent_summary || null,
            };
        });
        res.render('admin/broadcasts', { env: getEnv(), active: 'broadcasts', pageTitle: 'Community Broadcasts | Washodo Ward', announcements: hydrated });
    }));

    router.get('/warden/broadcasts/new', requireAuth(async (req, res) => {
        const mmConfigs = await stateRepo.getMattermostConfigs().catch(() => [])
            .then((rows: any[]) => (rows || []).filter((c: any) => Number(c.is_active) !== 0 && c.bot_token && c.server_url));
        res.render('admin/announcement-form', { env: getEnv(), active: 'broadcasts', pageTitle: 'New Announcement | Washodo Ward', ann: null, mmConfigs, mmTargets: [] });
    }));

    router.get('/warden/broadcasts/:id/edit', requireAuth(async (req, res) => {
        const id = parseInt(String(req.params.id || ''), 10);
        const ann = (await stateRepo.getAnnouncements()).find((a: any) => a.id === id) || null;
        const mmConfigs = await stateRepo.getMattermostConfigs().catch(() => [])
            .then((rows: any[]) => (rows || []).filter((c: any) => Number(c.is_active) !== 0 && c.bot_token && c.server_url));
        const mmTargets = ann ? stateRepo.announcementMattermostTargets(ann) : [];
        res.render('admin/announcement-form', { env: getEnv(), active: 'broadcasts', pageTitle: 'Edit Announcement | Washodo Ward', ann, mmConfigs, mmTargets });
    }));

    router.get('/warden/analytics', requireAuth(async (req, res) => {
        const report = await analyticsReport(wd());
        const trendSvg = buildTrendSvg(report.snapshots);
        const volume = await stateRepo.getNotificationVolume(14).catch(() => []);
        res.render('admin/analytics', {
            env: getEnv(), active: 'analytics', pageTitle: 'Network Analytics | Washodo Ward',
            summary: report.summary, followers: report.followers, discord: report.discord,
            youtube: report.youtube, snapshots: report.snapshots, trendSvg,
            twitchStreams: report.twitchStreams || [], liveSessions: report.liveSessions || [],
            volume,
        });
    }));

    router.get('/warden/system', requireAuth(async (req, res) => {
        const runtime = {
            'App Environment': process.env.APP_ENV || 'development',
            'Database': process.env.DATABASE_PATH || './data/streamers.db',
            'Poll Interval': process.env.CHECK_INTERVAL || '*/5 * * * *',
            'Metrics Interval': process.env.METRICS_COLLECT_INTERVAL || '0 * * * *',            'Base URL': process.env.BASE_URL || '—',
        };
        // Email budget snapshot (Resend free-tier monitor): today's sends vs. the
        // daily cap + per-kind breakdown + the newest rows. Monitor-only.
        const mailSvc = (mainApp as any)?.mailSettingsService;
        const smtpConfigured = mailSvc ? mailSvc.isConfigured() : Boolean(process.env.SMTP_HOST);
        const emailLogRepo = (mainApp as any)?.emailLogRepo;
        let emailBudget: any = null;
        if (emailLogRepo?.summaryForDay) {
            try {
                const day = new Date().toISOString().slice(0, 10);
                const cap = mailSvc?.getDailyCap ? mailSvc.getDailyCap() : Math.max(1, Number(process.env.EMAIL_DAILY_CAP) || 100);
                const summary = emailLogRepo.summaryForDay(day);
                const sent = summary.sent;
                emailBudget = {
                    day,
                    cap,
                    ...summary,
                    byKind: emailLogRepo.byKindForDay ? emailLogRepo.byKindForDay(day) : [],
                    recent: emailLogRepo.recentSends ? emailLogRepo.recentSends(8) : [],
                    remaining: Math.max(0, cap - sent),
                    pct: Math.round((sent / cap) * 100),
                };
            } catch (err: any) {
                Logger.warn('WARDEN_SYSTEM', `Email budget snapshot failed | Context: ${err?.message || err}`);
            }
        }
        res.render('admin/system', {
            env: getEnv(), active: 'system', pageTitle: 'System Tools | Washodo Ward', runtime, db: await dbHealth(stateRepo),
            email: {
                smtpConfigured,
                from: mailSvc ? mailSvc.getFrom() : (process.env.EMAIL_FROM || 'Washodo Friends <no-reply@washodo.tv>'),
                mode: smtpConfigured ? 'smtp' : 'dev-transport',
                settings: mailSvc ? mailSvc.toPageModel() : null,
            },
            emailBudget,
            stripe: {
                configured: Boolean(process.env.STRIPE_SECRET_KEY),
                supporterPrice: Boolean(process.env.STRIPE_PRICE_SUPPORTER),
                vipPrice: Boolean(process.env.STRIPE_PRICE_VIP),
                webhookSecret: Boolean(process.env.STRIPE_WEBHOOK_SECRET),
            },
            koFi: koFiConfig(),
        });
    }));

    // Panel-editable SMTP settings (host/port/user/from/daily cap). The password
    // is a secret and is intentionally NOT here — it stays in .env (SMTP_PASS).
    router.post('/api/admin/email/settings', async (req, res) => {
        const service = (mainApp as any)?.mailSettingsService;
        if (!service) return res.status(400).json({ error: 'Mail settings service is not wired up.' });
        const smtpHost = String(req.body?.smtpHost || '').trim();
        const smtpPort = Number(req.body?.smtpPort);
        const smtpUser = String(req.body?.smtpUser || '').trim();
        const emailFrom = String(req.body?.emailFrom || '').trim();
        const dailyCap = Number(req.body?.dailyCap);
        if (smtpHost && !/^[a-z0-9.:-]+$/i.test(smtpHost)) {
            return res.status(400).json({ error: 'SMTP host looks invalid (hostname or IP, e.g. smtp.resend.com).' });
        }
        if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) {
            return res.status(400).json({ error: 'SMTP port must be an integer 1–65535.' });
        }
        if (emailFrom && !/<[^<>]+@[^<>]+>/.test(emailFrom) && !/^[^\s@]+@[^\s@]+$/.test(emailFrom)) {
            return res.status(400).json({ error: 'From must look like "Name <addr@domain>" or addr@domain.' });
        }
        if (!Number.isFinite(dailyCap) || dailyCap < 1 || dailyCap > 1_000_000) {
            return res.status(400).json({ error: 'Daily cap must be a positive number.' });
        }
        try {
            service.save({ smtpHost, smtpPort, smtpUser, emailFrom, dailyCap: Math.floor(dailyCap) });
            return res.json({ ok: true, settings: service.toPageModel(), smtpConfigured: service.isConfigured() });
        } catch (err: any) {
            Logger.error('WARDEN_MAIL', `Save mail settings failed | Context: ${err?.message || err}`);
            return res.status(500).json({ error: `Save failed: ${err?.message || err}` });
        }
    });

    router.get('/warden/logs', requireAuth((req, res) => {
        const type = typeof req.query.type === 'string' ? req.query.type : undefined;
        const logs = Logger.getLogs(type);
        res.render('admin/logs', { env: getEnv(), active: 'logs', pageTitle: 'Application Logs | Washodo Ward', logs, type: type || '' });
    }));

    // Captured Twitch chat history (admin viewer). Channel select + text
    // search + cursor paging over chat_messages (30-day retention).
    router.get('/warden/chat-history', requireAuth(async (req, res) => {
        const channel = typeof req.query.channel === 'string' ? String(req.query.channel).toLowerCase().replace(/^#/, '') : '';
        const q = typeof req.query.q === 'string' ? String(req.query.q).trim() : '';
        const before = req.query.before ? Number(req.query.before) : null;
        const limit = 50;

        let chatChannels: string[] = [];
        try {
            const streamers = await stateRepo.getStreamers();
            const names: string[] = (streamers || [])
                .filter((s: any) => String(s.platform || 'twitch') !== 'youtube')
                .map((s: any) => String(s.username || '').toLowerCase().replace(/^#/, '').trim())
                .filter((u: string) => Boolean(u));
            chatChannels = [...new Set(names)].sort();
        } catch { /* fall through with empty list */ }

        const activeChannel = channel || chatChannels[0] || '';
        const messages = activeChannel
            ? await stateRepo.getChatMessages({ channel: activeChannel, limit, beforeRowId: before, q: q || null }).catch(() => [])
            : [];

        res.render('admin/chat-history', {
            env: getEnv(), active: 'chat-history', pageTitle: 'Twitch Chat History | Washodo Ward',
            chatChannels, channel: activeChannel, q, messages,
            nextBefore: messages.length === limit ? messages[messages.length - 1].id : null,
            hasBefore: Boolean(before),
        });
    }));

    // Chat-rule settings + behaviour documentation for the bot (Discord & Mattermost).
    router.get('/warden/bot', requireAuth(async (req, res) => {
        const settings = await loadChatConfig(stateRepo);
        const welcomeSettings = await loadWelcome247Config(stateRepo).catch(() => ({ enabled: true, message: DEFAULT_WELCOME_247_MESSAGE }));
        const welcomeFlavorOn = (await stateRepo.getBotSetting('welcome247_flavor').catch(() => null))?.value === '1';
        const chatbot = await chatbotService.status().catch(() => ({ connected: false, reason: 'Could not load chatbot status' }));
        const runner = await (mainApp?.twitchChatClient?.getStatus?.().catch(() => ({})) || Promise.resolve({}));
        let modded: any[] = [];
        let awaitingMod: any[] = [];
        try {
            const streamers = await stateRepo.getStreamers();
            const chatRows = (streamers || [])
                .filter((s: any) => s && String(s.platform || 'twitch') !== 'youtube' && Number(s.chat_bot) !== 0 && String(s.username || '').trim())
                .map((s: any) => {
                    // Manual override wins over auto-detection (0 = auto).
                    const override = Number(s.mod_override);
                    return {
                        username: String(s.username).toLowerCase(),
                        is247: String(s.category || '').toLowerCase() === '247',
                        modStatus: override === 1 ? true : override === 2 ? false : Number(s.mod_status) === 1,
                        modCheckedAt: s.mod_checked_at || null,
                        modOverride: override || 0,
                    };
                });
            modded = chatRows.filter((r: any) => r.modStatus);
            awaitingMod = chatRows.filter((r: any) => !r.modStatus);
        } catch { /* fall through with empty lists */ }
        // Command table: derived from the shared responder's per-platform gating
        // so the panel can never drift from what each platform actually answers.
        const COMMAND_ROWS: Array<{ command: string; desc: string }> = [
            { command: '!status', desc: 'Bot health and tracking summary.' },
            { command: '!streamers', desc: 'Lists all tracked streamers and their status.' },
            { command: '!live', desc: 'Who is live right now.' },
            { command: '!check', desc: 'Checks a specific streamer&rsquo;s status.' },
            { command: '!uptime', desc: 'How long a streamer has been live.' },
            { command: '!schedule', desc: 'Shows the currently-active Broadcasts announcements.' },
            { command: '!digest', desc: 'Shows the most recent YouTube digest (read-only).' },
            { command: '!setup', desc: 'Creates the 📯-ward-bot announcement channel.' },
            { command: '!support', desc: 'Shares the Washodo Ko-fi page (tip / membership).' },
            { command: '!privacy', desc: 'Privacy policy and terms.' },
            { command: '!help', desc: 'Shows this command list in chat.' },
        ];
        const commandRows = COMMAND_ROWS.map((row) => {
            const keyword = String(row.command).replace(/^!/, '');
            const platforms: string[] = [];
            if (isCommandAllowed('discord', keyword)) platforms.push('Discord');
            if (isCommandAllowed('mattermost', keyword)) platforms.push('Mattermost');
            if (isCommandAllowed('twitch', keyword)) platforms.push('Twitch');
            return { command: row.command, desc: row.desc, platforms };
        });

        // Mattermost targets power the crew-channel dropdown (batch collab check).
        const mattermostConfigs = await stateRepo.getMattermostConfigs();
        // The canonical crew channel now lives on the "Where messages go" card
        // (action 'crew'); surface it here so the Chat Rules page stays truthful.
        const crewRows = (await stateRepo.getActionChannels?.('crew').catch(() => [])) || [];

        // --- Recap status: when each target last sent its 'friends' digest /
        // '247' recap and when it is next due — so "did the digest go out?" is
        // answerable without log digging. '247' is a plain timer; 'friends' is
        // change-driven (it can fire sooner than the heartbeat when there's news).
        // Every ACTIVE target is shown (even when it never sent — that's a
        // "never" row, which is exactly the "not receiving" signal), plus any
        // historical rows for targets no longer active.
        let recapStatus: Array<{ platform: string; kind: string; target: string; targetId: string; lastSent: string; listing: string; next: string }> = [];
        try {
            const volume0 = await loadLiveAlertsTuning(stateRepo).catch(() => null);
            const recapRows = (await stateRepo.getRecapOverview?.().catch(() => [])) || [];
            const recapByKey: Map<string, any> = new Map(recapRows.map((r: any) => [`${r.platform}|${r.target_id}|${r.kind}`, r]));
            const discordIntegrations = (await stateRepo.getDiscordIntegrations().catch(() => [])) || [];
            const mmConfigs = (await stateRepo.getMattermostConfigs().catch(() => [])) || [];
            const discordLabels = new Map<string, string>(discordIntegrations.map((c: any) => [String(c?.channel_id || ''), `Server …${String(c?.guild_id || '').slice(-6)}`]));
            const mmLabels = new Map<string, string>(mmConfigs.map((c: any) => [String(c?.channel_id || ''), String(c?.label || c?.server_url || 'MM').replace(/^https?:\/\//, '')]));

            const activeTargets: Array<{ platform: string; targetId: string }> = [
                ...(((await mainApp?.discordNotifier?.getActiveTwitchTargetIds?.().catch(() => [])) || []) as string[]).map((id) => ({ platform: 'discord', targetId: String(id) })),
                ...(((await mainApp?.mattermostNotifier?.getActiveLiveTargetIds?.().catch(() => [])) || []) as string[]).map((id) => ({ platform: 'mattermost', targetId: String(id) })),
            ];
            const kinds = ['friends', '247'];
            const entries: Array<{ platform: string; targetId: string; kind: string; row: any }> = [];
            for (const t of activeTargets) {
                for (const kind of kinds) {
                    entries.push({ platform: t.platform, targetId: t.targetId, kind, row: recapByKey.get(`${t.platform}|${t.targetId}|${kind}`) || null });
                }
            }
            for (const [, row] of recapByKey) {
                const key = `${row.platform}|${row.target_id}|${row.kind}`;
                if (!entries.some((e) => `${e.platform}|${e.targetId}|${e.kind}` === key && e.row)) {
                    entries.push({ platform: String(row.platform), targetId: String(row.target_id), kind: String(row.kind), row });
                }
            }

            const minsLeft = (iso: string | null, windowMinutes: number): number | null => {
                if (!iso) return null;
                const ts = new Date(iso).getTime();
                if (!Number.isFinite(ts)) return null;
                return Math.ceil((ts + windowMinutes * 60000 - Date.now()) / 60000);
            };
            const rel = (iso: string | null): string => {
                if (!iso) return 'never';
                const ts = new Date(iso).getTime();
                if (!Number.isFinite(ts)) return '?';
                const mins = Math.max(0, Math.round((Date.now() - ts) / 60000));
                if (mins < 1) return 'just now';
                if (mins < 60) return `${mins}m ago`;
                const h = Math.floor(mins / 60);
                return h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h ago` : `${h}h ${mins % 60}m ago`;
            };

            recapStatus = entries.map((e) => {
                const isDiscord = e.platform === 'discord';
                let listing = '—';
                let next = '—';
                if (e.kind === 'friends') {
                    if (e.row?.last_snapshot) {
                        try { listing = `${Object.keys(JSON.parse(e.row.last_snapshot)).length} live`; } catch { listing = '—'; }
                    }
                    if (!e.row?.last_sent_at) next = 'fires on first news';
                    else {
                        const m = minsLeft(e.row.last_sent_at, volume0?.friendsDigestHeartbeatMinutes ?? 1440);
                        next = m === null ? '—' : m <= 0 ? 'heartbeat overdue' : `≤ ${m}m (sooner with news)`;
                    }
                } else if (e.kind === '247') {
                    listing = 'daily recap';
                    if (!e.row?.last_sent_at) next = 'due now (never sent)';
                    else {
                        const m = minsLeft(e.row.last_sent_at, volume0?.alwaysOnMinutes ?? 1440);
                        next = m === null ? '—' : m <= 0 ? 'due now' : `in ${m}m`;
                    }
                } else {
                    listing = String(e.kind || '');
                }
                const label = isDiscord ? discordLabels.get(e.targetId) : mmLabels.get(e.targetId);
                return {
                    platform: isDiscord ? 'Discord' : 'Mattermost',
                    kind: e.kind,
                    target: label || e.targetId,
                    targetId: e.targetId,
                    lastSent: rel(e.row?.last_sent_at || null),
                    listing,
                    next,
                };
            }).sort((a, b) => (a.kind === b.kind ? (a.platform < b.platform ? -1 : 1) : a.kind === 'friends' ? -1 : 1));
        } catch (recapErr: any) {
            Logger.warn('Warden', `Recap status failed — page still renders | Context: ${recapErr?.message || recapErr}`);
        }
        // Per-server Chat-back overrides for the panel: each connected server
        // with its RESOLVED settings (defaults + overrides), its stored
        // override state, and its text channels for the allowlist picker.
        // Best-effort — the page renders even when Discord/runner lookups fail.
        let discordChatGuilds: any[] = [];
        try {
            const { integrations } = await prepDiscord(wd());
            const notifier = (mainApp as any)?.discordNotifier;
            discordChatGuilds = await Promise.all((integrations || []).map(async (integration: any) => {
                const guildId = String(integration.guild_id || '');
                let allChannels: Array<{ id: string, name: string }> = [];
                if (notifier?.getGuildChannels && guildId) {
                    try {
                        allChannels = (await notifier.getGuildChannels(guildId, integration.bot_token || process.env.DISCORD_BOT_TOKEN)) || [];
                    } catch { allChannels = []; }
                }
                const cfg = await loadChatConfig(stateRepo, { guildId }).catch(() => null) || settings;
                // Stored override on the row (channels: undefined=inherit,
                // 'none'=nowhere, array=allowlist).
                let storedChannels: 'none' | string[] | undefined;
                try {
                    const raw = integration.chat_channels;
                    if (raw === 'none') storedChannels = 'none';
                    else if (typeof raw === 'string' && raw.trim()) {
                        const arr = JSON.parse(raw);
                        if (Array.isArray(arr)) storedChannels = arr.filter((c: any) => typeof c === 'string' && c);
                    }
                } catch { /* malformed — treat as inherit */ }
                const customized = integration.chat_enabled != null
                    || integration.chat_channels != null
                    || integration.chat_mentioned != null
                    || integration.chat_pleasantries != null
                    || integration.chat_cooldown != null;
                return {
                    guildId,
                    serverName: String(integration.serverName || integration.guild_id || guildId),
                    serverIcon: integration.serverIcon || null,
                    customized,
                    enabled: cfg.enabled,
                    mentioned: cfg.mentioned,
                    pleasantries: cfg.pleasantries,
                    cooldownSeconds: cfg.cooldownSeconds,
                    channelsMode: storedChannels === 'none' ? 'none' : (Array.isArray(storedChannels) ? 'list' : 'default'),
                    selectedChannels: Array.isArray(storedChannels) ? storedChannels : [],
                    allChannels,
                };
            }));
        } catch (chatGuildErr: any) {
            Logger.warn('Warden', `Per-server chat overrides failed — page still renders | Context: ${chatGuildErr?.message || chatGuildErr}`);
        }
        res.render('admin/bot', {
            env: getEnv(), active: 'bot', pageTitle: 'Chat Rules | Washodo Ward',
            settings,
            welcomeSettings,
            welcomeFlavorOn,
            volume: await loadLiveAlertsTuning(stateRepo).catch(() => null),
            mattermostConfigs,
            crewRows,
            recapStatus,
            chatbot,
            runner,
            modded,
            awaitingMod,
            commandRows,
            discordChatGuilds,
            baseUrl: process.env.BASE_URL || 'https://friends.washodo.tv',
            callbackUri: twitchChatbotRedirectUri(),
        });
    }));

    // Free-tier post interactions moderation (comments + reactions).
    router.get('/warden/posts', requireAuth(async (req, res) => {
        const interactionsRepo = (mainApp as any)?.interactionsRepo;
        const comments = interactionsRepo?.listRecentComments ? await interactionsRepo.listRecentComments(100) : [];
        const reactions = interactionsRepo?.listReactionSummary ? await interactionsRepo.listReactionSummary(100) : [];
        res.render('admin/posts', { env: getEnv(), active: 'posts', pageTitle: 'Posts & Comments | Washodo Ward', comments, reactions });
    }));

    router.post('/api/admin/posts/comments/:id/hide', async (req, res) => {
        const interactionsRepo = (mainApp as any)?.interactionsRepo;
        if (!interactionsRepo?.hideComment) return res.status(500).json({ error: 'Interactions are not enabled on this instance.' });
        const ok = await interactionsRepo.hideComment(Number(req.params.id));
        if (!ok) return res.status(404).json({ error: 'Comment not found.' });
        res.json({ ok: true });
    });

    // Live-alert volume tuning (all DB-driven; no env vars).
    router.post('/api/admin/notifications/volume', async (req, res) => {        try {
            const body = req.body || {};
            const patch: Partial<import('../utils/liveAlerts').LiveAlertsTuning> = {};
            const n = (v: unknown): number | null => (v === undefined || v === null || v === '') ? null : Number(v);
            if (body.batchingEnabled !== undefined) patch.batchingEnabled = Number(body.batchingEnabled) === 1;
            const windowMin = n(body.batchWindowMin); if (windowMin !== null) patch.batchWindowMin = windowMin;
            const soloGrace = n(body.soloGraceMin); if (soloGrace !== null) patch.soloGraceMin = soloGrace;
            const threshold = n(body.batchThreshold); if (threshold !== null) patch.batchThreshold = threshold;
            const recurring = n(body.recurringMinutes); if (recurring !== null) patch.recurringMinutes = recurring;
            const alwaysOn = n(body.alwaysOnMinutes); if (alwaysOn !== null) patch.alwaysOnMinutes = alwaysOn;
            const friends = n(body.friendsDigestMinutes); if (friends !== null) patch.friendsDigestMinutes = friends;
            const heartbeat = n(body.friendsDigestHeartbeatMinutes); if (heartbeat !== null) patch.friendsDigestHeartbeatMinutes = heartbeat;
            const quiet = n(body.friendsDigestQuietMinutes); if (quiet !== null) patch.friendsDigestQuietMinutes = quiet;
            if (body.crewChannel !== undefined) patch.crewChannel = String(body.crewChannel).trim();
            await saveLiveAlertsTuning(stateRepo, patch);
            res.json({ ok: true });
        } catch (err: any) {
            res.status(400).json({ error: `Could not save tuning: ${err?.message || err}` });
        }
    });

    // Send a sample batch collab-check ("more coming?") question to the crew
    // channel — verifies the bot token + channel without waiting for a real
    // 2+ go-live batch. Uses the exact same posting path as the live batch
    // (askCrew → MattermostNotifier.postToChannel), including the fallback to
    // the first active target when no crew channel is set.
    router.post('/api/admin/notifications/crew-test', async (req, res) => {
        try {
            const tuning = await loadLiveAlertsTuning(stateRepo);
            // Prefer the 'crew' action row ("Where messages go" on Mattermost
            // Configs); fall back to the legacy tuning value, then auto.
            const crewRows = (await stateRepo.getActionChannels?.('crew').catch(() => [])) || [];
            let channel = crewRows.length ? String(crewRows[0]?.channel_id || '').trim() : '';
            if (!channel) channel = String(tuning.crewChannel || '').trim();
            if (!channel) channel = (await mainApp?.mattermostNotifier?.getFirstActiveChannelId?.().catch(() => null) || '');
            if (!channel) {
                return res.status(400).json({ error: 'No crew channel is assigned — pick one under "Where messages go" on Mattermost Configs.' });
            }
            const env = process.env.APP_ENV;
            const prefix = (env && env !== 'production') ? `[${env.toUpperCase()}] ` : '';
            // Same rich crew-check card the real batch posts ('So far… more
            // coming?' with the batch explanation), sample names clearly marked.
            const content = buildCrewCheckContent(
                [{ displayName: 'Aether' }, { displayName: 'Binho' }],
                { test: true, sharedChat: false },
            );
            const message = `${prefix}${content.message}`;
            const ok = crewRows.length
                ? await mainApp?.mattermostNotifier?.postToChannelByServer?.(String(crewRows[0]?.server_url || ''), channel, message, content.attachments)
                : await mainApp?.mattermostNotifier?.postToChannel?.(channel, message, content.attachments);
            if (!ok) {
                return res.status(502).json({ error: 'Failed to post the test question — check the "MattermostNotifier" logs.' });
            }
            // Arm a simulated crew check on that channel: for the next few
            // minutes a "@wardbot yes"/"no" reply gets the same responses a
            // real batch would give (verified end-to-end without a go-live).
            const armed = await mainApp?.interactiveReceiver?.armCrewTest?.(channel, 5 * 60_000) || false;
            res.json({ ok: true, channel, armed });
        } catch (error: any) {
            Logger.error('Warden MM', `Crew test failed: ${error.message}`);
            res.status(500).json({ error: error.message || 'Crew test failed' });
        }
    });

    // Twitch chatbot OAuth — start the consent flow (browser redirect, signed
    // in as the dedicated bot account).
    router.get('/api/twitch-chatbot/authorize', requireAuth(async (_req, res) => {
        res.redirect(chatbotService.authorizeUrl());
    }));

    // Reconnect the chat-runner with the just-stored chatbot tokens (also
    // invoked by the OAuth callback route after a successful code exchange).
    router.post('/api/admin/twitch-chatbot/reload', requireAuth(async (_req, res) => {
        const ok = await mainApp?.twitchChatClient?.reload?.() || false;
        res.json({ success: ok });
    }));

    // Forget the chatbot → runner drops to anonymous read-only automatically.
    router.post('/api/admin/twitch-chatbot/disconnect', requireAuth(async (_req, res) => {
        try {
            await chatbotService.disconnect();
            await mainApp?.twitchChatClient?.reload?.().catch(() => { /* non-critical */ });
            res.json({ success: true });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to disconnect chatbot', details: error?.message });
        }
    }));

    // Re-query the runner's per-channel moderator lists and persist fresh
    // statuses (fixes stale "awaiting /mod" after a streamer mods the bot
    // post-join — no toggle dance or runner restart needed).
    router.post('/api/admin/twitch-chatbot/mod-check', requireAuth(async (_req, res) => {
        const result = await mainApp?.twitchChatClient?.recheckMods?.();
        if (!result) return res.status(502).json({ error: 'Chat runner unavailable' });
        res.json(result);
    }));

    // Homepage "build your own network" join CTA: email sign-up config +
    // collected submissions (the public status page reads the same settings).
    router.get('/warden/join', requireAuth(async (req, res) => {
        const cfg = await loadJoinConfig(stateRepo);
        const requests = await stateRepo.getJoinRequests(50).catch(() => []);
        let mmRows: any[] = [];
        try {
            const rows = await stateRepo.getMattermostConfigs?.();
            if (Array.isArray(rows)) mmRows = rows;
        } catch { /* fall back to empty */ }
        const mmServers = mmRows
            .filter((c: any) => Number(c.is_active) !== 0 && c.bot_token && c.server_url)
            .map((c: any) => ({
                serverUrl: String(c.server_url),
                label: String(c.label || '').trim() || String(c.server_url),
            }));
        const chosen = mmServers.find((s: any) => s.serverUrl === cfg.botServer) || mmServers[0] || null;
        const botHint = chosen ? `${chosen.label} — ${chosen.serverUrl}` : '';
        res.render('admin/join', {
            env: getEnv(), active: 'join', pageTitle: 'Join CTA | Washodo Ward',
            cfg, requests, botHint, mmServers,
        });
    }));

    // ----- feed moderation (delete / hide individual activity events) -----------

    router.get('/warden/feed', requireAuth(async (req, res) => {
        const repo = feedRepo();
        let events: any[] = [];
        let stats = { total: 0, hidden: 0, byType: {} as Record<string, number> };
        let nextBefore: number | null = null;
        if (repo?.getFeed) {
            const before = req.query.before ? Number(req.query.before) : undefined;
            const page = await repo.getFeed({ limit: 100, beforeId: before, includeHidden: true });
            events = page.items.map((it: any) => ({
                id: it.id, type: it.type, actor: it.actor,
                occurredAt: it.occurredAt, hidden: it.hidden, pinned: it.pinned,
                payload: it.payload, summary: feedSummary(it),
            }));
            nextBefore = page.nextBefore;
            stats = (await repo.getStats?.()) || stats;
        }

        // Tracked streamers for the @mention autocomplete in the post form.
        const streamers = await stateRepo.getStreamers();
        const feedStreamers = (streamers || [])
            .filter((s: any) => Number(s.is_active) !== 0)
            .map((s: any) => String(s.username || '').toLowerCase())
            .filter(Boolean)
            .sort();

        // Member digest card: settings + queue + audience + recent runs.
        const memberDigest = (mainApp as any)?.memberDigestService;
        let digestView = null;
        try {
            if (memberDigest?.getSettings && postRepo()?.getMemberDigestSettings) {
                const settings = postRepo().getMemberDigestSettings();
                const counts = postRepo().countQueuedDigestPosts();
                const recipients = userRepo()?.listDigestEmailRecipients?.() || [];
                let nextRun = '';
                if (settings.is_enabled && settings.cron_schedule) {
                    try {
                        nextRun = cronParser.parse(settings.cron_schedule).next().toDate().toISOString();
                    } catch { nextRun = ''; }
                }
                digestView = {
                    settings,
                    nextRun,
                    queued: counts.queued,
                    forToday: counts.forToday,
                    audience: recipients.length,
                    runs: postRepo().getMemberDigestRuns(7),
                };
            }
        } catch { digestView = null; }

        res.render('admin/feed', {
            env: getEnv(), active: 'feed', pageTitle: 'Feed Moderation | Washodo Ward',
            events, stats, nextBefore, hasBefore: Boolean(req.query.before),
            feedStreamers,
            digestView,
            currentUrl: String(req.originalUrl || '/warden/feed'),
        });
    }));

    // Member digest settings (cron + on/off). Reschedules the running job.
    router.post('/api/admin/digest/member', async (req, res) => {
        const pRepo = postRepo();
        if (!pRepo?.setMemberDigestSettings) return res.status(500).json({ error: 'Digest is not enabled on this instance.' });
        const cron = String(req.body?.cron || '').trim();
        const enabled = Number(req.body?.enabled) === 1;
        try {
            if (!cron || !cron.trim()) return res.status(400).json({ error: 'A cron schedule is required.' });
            cronParser.parse(cron);
            pRepo.setMemberDigestSettings({ cronSchedule: cron, enabled });
            await (mainApp as any)?.scheduleMemberDigest?.().catch(() => { /* rescheduling is best-effort */ });
            res.json({ ok: true });
        } catch (err: any) {
            res.status(400).json({ error: `Invalid cron: ${err?.message || err}` });
        }
    });

    // Manual "Run now" — publishes today's digest + emails the audience.
    router.post('/api/admin/digest/member/run', async (req, res) => {
        const service = (mainApp as any)?.memberDigestService;
        if (!service?.runFor) return res.status(500).json({ error: 'Digest service is not available.' });
        const result = await service.runFor(new Date());
        res.json({ ok: true, ...result });
    });

    router.get('/api/admin/feed', async (req, res) => {
        try {
            const repo = feedRepo();
            if (!repo?.getFeed) return res.json({ items: [], nextBefore: null });
            const limit = Math.min(Math.max(1, Number(req.query.limit) || 100), 200);
            const beforeId = req.query.before ? Number(req.query.before) : undefined;
            const types = parseAdminFeedTypes(typeof req.query.type === 'string' ? req.query.type : undefined);
            const { items, nextBefore } = await repo.getFeed({ limit, beforeId, includeHidden: true, types });
            res.json({ items, nextBefore, stats: await repo.getStats?.() });
        } catch (error: any) { res.status(500).json({ error: 'Failed to fetch feed events', details: error.message }); }
    });

    router.post('/api/admin/feed/:id/hide', async (req, res) => {
        try {
            const repo = feedRepo();
            if (!repo?.setHidden) return res.status(500).json({ error: 'Feed repository not initialized' });
            const id = Number(req.params.id);
            const body = req.body || {};
            const hidden = body.hidden === true || body.hidden === 1 || body.hidden === 'true';
            const changed = await repo.setHidden(id, hidden);
            if (!changed) return res.status(404).json({ error: `Feed event ${id} not found` });
            res.json({ success: true, hidden });
        } catch (error: any) { res.status(500).json({ error: 'Failed to update feed event', details: error.message }); }
    });

    router.delete('/api/admin/feed/:id', async (req, res) => {
        try {
            const repo = feedRepo();
            if (!repo?.deleteEvent) return res.status(500).json({ error: 'Feed repository not initialized' });
            const id = Number(req.params.id);
            const changed = await repo.deleteEvent(id);
            if (!changed) return res.status(404).json({ error: `Feed event ${id} not found` });
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to delete feed event', details: error.message }); }
    });

    // Backfill/refresh the link preview on an existing admin post. Keeps posts
    // created before the preview feature (or ones whose first fetch failed) able
    // to gain a preview without being re-posted.
    router.post('/api/admin/feed/:id/refresh', async (req, res) => {
        try {
            const repo = feedRepo();
            if (!repo?.getEventById || !repo?.updateEventPayload) return res.status(500).json({ error: 'Feed repository not initialized' });
            const id = Number(req.params.id);
            const event = await repo.getEventById(id);
            if (!event) return res.status(404).json({ error: `Feed event ${id} not found` });
            if (event.type !== 'admin_post') return res.status(400).json({ error: 'Only admin posts have link previews' });
            if (!event.payload.url) return res.status(400).json({ error: 'This post has no link to preview' });

            const meta = await fetchLinkMetadata(String(event.payload.url), 5000).catch(() => null);
            const changed = await repo.updateEventPayload(id, { meta });
            if (!changed) return res.status(404).json({ error: `Feed event ${id} not found` });
            Logger.info('Warden Feed', `Refreshed link preview for feed event ${id}. | Context: hasMeta=${Boolean(meta)}`);
            res.json({ success: true, hasMeta: Boolean(meta), message: meta ? 'Link preview fetched' : 'No metadata found for that link' });
        } catch (error: any) { res.status(500).json({ error: 'Failed to refresh link preview', details: error.message }); }
    });

    // Pin/unpin an admin post (pinned posts stick to the top of the public feed).
    router.post('/api/admin/feed/:id/pin', async (req, res) => {
        try {
            const repo = feedRepo();
            if (!repo?.setPinned) return res.status(500).json({ error: 'Feed repository not initialized' });
            const id = Number(req.params.id);
            const body = req.body || {};
            const pinned = body.pinned === true || body.pinned === 1 || body.pinned === 'true';
            const changed = await repo.setPinned(id, pinned);
            if (!changed) return res.status(404).json({ error: `Feed event ${id} not found` });
            res.json({ success: true, pinned });
        } catch (error: any) { res.status(500).json({ error: 'Failed to update pin state', details: error.message }); }
    });

    // In-place edit of an admin post: re-validates text/URL, re-extracts
    // mentions, and re-fetches the link preview (bounded; keeps the old
    // metadata if the fetch fails but the URL is unchanged).
    router.post('/api/admin/feed/:id/edit', async (req, res) => {
        try {
            const repo = feedRepo();
            if (!repo?.getEventById || !repo?.updateEventPayload) return res.status(500).json({ error: 'Feed repository not initialized' });
            const id = Number(req.params.id);
            const event = await repo.getEventById(id);
            if (!event) return res.status(404).json({ error: `Feed event ${id} not found` });
            if (event.type !== 'admin_post') return res.status(400).json({ error: 'Only admin posts can be edited' });

            const body = req.body || {};
            const text = String(body.text || '').trim();
            if (!text) return res.status(400).json({ error: 'Post text is required' });
            if (text.length > 1000) return res.status(400).json({ error: 'Post text is limited to 1,000 characters' });

            let url: string | null = event.payload.url ? String(event.payload.url) : null;
            if (body.url !== undefined) {
                if (body.url) {
                    try {
                        const u = new URL(String(body.url));
                        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('scheme');
                        url = u.toString();
                    } catch {
                        return res.status(400).json({ error: 'URL must be a valid http(s) link' });
                    }
                } else {
                    url = null;
                }
            }

            let meta = (event.payload.meta as LinkMetadata | null | undefined) || null;
            if (url) {
                const fetched = await fetchLinkMetadata(url, 5000).catch(() => null);
                if (fetched) meta = fetched;
            } else {
                meta = null;
            }

            const tracked = await stateRepo.getStreamers();
            const trackedSet = new Set((tracked || []).map((s: any) => String(s.username || '').toLowerCase()));
            const mentions = extractMentions(text).filter((u) => trackedSet.has(u));

            const changed = await repo.updateEventPayload(id, { text, url, mentions, meta });
            if (!changed) return res.status(404).json({ error: `Feed event ${id} not found` });
            Logger.info('Warden Feed', `Edited feed event ${id}.`);
            res.json({ success: true, message: 'Post updated' });
        } catch (error: any) { res.status(500).json({ error: 'Failed to edit feed post', details: error.message }); }
    });

    router.post('/api/admin/feed/clear', async (req, res) => {
        try {
            const repo = feedRepo();
            if (!repo?.clearAll) return res.status(500).json({ error: 'Feed repository not initialized' });
            const cleared = await repo.clearAll();
            res.json({ success: true, cleared });
        } catch (error: any) { res.status(500).json({ error: 'Failed to clear feed', details: error.message }); }
    });

    // Post an admin-authored note (announcement-style) into the feed timeline.
    router.post('/api/admin/feed/post', async (req, res) => {
        try {
            const repo = feedRepo();
            if (!repo?.recordEvent) return res.status(500).json({ error: 'Feed repository not initialized' });
            const body = req.body || {};
            const text = String(body.text || '').trim();
            if (!text) return res.status(400).json({ error: 'Post text is required' });
            if (text.length > 1000) return res.status(400).json({ error: 'Post text is limited to 1,000 characters' });

            let url: string | null = null;
            if (body.url) {
                try {
                    const u = new URL(String(body.url));
                    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('scheme');
                    url = u.toString();
                } catch {
                    return res.status(400).json({ error: 'URL must be a valid http(s) link' });
                }
            }

            // Best-effort link preview (OG/title/desc + icon), like profile link
            // cards. Bounded to 5s and isolated: a slow or unreachable target
            // never blocks the post — the card just falls back to "Open link".
            let meta: LinkMetadata | null = null;
            if (url) {
                try { meta = await fetchLinkMetadata(url, 5000); } catch { meta = null; }
            }

            // @mentions are only stored when they match a tracked streamer, so
            // the rendered links are always safe and never point nowhere.
            const tracked = await stateRepo.getStreamers();
            const trackedSet = new Set((tracked || []).map((s: any) => String(s.username || '').toLowerCase()));
            const mentions = extractMentions(text).filter((u) => trackedSet.has(u));

            await repo.recordEvent({
                type: 'admin_post',
                actor: 'warden',
                payload: { text, url, author: 'Washodo Ward', meta, mentions },
                dedupKey: `post:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
            });
            Logger.info('Warden Feed', `Admin posted to the activity feed. | Context: ${text.slice(0, 60)}${mentions.length ? ` mentions: [${mentions.join(', ')}]` : ''}`);
            res.json({ success: true, message: 'Posted to the feed' });
        } catch (error: any) { res.status(500).json({ error: 'Failed to post to the feed', details: error.message }); }
    });

    // Save the chat-rule settings from /warden/bot.
    router.post('/api/admin/bot/settings', async (req, res) => {
        try {
            const { enabled, channels, mentioned, pleasantries, cooldown, gifOn } = req.body || {};
            const cooldownSeconds = Math.min(1800, Math.max(5, Math.round(Number(cooldown) || 60)));
            await stateRepo.setBotSetting('smalltalk_enabled', enabled ? '1' : '0');
            await stateRepo.setBotSetting('smalltalk_channels', channels ? '1' : '0');
            await stateRepo.setBotSetting('smalltalk_mentioned', mentioned ? '1' : '0');
            // Legacy mirror so anything still reading the old scope key sees the
            // truth: channels-off + mentioned-on == the old "mentioned" scope.
            await stateRepo.setBotSetting('smalltalk_scope', channels ? 'any' : 'mentioned');
            await stateRepo.setBotSetting('smalltalk_pleasantries', pleasantries ? '1' : '0');
            await stateRepo.setBotSetting('smalltalk_cooldown', String(cooldownSeconds));
            await stateRepo.setBotSetting('smalltalk_gif_mode', gifOn ? 'on' : 'off');
            await stateRepo.setBotSetting('smalltalk_gif', gifOn ? '1' : '0'); // legacy mirror
            resetChatConfigCache();
            res.json({ success: true });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to save chat settings', details: error.message });
        }
    });

    // Save one Discord server's Chat-back overrides ("/warden/bot" → Per-server
    // overrides). Field-by-field: a value equal to the resolved global default
    // is CLEARED (back to inherit) so saving identical values never marks a
    // server "customized". `channelsMode` is 'default' | 'none' | 'list' (ids).
    router.post('/api/admin/discord/:guildId/chat-settings', async (req, res) => {
        try {
            const guildId = String((req.params || {}).guildId || '');
            if (!guildId) return res.status(400).json({ error: 'guildId required' });
            const existing = await stateRepo.getDiscordIntegration(guildId);
            if (!existing) return res.status(404).json({ error: 'Server not found' });
            const body = req.body || {};
            const global = await loadChatConfig(stateRepo, {}); // current global default
            const patch: {
                enabled?: boolean | null,
                channels?: 'none' | string[] | null,
                mentioned?: boolean | null,
                pleasantries?: boolean | null,
                cooldownSeconds?: number | null,
            } = {};
            // enabled — 'on' (checkbox serialisation) or true; absent → inherit.
            if (body.enabled === 'on' || body.enabled === true) patch.enabled = true;
            else if (body.enabled === '0' || body.enabled === false || body.enabled === 'off') patch.enabled = false;
            if (patch.enabled != null && patch.enabled === global.enabled) patch.enabled = null;
            // channels — 'default' → inherit; 'none' → nowhere; 'list' + ids.
            const mode = String(body.channelsMode || 'default');
            if (mode === 'none') patch.channels = 'none';
            else if (mode === 'list') {
                const ids = Array.isArray(body.channelIds)
                    ? body.channelIds.filter((x: any) => typeof x === 'string' && x)
                    : String(body.channelIds || '').split(',').map((x: string) => x.trim()).filter(Boolean);
                patch.channels = ids.length ? ids : 'none';
            }
            if (patch.channels == null && mode === 'default') patch.channels = null;
            if (body.mentioned === 'on' || body.mentioned === true) patch.mentioned = true;
            else if (body.mentioned === '0' || body.mentioned === false || body.mentioned === 'off') patch.mentioned = false;
            if (patch.mentioned != null && patch.mentioned === global.mentioned) patch.mentioned = null;
            if (body.pleasantries === 'on' || body.pleasantries === true) patch.pleasantries = true;
            else if (body.pleasantries === '0' || body.pleasantries === false || body.pleasantries === 'off') patch.pleasantries = false;
            if (patch.pleasantries != null && patch.pleasantries === global.pleasantries) patch.pleasantries = null;
            const cdRaw = Number(body.cooldown);
            if (Number.isFinite(cdRaw) && cdRaw > 0) {
                const cd = Math.min(1800, Math.max(5, Math.round(cdRaw)));
                patch.cooldownSeconds = cd === global.cooldownSeconds ? null : cd;
            }
            await stateRepo.setDiscordChatSettings(guildId, patch);
            resetChatConfigCache();
            res.json({ success: true });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to save server chat settings', details: error.message });
        }
    });

    // Clear a server's Chat-back overrides → back to "uses defaults".
    router.post('/api/admin/discord/:guildId/chat-settings/reset', async (req, res) => {
        try {
            const guildId = String((req.params || {}).guildId || '');
            if (!guildId) return res.status(400).json({ error: 'guildId required' });
            await stateRepo.clearDiscordChatSettings(guildId);
            resetChatConfigCache();
            res.json({ success: true });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to reset server chat settings', details: error.message });
        }
    });

    // Save the 24/7 first-timer welcome settings from /warden/bot. A separate
    // endpoint on purpose: the smalltalk form above posts only its own fields,
    // and a shared handler with absent keys would clobber this feature's.
    router.post('/api/admin/bot/welcome-settings', async (req, res) => {
        try {
            const { welcomeEnabled, welcomeMessage, welcomeFlavor } = req.body || {};
            const tpl = String(welcomeMessage || '').trim();
            if (tpl.length > WELCOME_MAX_CHARS) {
                return res.status(400).json({ error: `Welcome message is limited to ${WELCOME_MAX_CHARS} characters` });
            }
            await stateRepo.setBotSetting('welcome247_enabled', welcomeEnabled ? '1' : '0');
            await stateRepo.setBotSetting('welcome247_message', tpl || DEFAULT_WELCOME_247_MESSAGE);
            await stateRepo.setBotSetting('welcome247_flavor', welcomeFlavor ? '1' : '0');
            resetWelcome247Cache();
            res.json({ success: true });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to save welcome settings', details: error.message });
        }
    });

    // --- Reaction-GIF uploads (per reply type) ---
    // GIFs live in the writable data volume (./data is mounted + appuser-owned
    // in the container), NOT under public/ which is read-only inside the image.
    // The URL keeps the /images/chat-gifs/… shape, served by the GET route
    // added below. Eager mkdir here would crash prod boots (EACCES), so the
    // directory is created lazily and guarded.
    const DATA_ROOT = path.dirname(process.env.DATABASE_PATH || path.join('data', 'streamers.db'));
    const GIF_DIR = path.join(DATA_ROOT, 'chat-gifs');
    const ensureGifDir = (): boolean => {
        try { fs.mkdirSync(GIF_DIR, { recursive: true }); return true; }
        catch (error: any) {
            Logger.warn('Warden Bot', `GIF storage dir not writable: ${GIF_DIR} | Context: ${error?.message}`);
            return false;
        }
    };

    // Serve uploaded reaction GIFs from the data volume (public prefix, so the
    // API-key middleware already lets browsers through).
    router.get('/images/chat-gifs/:file', (req, res) => {
        const name = path.basename(String(req.params?.file || ''));
        if (!/^[a-z0-9_-]+\.gif$/i.test(name)) return res.status(400).end();
        const file = path.join(GIF_DIR, name);
        if (!fs.existsSync(file)) return res.status(404).end();
        res.setHeader('Content-Type', 'image/gif');
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        const stream = fs.createReadStream(file);
        stream.on('error', () => { if (!res.headersSent) res.status(404).end(); });
        stream.pipe(res);
    });

    const gifUpload = multer({
        storage: multer.diskStorage({
            destination: (_req, _file, cb) => cb(null, GIF_DIR),
            // Unique name per upload so Discord/browser caches can't serve a
            // stale frame after a re-upload of the same type.
            filename: (req, _file, cb) => {
                const type = (GIF_TYPES as string[]).includes(String((req as any).body?.type || ''))
                    ? String((req as any).body.type)
                    : 'greeting';
                cb(null, `${type}-${Date.now()}.gif`);
            },
        }),
        limits: { fileSize: 5 * 1024 * 1024 },
        fileFilter: (_req, file, cb) => {
            if (file.mimetype !== 'image/gif' || !/\.gif$/i.test(file.originalname)) {
                return cb(new Error('Only GIF files (image/gif) are accepted'));
            }
            cb(null, true);
        },
    });

    // Upload (or replace) the reaction GIF for a reply type.
    const gifUploadMw = gifUpload.single('gif');
    router.post('/api/admin/bot/gif-upload', (req, res) => {
        if (!ensureGifDir()) return res.status(500).json({ error: 'GIF storage folder is not writable — check the server data volume' });
        gifUploadMw(req, res, (err: unknown) => {
            if (err) {
                const msg = err instanceof multer.MulterError
                    ? `Upload failed: ${err.message}`
                    : (err as Error)?.message || 'Upload rejected';
                return res.status(400).json({ error: msg });
            }
            (async () => {
                const file = (req as any).file;
                const type = String(req.body?.type || '') as GifType;
                if (!(GIF_TYPES as string[]).includes(type)) {
                    return res.status(400).json({ error: `Unknown reply type '${type}'` });
                }
                if (!file) return res.status(400).json({ error: 'No file uploaded' });
                // Magic-byte check: the browser may claim image/gif, but the
                // bytes must agree before we serve it to chat.
                const head = fs.readFileSync(file.path).subarray(0, 6).toString('latin1');
                if (head !== 'GIF87a' && head !== 'GIF89a') {
                    fs.unlink(file.path, () => { /* best-effort cleanup */ });
                    return res.status(400).json({ error: 'The uploaded file is not a valid GIF' });
                }
                const url = `/images/chat-gifs/${path.basename(file.filename)}`;
                // Append to this type's GIF list (several can coexist — the bot
                // picks one at random per reply).
                const currentRaw = (await stateRepo.getBotSetting(`smalltalk_gif_${type}`))?.value;
                let list: string[] = [];
                const raw = currentRaw ? String(currentRaw) : '';
                if (raw && raw !== '0') {
                    if (raw.trim().startsWith('[')) {
                        try {
                            const arr = JSON.parse(raw);
                            if (Array.isArray(arr)) list = arr.filter((x) => typeof x === 'string' && x);
                        } catch { list = [raw]; }
                    } else {
                        list = [raw];
                    }
                }
                if (!list.includes(url)) list.push(url);
                await stateRepo.setBotSetting(`smalltalk_gif_${type}`, JSON.stringify(list));
                resetChatConfigCache();
                Logger.info('Warden Bot', `Uploaded reaction GIF for ${type} | Context: ${url} (${list.length} total)`);
                res.json({ success: true, type, url, gifs: list });
            })().catch((error: any) => res.status(500).json({ error: 'Failed to upload GIF', details: error.message }));
        });
    });

    // Remove ONE reaction GIF from a reply type's list (replies keep the rest,
    // or fall back to text-only when the last one goes).
    router.post('/api/admin/bot/gif-remove', async (req, res) => {
        try {
            const type = String(req.body?.type || '') as GifType;
            if (!(GIF_TYPES as string[]).includes(type)) {
                return res.status(400).json({ error: `Unknown reply type '${type}'` });
            }
            const target = String(req.body?.url || '');
            const stored = await stateRepo.getBotSetting(`smalltalk_gif_${type}`);
            const raw = stored?.value ? String(stored.value) : '';
            let list: string[] = [];
            if (raw && raw !== '0') {
                if (raw.trim().startsWith('[')) {
                    try {
                        const arr = JSON.parse(raw);
                        if (Array.isArray(arr)) list = arr.filter((x) => typeof x === 'string' && x);
                    } catch { list = [raw]; }
                } else {
                    list = [raw];
                }
            }
            const removed = target && list.includes(target);
            list = list.filter((p) => p !== target);
            await stateRepo.setBotSetting(`smalltalk_gif_${type}`, list.length ? JSON.stringify(list) : '0');
            if (removed && target.startsWith('/images/chat-gifs/')) {
                const name = path.basename(target);
                fs.unlink(path.join(GIF_DIR, name), () => { /* best-effort cleanup */ });
            }
            resetChatConfigCache();
            Logger.info('Warden Bot', `Removed reaction GIF for ${type} | Context: ${target || '(list cleared)'}`);
            res.json({ success: true, type, url: target, gifs: list });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to remove GIF', details: error.message });
        }
    });

    // Save the homepage "build your own network" sign-up settings from
    // /warden/join (copy + delivery target; stored in bot_settings).
    router.post('/api/admin/join/settings', async (req, res) => {
        try {
            const { enabled, mode, title, sub, cta, success, webhook, channel, server, mention } = req.body || {};
            const deliveryMode = mode === 'bot' ? 'bot' : 'webhook';
            await stateRepo.setBotSetting('join_network_enabled', enabled ? '1' : '0');
            await stateRepo.setBotSetting('join_network_mode', deliveryMode);
            await stateRepo.setBotSetting('join_network_title', String(title || '').trim().slice(0, 80));
            await stateRepo.setBotSetting('join_network_sub', String(sub || '').trim().slice(0, 300));
            await stateRepo.setBotSetting('join_network_cta', String(cta || '').trim().slice(0, 40));
            await stateRepo.setBotSetting('join_network_success', String(success || '').trim().slice(0, 140));
            await stateRepo.setBotSetting('join_network_mm_webhook', String(webhook || '').trim());
            await stateRepo.setBotSetting('join_network_mm_channel', String(channel || '').trim());
            await stateRepo.setBotSetting('join_network_mm_server', String(server || '').trim());
            await stateRepo.setBotSetting('join_network_mm_mention', String(mention || '').trim().slice(0, 60));
            resetJoinConfigCache();
            res.json({ success: true });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to save join settings', details: error.message });
        }
    });

    // Send a test message via the current delivery settings typed in the
    // /warden/join form (tests the target as-is, before it's saved).
    router.post('/api/admin/join/test', async (req, res) => {
        try {
            const { webhook, mention, mode, channel, server } = req.body || {};
            const deliveryMode = mode === 'bot' ? 'bot' : 'webhook';
            const url = String(webhook || '').trim();
            if (deliveryMode !== 'bot') {
                if (!url) return res.status(400).json({ error: 'Paste a webhook URL first.' });
                if (!/^https?:\/\//.test(url)) return res.status(400).json({ error: 'The webhook must be a full https:// URL.' });
            } else if (!String(channel || '').trim()) {
                return res.status(400).json({ error: 'Enter the bot account channel ID first.' });
            }
            const envPrefix = getEnvPrefix();
            const text = `${envPrefix}Join CTA test`;
            await postJoinMessage(stateRepo, {
                mode: deliveryMode,
                webhook: url,
                channel: String(channel || '').trim(),
                server: String(server || '').trim(),
                mention: String(mention || '').trim(),
                text,
                attachments: [{
                    color: '#b60076',
                    title: '🧪 Join CTA test',
                    fallback: 'Join CTA test — new join-request emails will land in this channel.',
                    text: 'New join-request emails will land in this channel.',
                }],
            });
            res.json({ success: true, message: 'Test message sent — check your Mattermost channel.' });
        } catch (error: any) {
            const status = error?.response?.status ? ` (HTTP ${error.response.status})` : '';
            let detail = error?.message || 'unknown error';
            const data = error?.response?.data;
            if (data && typeof data === 'object') detail = data.message || data.error || JSON.stringify(data);
            else if (data) detail = String(data);
            Logger.error('Warden Join', `Join delivery test failed: ${detail}${status}`);
            res.status(500).json({ error: `Test failed: ${detail}${status}` });
        }
    });

    // YouTube channels + daily digest management (dedicated page + APIs). Mounted
    // here, before the /warden/* catch-all, so /warden/youtube resolves to the
    // page instead of redirecting.
    router.use(createYoutubeRouter(wd()));

    // Umami analytics panel (connection + per-email-kind tracking pixels). Same
    // reason: must mount before the /warden/* catch-all below.
    router.use(createUmamiRouter({ mainApp }));

    router.get(/^\/warden\/.*/, requireAuth((req, res) => res.redirect('/warden/streamers')));

    // ----- streamers API ------------------------------------------------------

    router.get('/api/admin/streamers', async (req, res) => {
        try { res.json(await prepStreamers(wd())); }
        catch (error: any) { res.status(500).json({ error: 'Failed to fetch streamers', details: error.message }); }
    });

    router.post('/api/admin/streamers', async (req, res) => {
        const { username, category } = req.body;
        await stateRepo.addTrackedEntity(username, category);
        res.json({ success: true });
    });

    router.post('/api/admin/streamers/:username/remove', requireAuth(async (req, res) => {
        try {
            const username = String(req.params.username || '').toLowerCase();
            const summary = await stateRepo.getCascadeSummary(username);
            if (!summary || !summary.entity) {
                return res.status(404).json({ error: `Streamer "${username}" is not tracked.` });
            }
            // GitHub-style guard, enforced server-side too: the caller must send
            // the streamer's exact name. An accidental or direct API call that
            // skips the confirmation page cannot delete anything.
            const typed = String((req.body && req.body.confirm) || '').trim().toLowerCase();
            if (typed !== username) {
                Logger.warn('Warden Streamers', `Removal of "${username}" rejected — typed name did not match. | Context: { username: ${username} }`);
                return res.status(400).json({ error: `Type "${username}" exactly to confirm removal.` });
            }
            const removed = await stateRepo.removeTrackedEntity(username);
            Logger.info('Warden Streamers', `Removed "${username}" (${removed.entity} entity, ${removed.youtubeChannels} channel(s), ${removed.links} link(s), ${removed.pending} pending, ${removed.statusRow} status row). | Context: { username: ${username} }`);
            res.json({ success: true, removed });
        } catch (error: any) {
            Logger.error('Warden Streamers', `Removing tracked streamer failed. | Context: { username: ${String(req.params.username || '')}, error: ${error?.message} }`);
            res.status(500).json({ error: 'Failed to remove streamer', details: error?.message });
        }
    }));

    router.post('/api/admin/streamers/toggle-notify', async (req, res) => {
        const { username, enabled } = req.body;
        await stateRepo.toggleStreamerNotification(username, enabled);
        res.json({ success: true });
    });

    router.post('/api/admin/streamers/toggle-show', async (req, res) => {
        const { username, visible } = req.body;
        await stateRepo.toggleStreamerVisibility(username, visible);
        res.json({ success: true });
    });

    // "Bot chats here" — whether the Twitch chat bot may chat (chat-back +
    // broadcasts) in this streamer's channel. Sending additionally requires the
    // bot to be modded there; this is the crew's participation off-switch.
    router.post('/api/admin/streamers/toggle-chatbot', async (req, res) => {
        try {
            const { username, enabled } = req.body;
            await stateRepo.setStreamerChatBot(String(username || ''), enabled === true || enabled === 1 || enabled === 'true');
            res.json({ success: true });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to update chat participation', details: error?.message });
        }
    });

    // Manual mod override per streamer (0 auto / 1 modded / 2 not modded) —
    // the crew's source of truth when auto-detection can't see the room yet.
    router.post('/api/admin/streamers/mod-override', async (req, res) => {
        try {
            const { username, override } = req.body;
            const mode = Number(override) === 1 ? 1 : Number(override) === 2 ? 2 : 0;
            await stateRepo.setStreamerModOverride(String(username || ''), mode);
            res.json({ success: true });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to set mod override', details: error?.message });
        }
    });

    router.post('/api/admin/streamers/reorder', async (req, res) => {
        try {
            const { order } = req.body;
            if (!Array.isArray(order)) return res.status(400).json({ error: 'Invalid order format' });
            await stateRepo.updateStreamerOrder(order);
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to update order', details: error.message }); }
    });

    router.post('/api/admin/streamers/move', async (req, res) => {
        try {
            const { username, direction } = req.body;
            if (!username || !['up', 'down'].includes(direction)) {
                return res.status(400).json({ error: 'username and direction (up|down) required' });
            }
            const streamers = await stateRepo.getStreamers();
            const idx = (streamers || []).findIndex((s: any) => String(s.username).toLowerCase() === String(username).toLowerCase());
            const to = direction === 'up' ? idx - 1 : idx + 1;
            if (idx < 0 || to < 0 || to >= (streamers || []).length) return res.json({ success: true });
            const a = streamers[idx], b = streamers[to];
            await stateRepo.updateStreamerOrder([
                { username: a.username, orderIndex: b.order_index },
                { username: b.username, orderIndex: a.order_index },
            ]);
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to move streamer', details: error.message }); }
    });

    router.post('/api/admin/streamers/force-notify', async (req, res) => {
        try {
            const { username } = req.body;
            if (!username) return res.status(400).json({ error: 'Username is required' });
            const liveStreams = await twitch.getLiveStreamers([username]);
            const streamData = liveStreams.find((s: any) => s.user_login.toLowerCase() === username.toLowerCase());
            if (!streamData) return res.status(400).json({ error: `Streamer ${username} is not currently live. Cannot force notification.` });
            await stateRepo.clearNotificationsForStreamer(username);
            if (mainApp) {
                await Promise.allSettled([
                    mainApp.mattermostNotifier?.notify(streamData, false),
                    mainApp.discordNotifier?.notify(streamData, false),
                ]);
            }
            res.json({ success: true, message: `Force notifications sent for ${username}` });
        } catch (error: any) { res.status(500).json({ error: 'Failed to force notification', details: error.message }); }
    });

    // ----- streamer links API ---------------------------------------------------

    router.get('/api/admin/streamers/:username/links', async (req, res) => {
        try {
            const links = await ytRepo.getLinksByStreamer(req.params.username.toLowerCase());
            res.json(links);
        } catch (error: any) { res.status(500).json({ error: 'Failed to fetch streamer links', details: error.message }); }
    });

    router.post('/api/admin/streamers/:username/links', async (req, res) => {
        try {
            await ytRepo.saveLink({ ...req.body, streamer_id: req.params.username.toLowerCase() });
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to save link', details: error.message }); }
    });

    router.delete('/api/admin/streamers/:username/links/:id', async (req, res) => {
        try {
            await ytRepo.removeLink(parseInt(String(req.params.id), 10));
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to remove link', details: error.message }); }
    });

    router.post('/api/admin/streamers/:username/links/:id/refresh', async (req, res) => {
        try {
            const id = parseInt(String(req.params.id), 10);
            const link = (await ytRepo.getLinksByStreamer(req.params.username.toLowerCase())).find((l: any) => l.id === id);
            if (!link) return res.status(404).json({ error: 'Link not found' });
            const meta = await fetchLinkMetadata(link.url);
            if (!meta) return res.status(502).json({ error: 'Could not fetch metadata for this link' });
            await ytRepo.updateLinkMetadata(id, { title: meta.title, description: meta.description, icon_url: meta.iconUrl, image_url: meta.imageUrl });
            res.json({ success: true, metadata: { title: meta.title, description: meta.description } });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to refresh link metadata', details: error.message });
        }
    });

    router.post('/api/admin/streamers/:username/links/reorder', async (req, res) => {
        try {
            const { order } = req.body;
            if (!Array.isArray(order)) return res.status(400).json({ error: 'Invalid order format' });
            for (let index = 0; index < order.length; index++) {
                const entry = order[index];
                const id = typeof entry === 'object' ? entry.id : entry;
                await ytRepo.updateLinkOrder(parseInt(String(id), 10), index);
            }
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to reorder links', details: error.message }); }
    });

    router.post('/api/admin/streamers/:username/links/:id/move', async (req, res) => {
        try {
            const id = parseInt(String(req.params.id), 10);
            const { direction } = req.body;
            const list = await ytRepo.getLinksByStreamer(req.params.username.toLowerCase());
            const idx = (list || []).findIndex((l: any) => l.id === id);
            const to = direction === 'up' ? idx - 1 : idx + 1;
            if (idx < 0 || to < 0 || to >= (list || []).length) return res.json({ success: true });
            await ytRepo.updateLinkOrder(id, list[to].order_index);
            await ytRepo.updateLinkOrder(list[to].id, list[idx].order_index);
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to move link', details: error.message }); }
    });

    // ----- Discord API --------------------------------------------------------

    router.post('/api/admin/discord/sync-channel/:guildId', async (req, res) => {
        try {
            const guildId = req.params.guildId;
            const channelId = await mainApp.discordNotifier.findOrCreateAnnouncementChannel(guildId);
            const integration = await stateRepo.getDiscordIntegration(guildId);
            if (integration) {
                await stateRepo.saveDiscordIntegration(integration.guild_id, channelId, integration.owner_id, integration.bot_token);
            } else {
                return res.status(404).json({ error: 'Discord integration not found for this guild' });
            }
            res.json({ success: true, channelId });
        } catch (error: any) { res.status(500).json({ error: 'Failed to sync Discord channel', details: error.message }); }
    });

    router.get('/api/admin/discord', async (req, res) => {
        try {
            const { integrations } = await prepDiscord(wd());
            Logger.info('Admin API', `Returning ${integrations.length} hydrated Discord integration(s).`);
            res.json(integrations);
        } catch (error: any) {
            Logger.error('Admin API', 'Failed to fetch Discord integrations:', error);
            res.status(500).json({ error: 'Failed to fetch Discord integrations', details: error.message });
        }
    });

    router.post('/api/admin/discord/manual', async (req, res) => {
        const { guild_id, channel_id, owner_id, bot_token } = req.body;
        if (!guild_id || !channel_id || !bot_token) {
            return res.status(400).json({ error: 'Missing required fields: guild_id, channel_id, and bot_token are required.' });
        }
        await stateRepo.saveDiscordIntegration(guild_id, channel_id, owner_id, bot_token);
        res.json({ success: true });
    });

    // Best-effort delete of a guild's bot-created channels (ward-live +
    // ward-digest). Failures are logged and collected — a channel already gone
    // by hand, or an unreachable bot, must never block the removal itself.
    const removeIntegrationChannels = async (integration: any): Promise<{ deleted: number; failed: { channelId: string; error: string }[] }> => {
        const ids = [...new Set(
            [String(integration.channel_id || ''), String(integration.announcements_channel_id || '')].filter(Boolean)
        )];
        let deleted = 0;
        let failed: { channelId: string; error: string }[] = [];
        const notifier = (mainApp as any)?.discordNotifier;
        if (!notifier?.deleteChannel) {
            failed = ids.map((channelId) => ({ channelId, error: 'Discord notifier is unavailable.' }));
        } else {
            for (const channelId of ids) {
                try {
                    await notifier.deleteChannel(channelId);
                    deleted += 1;
                    Logger.info('Warden Discord', `Deleted channel ${channelId} while removing guild ${integration.guild_id}.`);
                } catch (err: any) {
                    failed.push({ channelId, error: err?.message || String(err) });
                    Logger.warn('Warden Discord', `Could not delete channel ${channelId} while removing guild ${integration.guild_id} | Context: ${err?.message || err}`);
                }
            }
        }
        return { deleted, failed };
    };

    // Plain removal — drops the integration row only; the bot-created channels
    // stay on the Discord server. To remove those too, the panel leads to the
    // typed-confirmation page (POST /api/admin/discord/:guildId/remove).
    router.delete('/api/admin/discord/:guildId', async (req, res) => {
        await stateRepo.removeDiscordIntegration(req.params.guildId);
        res.json({ ok: true, success: true });
    });

    // GitHub-style confirmed removal: the Warden remove page requires the word
    // "delete" typed, and this route re-verifies it before deleting anything
    // (mirrors /api/admin/streamers/:username/remove). Deletes the bot-created
    // channels best-effort, then drops the row.
    router.post('/api/admin/discord/:guildId/remove', requireAuth(async (req, res) => {
        const guildId = String(req.params.guildId || '');
        const integration = await stateRepo.getDiscordIntegration(guildId).catch(() => null);
        if (!integration) {
            Logger.warn('Warden Discord', `Confirmed removal for unknown guild ${guildId} — nothing to delete.`);
            return res.status(404).json({ error: 'Discord integration not found.' });
        }
        const typed = String((req.body || {}).confirm || '').trim().toLowerCase();
        if (typed !== 'delete') {
            Logger.warn('Warden Discord', `Removal of guild ${guildId} rejected — typed word did not match. | Context: { typed: ${typed || '(empty)'} }`);
            return res.status(400).json({ error: 'Type "delete" exactly to confirm removal.' });
        }
        const { deleted, failed } = await removeIntegrationChannels(integration);
        await stateRepo.removeDiscordIntegration(guildId);
        const total = deleted + failed.length;
        if (failed.length) {
            return res.status(200).json({
                ok: false,
                success: true,
                error: `Integration removed — ${failed.length} of ${total} channel(s) could not be deleted`,
                deleted,
                total,
                failed,
            });
        }
        res.json({ ok: true, success: true, deleted, total });
    }));

    router.get('/api/admin/discord/status', async (req, res) => {
        if (!mainApp) return res.status(500).json({ error: 'Main app not initialized' });
        const status = await mainApp.discordNotifier.getStatus();
        res.json(status);
    });

    router.post('/api/admin/discord/retry', async (req, res) => {
        if (!mainApp) return res.status(500).json({ error: 'Main app not initialized' });
        try {
            await mainApp.discordNotifier.forceRetry();
            res.json({ success: true, message: 'Discord login retry triggered' });
        } catch (error: any) { res.status(500).json({ error: 'Retry failed', details: error.message }); }
    });

    router.post('/api/admin/discord/toggle', async (req, res) => {
        const { guildId, active } = req.body;
        await stateRepo.toggleDiscordIntegration(guildId, active);
        res.json({ success: true });
    });

    router.post('/api/admin/discord/toggle-youtube', async (req, res) => {
        try {
            const { guildId, active } = req.body;
            if (!guildId || active === undefined) return res.status(400).json({ error: 'guildId and active are required' });
            await stateRepo.toggleDiscordYouTubeNotifications(guildId, Boolean(active));
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to update Discord YouTube setting', details: error.message }); }
    });

    router.post('/api/admin/discord/toggle-twitch', async (req, res) => {
        try {
            const { guildId, active } = req.body;
            if (!guildId || active === undefined) return res.status(400).json({ error: 'guildId and active are required' });
            await stateRepo.toggleDiscordTwitchNotifications(guildId, Boolean(active));
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to update Discord go-live setting', details: error.message }); }
    });

    router.post('/api/admin/discord/toggle-broadcasts', async (req, res) => {
        try {
            const { guildId, active } = req.body;
            if (!guildId || active === undefined) return res.status(400).json({ error: 'guildId and active are required' });
            await stateRepo.toggleDiscordBroadcastNotifications(guildId, Boolean(active));
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to update Discord broadcasts setting', details: error.message }); }
    });

    // Staff-only posting lock: persist + apply/remove the permission overrides
    // on the guild's two channels right away (idempotent).
    router.post('/api/admin/discord/toggle-lock', async (req, res) => {
        const notifier = (mainApp as any)?.discordNotifier;
        if (!notifier?.applyChannelLock) return res.status(500).json({ error: 'Discord notifier is unavailable.' });
        try {
            const guildId = String((req.body || {}).guildId || '');
            const active = Number((req.body || {}).active);
            const roleIds = String((req.body || {}).roleIds || '').trim();
            if (!guildId || ![0, 1].includes(active)) return res.status(400).json({ error: 'guildId and active (1|0) are required' });
            const integration = await stateRepo.getDiscordIntegration(guildId).catch(() => null);
            const effective = roleIds || integration?.mod_role_ids || '';
            if (active === 1) {
                await notifier.applyChannelLock(guildId, effective || undefined, integration?.bot_token || undefined);
            } else {
                await notifier.removeChannelLock(guildId, effective || undefined, integration?.bot_token || undefined);
            }
            await stateRepo.setDiscordLock(guildId, active === 1, effective);
            Logger.info('Warden Discord', `Lock ${active === 1 ? 'applied' : 'removed'} for guild ${guildId}.`);
            res.json({ success: true, locked: active === 1 });
        } catch (error: any) {
            const detail = error?.response?.data?.error || error?.message;
            res.status(400).json({ error: `Failed to ${Number((req.body || {}).active) === 1 ? 'lock' : 'unlock'} channels: ${detail || 'unknown error'}` });
        }
    });

    // Delete a single message from a guild channel (bot has Manage Messages).
    router.post('/api/admin/discord/messages/delete', async (req, res) => {
        const notifier = (mainApp as any)?.discordNotifier;
        if (!notifier?.deleteChannelMessage) return res.status(500).json({ error: 'Discord notifier is unavailable.' });
        try {
            const channelId = String((req.body || {}).channelId || '');
            const messageId = String((req.body || {}).messageId || '');
            if (!channelId || !messageId) return res.status(400).json({ error: 'channelId and messageId are required' });
            await notifier.deleteChannelMessage(channelId, messageId);
            res.json({ ok: true });
        } catch (error: any) {
            const detail = error?.response?.data?.error || error?.message;
            res.status(400).json({ error: `Delete failed: ${detail || 'unknown error'}` });
        }
    });

    // ---- setup permissions (who may run !setup) --------------------------------------

    router.post('/api/admin/discord/setup-owners', async (req, res) => {
        const ids = String((req.body || {}).ids || '').trim();
        await stateRepo.setBotSetting(SETUP_OWNERS_SETTING_KEY, ids);
        Logger.info('Warden', `Discord !setup allowlist updated (${ids.split(',').filter(Boolean).length} id(s)).`);
        res.json({ ok: true });
    });

    // Idempotent two-channel setup for one guild (create/rename live + digest).
    router.post('/api/admin/discord/setup/:guildId', async (req, res) => {
        const notifier = (mainApp as any)?.discordNotifier;
        if (!notifier?.setupGuildChannels) return res.status(500).json({ error: 'Discord notifier is unavailable.' });
        const guildId = String(req.params.guildId || '');
        try {
            const integrations = await stateRepo.getDiscordIntegrations();
            const existing = (integrations || []).find((i: any) => String(i.guild_id) === guildId);
            const result = await notifier.setupGuildChannels(guildId, existing?.channel_id || undefined, existing?.bot_token || undefined);
            await stateRepo.saveDiscordIntegration(
                guildId,
                result.liveChannelId,
                existing?.owner_id || 'warden',
                existing?.bot_token || undefined,
            );
            await stateRepo.saveDiscordAnnouncementsChannel(guildId, result.announcementsChannelId);
            await stateRepo.logDiscordSetup({
                guildId, userId: 'warden', username: 'Warden panel',
                channelId: result.liveChannelId, action: 'warden-setup', passedVia: 'admin',
            }).catch(() => { /* non-critical */ });
            res.json({ ok: true, liveChannelId: result.liveChannelId, announcementsChannelId: result.announcementsChannelId });
        } catch (err: any) {
            res.status(400).json({ error: `Setup failed: ${err?.message || err}` });
        }
    });

    // Resolve a user id → username (panel verification of the allowlist).
    router.post('/api/admin/discord/resolve-user', async (req, res) => {
        const notifier = (mainApp as any)?.discordNotifier;
        if (!notifier?.resolveUser) return res.status(500).json({ error: 'Discord notifier is unavailable.' });
        const userId = String((req.body || {}).userId || '').trim();
        if (!userId) return res.status(400).json({ error: 'Missing Discord user id.' });
        try {
            const profile = await notifier.resolveUser(userId);
            res.json({ ok: true, ...profile });
        } catch (err: any) {
            res.status(400).json({ error: `Could not resolve that id: ${err?.message || err}` });
        }
    });

    // ---- email + billing setup testers -------------------------------------------------

    router.post('/api/admin/email/test', async (req, res) => {
        const to = String((req.body || {}).to || '').trim();
        if (!to) return res.status(400).json({ error: 'Recipient email is required.' });
        const result = await testEmail(to);
        res.json({ ok: result.ok, mode: result.mode, error: result.error });
    });

    router.post('/api/admin/stripe/test', async (req, res) => {
        const service = (mainApp as any)?.stripeService;
        if (!service?.selfTest) return res.status(500).json({ error: 'Stripe is unavailable on this instance.' });
        res.json(await service.selfTest());
    });

    // OAuth sign-in setup tester: probes the provider's token endpoint with a
    // deliberately-invalid code and classifies the answer (see OAuthService.selfTest).
    router.post('/api/admin/oauth/test/:provider', async (req, res) => {
        try {
            const provider = String(req.params.provider || '').toLowerCase();
            if (!OAUTH_PROVIDERS.includes(provider as any)) {
                return res.status(400).json({ error: `Unknown OAuth provider: ${provider}` });
            }
            const svc = (mainApp as any)?.authService?.oauth;
            if (!svc?.selfTest) return res.status(500).json({ error: 'OAuth sign-in is unavailable on this instance.' });
            res.json(await svc.selfTest(provider as any));
        } catch (err: any) {
            res.status(500).json({ error: 'OAuth self-test failed', details: err?.message || String(err) });
        }
    });

    // ----- Ko-fi webhook fan-out (staging / dev forward targets) --------------
    // When a real Ko-fi payload is verified here, it is re-delivered to every
    // active target with THAT target's own verification token (the real Ko-fi
    // token never leaves this instance). Each mutation returns the fresh card
    // config so the panel can re-render without a reload.

    router.post('/api/admin/ko-fi/forwards', async (req, res) => {
        const grantsRepo = (mainApp as any)?.grantRepo;
        if (!grantsRepo?.addKoFiForward) return res.status(500).json({ error: 'Grants are not enabled on this instance.' });
        const label = String(req.body?.label || '').trim().slice(0, 80);
        const url = String(req.body?.url || '').trim();
        const token = String(req.body?.token || '').trim();
        if (!label) return res.status(400).json({ error: 'A label is required (e.g. "staging").' });
        let parsed: URL;
        try { parsed = new URL(url); } catch { return res.status(400).json({ error: 'Forward URL must be a valid http(s) URL.' }); }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return res.status(400).json({ error: 'Forward URL must be http(s).' });
        }
        const own = `${process.env.BASE_URL || ''}/api/webhooks/ko-fi`;
        if (url === own) {
            return res.status(400).json({ error: 'That is this instance\u2019s own webhook URL — forwarding to it would loop forever.' });
        }
        if (token.length < 4 || token.length > 200) {
            return res.status(400).json({ error: 'Token must be 4–200 characters (the receiving environment\u2019s KO_FI_WEBHOOK_TOKEN).' });
        }
        grantsRepo.addKoFiForward({ label, url, token });
        Logger.info('KO_FI_FWD', `Added forward target ${label} | Context: ${url}`);
        res.json({ ok: true, ...koFiConfig() });
    });

    router.post('/api/admin/ko-fi/forwards/:id/toggle', async (req, res) => {
        const grantsRepo = (mainApp as any)?.grantRepo;
        if (!grantsRepo?.setKoFiForwardActive) return res.status(500).json({ error: 'Grants are not enabled on this instance.' });
        const id = Number(req.params.id);
        const f = grantsRepo.getKoFiForwardById ? grantsRepo.getKoFiForwardById(id) : null;
        if (!f) return res.status(404).json({ error: 'That forward target no longer exists.' });
        grantsRepo.setKoFiForwardActive(id, !f.is_active);
        res.json({ ok: true, ...koFiConfig() });
    });

    router.delete('/api/admin/ko-fi/forwards/:id', async (req, res) => {
        const grantsRepo = (mainApp as any)?.grantRepo;
        if (!grantsRepo?.deleteKoFiForward) return res.status(500).json({ error: 'Grants are not enabled on this instance.' });
        if (!grantsRepo.deleteKoFiForward(Number(req.params.id))) {
            return res.status(404).json({ error: 'That forward target no longer exists.' });
        }
        res.json({ ok: true, ...koFiConfig() });
    });

    router.post('/api/admin/ko-fi/forwards/:id/test', async (req, res) => {
        const grantsRepo = (mainApp as any)?.grantRepo;
        if (!grantsRepo?.getKoFiForwardById) return res.status(500).json({ error: 'Grants are not enabled on this instance.' });
        const f = grantsRepo.getKoFiForwardById(Number(req.params.id));
        if (!f) return res.status(404).json({ error: 'That forward target no longer exists.' });
        // Donation-type probe: proves reachability + token acceptance without
        // granting anything (handleKoFiWebhook refuses Donations, accepted:false).
        const payload = { type: 'Donation', email: '', amount: 1, verification_token: f.token, timestamp: new Date().toISOString() };
        try {
            const remote = await axios.post(f.url, payload, {
                headers: { 'Content-Type': 'application/json' },
                timeout: 10000,
            });
            const ok = remote.status >= 200 && remote.status < 300;
            res.json({
                ok,
                label: f.label,
                url: f.url,
                status: remote.status,
                detail: ok
                    ? `Target accepted the probe (a Donation grants nothing, but verification passed). HTTP ${remote.status}.`
                    : `Target returned HTTP ${remote.status}.`,
            });
        } catch (err: any) {
            res.json({
                ok: false,
                label: f.label,
                url: f.url,
                status: err?.response?.status || 0,
                detail: (err?.response?.status === 403)
                    ? 'HTTP 403 — the target refused the token. Set this target\u2019s token to that environment\u2019s KO_FI_WEBHOOK_TOKEN.'
                    : (err?.message || String(err)),
            });
        }
    });

    // Public "Ko-fi payment made with a different email?" help box: shown on
    // /signup, /account and /pricing. Purely DB-managed (no env side).
    router.post('/api/admin/ko-fi/support', async (req, res) => {
        const svc = (mainApp as any)?.kofiSettingsService;
        if (!svc?.save) return res.status(500).json({ error: 'Ko-fi settings are not wired up on this instance.' });
        const supportEmail = String(req.body?.supportEmail || '').trim().slice(0, 120);
        const supportDiscordUrl = String(req.body?.supportDiscordUrl || '').trim().slice(0, 300);
        if (supportEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(supportEmail)) {
            return res.status(400).json({ error: 'Support email must look like name@example.com (or leave it empty to hide it).' });
        }
        if (supportDiscordUrl) {
            let parsed: URL;
            try { parsed = new URL(supportDiscordUrl); } catch {
                return res.status(400).json({ error: 'Discord URL must be a valid http(s) link.' });
            }
            if (parsed.protocol !== 'https:') {
                return res.status(400).json({ error: 'Discord invite must be an https link.' });
            }
        }
        svc.save({ supportEmail, supportDiscordUrl });
        Logger.info('KO_FI', 'Updated the public Ko-fi support contact.');
        res.json({ ok: true, ...koFiConfig() });
    });

    router.post('/api/admin/discord/test/:guildId', async (req, res) => {
        try {
            const integration = await stateRepo.getDiscordIntegration(req.params.guildId);
            if (!integration) return res.status(404).json({ error: 'Discord integration not found' });
            await mainApp.discordNotifier.sendTestMessage(integration);
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Discord test failed', details: error.message }); }
    });

    router.get('/api/admin/discord/logs', async (req, res) => {
        try {
            res.json(await stateRepo.getDiscordLogs());
        } catch (error: any) {
            Logger.error('Admin API', 'Failed to fetch Discord logs:', error);
            res.status(500).json({ error: 'Failed to fetch Discord logs', details: error.message });
        }
    });

    // ----- Twitch search ------------------------------------------------------

    router.get('/api/admin/twitch/search', async (req, res) => {
        const { q } = req.query;
        if (!q) return res.status(400).json({ error: 'Query parameter q is required' });
        const query = String(q);
        if (query.length < 3) return res.json([]);
        try {
            const tracked = await stateRepo.searchTrackedStreamers(query);
            const twitchUsers = await twitch.searchUsers(query);
            const results = [...tracked];
            for (const user of twitchUsers) {
                if (!results.find(r => r.broadcaster_login.toLowerCase() === user.broadcaster_login.toLowerCase())) {
                    results.push(user);
                }
            }
            res.json(results);
        } catch (error: any) { res.status(500).json({ error: 'Twitch search failed', details: error.message }); }
    });

    // ----- broadcasts / announcements ------------------------------------------

    router.get('/api/admin/broadcast-settings', async (req, res) => {
        res.status(404).json({ error: 'Broadcast settings have been removed. Please use individual announcement toggles.' });
    });
    router.post('/api/admin/broadcast-settings', async (req, res) => {
        res.status(404).json({ error: 'Broadcast settings have been removed. Please use individual announcement toggles.' });
    });

    router.post('/api/admin/broadcast-now', async (req, res) => {
        try {
            if (!mainApp) return res.status(500).json({ error: 'Main app reference not initialized' });
            await mainApp.triggerForcedBroadcast(mainApp.mattermostNotifier, mainApp.discordNotifier, mainApp.twitchChatClient);
            res.json({ success: true, message: 'Forced broadcast triggered for all active announcements' });
        } catch (error: any) { res.status(500).json({ error: 'Failed to trigger broadcast', details: error.message }); }
    });

    // Per-announcement "Test Now": sends ONLY this announcement, never the others.
    router.post('/api/admin/announcements/:id/test', async (req, res) => {
        try {
            if (!mainApp) return res.status(500).json({ error: 'Main app reference not initialized' });
            const id = Number(req.params.id);
            const force = String(req.body?.force) === 'true' || String(req.body?.force) === '1';
            const summary = await mainApp.triggerSingleBroadcast(id, mainApp.mattermostNotifier, mainApp.discordNotifier, mainApp.twitchChatClient, { force });
            if (summary === null) return res.status(404).json({ error: `Announcement ${id} not found` });
            res.json({ success: true, message: `Test broadcast sent for announcement ${id}`, summary });
        } catch (error: any) { res.status(500).json({ error: 'Failed to test broadcast', details: error.message }); }
    });

    // Per-announcement preview: the exact message text (per platform) + which
    // servers will receive it. Never sends. Ignores the active/date gate so any
    // announcement can be reviewed.
    router.get('/api/admin/announcements/:id/preview', async (req, res) => {
        try {
            const id = Number(req.params.id);
            const ann = (await stateRepo.getAnnouncements()).find((a: any) => a.id === id);
            if (!ann) return res.status(404).json({ error: `Announcement ${id} not found` });
            const message = await AnnouncementAssembler.previewText(ann, 0);
            const targets = await prepTargets(wd(), 'broadcasts');
            res.json({ ok: true, message, targets });
        } catch (error: any) { res.status(500).json({ error: 'Failed to preview announcement', details: error.message }); }
    });

    // Go-Live (Twitch) alert preview: the exact live embed for a streamer + the
    // servers that would receive it (Go Live toggles). Never sends.
    router.get('/api/admin/streamers/:username/live-preview', async (req, res) => {
        try {
            const username = String(req.params.username || '').toLowerCase();
            const user = (await twitch.getUsers([username]))[0] || null;
            const liveStreams = await twitch.getLiveStreamers([username]).catch(() => []);
            const stream = (liveStreams || []).find((s: any) => String(s.user_login).toLowerCase() === username) || null;

            const displayName = user?.display_name || username;
            const thumbnail = stream?.thumbnail_url
                ? stream.thumbnail_url.replace('{width}', '400').replace('{height}', '225')
                : (user?.profile_image_url || null);
            const targets = await prepTargets(wd(), 'twitch');
            res.json({
                ok: true,
                username,
                displayName,
                isLive: Boolean(stream),
                message: {
                    title: `${getEnvPrefix()}${displayName} is now LIVE!`,
                    lines: [
                        `**Title:** ${stream?.title || 'No title provided'}`,
                        `**Link:** ${stream?.url || `https://twitch.tv/${username}`}`,
                    ],
                    thumbnail,
                    footer: `Go-live target ${targets.receiving.total} server(s).`,
                },
                targets,
            });
        } catch (error: any) { res.status(500).json({ error: 'Failed to preview go-live alert', details: error.message }); }
    });

    router.get('/api/admin/broadcast-preview', async (req, res) => {
        try {
            if (!mainApp) return res.status(500).json({ error: 'Main app reference not initialized' });
            const announcements = await stateRepo.getAnnouncements();
            const activeAnnouncements = announcements.filter((a: any) => a.is_active);
            const hasDiscord = activeAnnouncements.some((a: any) => a.discord_enabled);
            const discordTargets = hasDiscord ? await mainApp.discordNotifier.getActiveTargets() : [];
            // Per-announcement Mattermost channels: each broadcast lands ONLY in
            // the channels explicitly picked on its form (mm_targets) — no
            // fan-out to every config.
            const configs = (await stateRepo.getMattermostConfigs().catch(() => [])) || [];
            const mattermostTargets: any[] = [];
            for (const a of activeAnnouncements) {
                if (Number(a.mattermost_enabled) !== 1) continue;
                for (const t of stateRepo.announcementMattermostTargets(a)) {
                    const cfg = (configs || []).find((c: any) => String(c.server_url || '').trim() === String(t.server_url || '').trim());
                    mattermostTargets.push({
                        id: `${a.id}:${t.channel_id}`,
                        announcementId: a.id,
                        announcementText: String(a.text || '').slice(0, 60),
                        label: cfg?.label || t.server_url,
                        channelId: t.channel_id,
                    });
                }
            }
            res.json({ announcements: activeAnnouncements, targets: { discord: discordTargets.filter((t: any) => t.guildName !== 'Error'), mattermost: mattermostTargets } });
        } catch (error: any) { res.status(500).json({ error: 'Failed to generate broadcast preview', details: error.message }); }
    });

    router.get('/api/admin/announcements', async (req, res) => {
        try {
            const announcements = await stateRepo.getAnnouncements();
            const hydrated = await Promise.all(announcements.map(async (a: any) => {
                let nextRun = null;
                if (a.cron_schedule) {
                    try { nextRun = cronParser.parse(a.cron_schedule).next().toString(); } catch { nextRun = null; }
                }
                return { ...a, next_run: nextRun };
            }));
            res.json(hydrated);
        } catch (error: any) { res.status(500).json({ error: 'Failed to fetch announcements', details: error.message }); }
    });

    router.post('/api/admin/announcements', async (req, res) => {
        try {
            const announcement = req.body;
            if (!announcement.text) return res.status(400).json({ error: 'Announcement text is required' });
            if (announcement.cron_schedule) {
                try { cronParser.parse(announcement.cron_schedule); }
                catch (e: any) { return res.status(400).json({ error: `Invalid cron schedule: ${e.message}` }); }
            }
            // Default = Twitch-only (new announcements broadcast to Twitch chat;
            // Discord/Mattermost are opt-in).
            if (announcement.discord_enabled === undefined) announcement.discord_enabled = false;
            if (announcement.mattermost_enabled === undefined) announcement.mattermost_enabled = false;
            if (announcement.twitch_enabled === undefined) announcement.twitch_enabled = true;
            announcement.is_schedule = announcement.is_schedule === true || announcement.is_schedule === 1 || announcement.is_schedule === 'true' || announcement.is_schedule === '1' ? 1 : 0;
            // Per-announcement Mattermost channels: the form posts a JSON array
            // of { server_url, channel_id } picks (empty/null = no MM recipients).
            if (announcement.mm_targets !== undefined) {
                let parsed: any[] = [];
                const raw = announcement.mm_targets;
                if (typeof raw === 'string' && String(raw).trim()) {
                    try { parsed = JSON.parse(raw); } catch {
                        return res.status(400).json({ error: 'mm_targets must be a JSON array of { server_url, channel_id }' });
                    }
                } else if (Array.isArray(raw)) {
                    parsed = raw;
                }
                announcement.mm_targets = JSON.stringify(
                    (parsed || [])
                        .map((t: any) => ({ server_url: String(t?.server_url || '').trim(), channel_id: String(t?.channel_id || '').trim() }))
                        .filter((t: any) => t.server_url && t.channel_id),
                );
            }
            // Append at the end of the list so new rows don't collide at
            // order_index 0 (that collision is what broke the move buttons).
            if (announcement.order_index === undefined || announcement.order_index === null) {
                const existing = await stateRepo.getAnnouncements();
                announcement.order_index = (existing || []).length;
            }
            await stateRepo.saveAnnouncement(announcement);
            if (mainApp && typeof mainApp.scheduleBroadcasts === 'function') {
                await mainApp.scheduleBroadcasts(mainApp.mattermostNotifier, mainApp.discordNotifier, mainApp.twitchChatClient);
            }
            res.json({ success: true });
        } catch (error: any) {
            Logger.error('Admin API', 'Failed to save announcement:', error);
            res.status(500).json({ error: 'Failed to save announcement', details: error.message });
        }
    });

    router.delete('/api/admin/announcements/:id', async (req, res) => {
        try {
            await stateRepo.deleteAnnouncement(parseInt(String(req.params.id), 10));
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to delete announcement', details: error.message }); }
    });

    router.post('/api/admin/announcements/reorder', async (req, res) => {
        try {
            const { order } = req.body;
            if (!Array.isArray(order)) return res.status(400).json({ error: 'Invalid order format' });
            await stateRepo.updateAnnouncementOrder(order);
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to update order', details: error.message }); }
    });

    router.post('/api/admin/announcements/move', async (req, res) => {
        try {
            const { id, direction } = req.body;
            const list = await stateRepo.getAnnouncements();
            const idx = (list || []).findIndex((a: any) => Number(a.id) === Number(id));
            const to = direction === 'up' ? idx - 1 : idx + 1;
            if (idx < 0 || to < 0 || to >= (list || []).length) return res.json({ success: true });
            // Re-number every row from the new array position instead of
            // swapping two order_index values: legacy/created-via-form rows can
            // share the same order_index (the create form never sends one), so
            // a value swap is a silent no-op. Writing a unique 0..n-1 index
            // keeps the list stable and self-heals any duplicates.
            const next = [...(list as any[])];
            const [moved] = next.splice(idx, 1);
            next.splice(to, 0, moved);
            await stateRepo.updateAnnouncementOrder(next.map((a: any, i: number) => ({ id: a.id, orderIndex: i })));
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to move announcement', details: error.message }); }
    });

    router.post('/api/admin/announcements/:id/toggle', async (req, res) => {
        try {
            const allowed = ['is_active', 'discord_enabled', 'mattermost_enabled', 'twitch_enabled'];
            const { field, value } = req.body;
            if (!allowed.includes(field)) return res.status(400).json({ error: 'Invalid field' });
            const id = Number(req.params.id);
            const list = await stateRepo.getAnnouncements();
            const ann = (list || []).find((a: any) => a.id === id);
            if (!ann) return res.status(404).json({ error: 'Announcement not found' });
            await stateRepo.saveAnnouncement({ ...ann, [field]: value === true || value === 1 || value === 'true' });
            if (mainApp && typeof mainApp.scheduleBroadcasts === 'function') {
                await mainApp.scheduleBroadcasts(mainApp.mattermostNotifier, mainApp.discordNotifier, mainApp.twitchChatClient);
            }
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to toggle announcement', details: error.message }); }
    });

    // Designate this announcement as THE !schedule message (single). Mutual
    // exclusivity: turning one on clears every other announcement's flag.
    router.post('/api/admin/announcements/:id/schedule', async (req, res) => {
        try {
            const id = Number(req.params.id);
            const active = req.body?.active === true || req.body?.active === 1 || req.body?.active === '1' || req.body?.active === '__CHECKED__';
            if (active) await stateRepo.setScheduleAnnouncement(id);
            else await stateRepo.clearScheduleAnnouncement(id);
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to update the schedule flag', details: error.message }); }
    });

    // ----- analytics (notification) + logs + cron -------------------------------

    router.get('/api/admin/analytics', async (req, res) => {
        try { res.json(await stateRepo.getNotificationStats()); }
        catch (error: any) { res.status(500).json({ error: 'Failed to fetch analytics data', details: error.message }); }
    });

    router.get('/api/admin/logs', async (req, res) => {
        try {
            const type = typeof req.query.type === 'string' ? req.query.type : undefined;
            res.json(Logger.getLogs(type));
        } catch (error: any) { res.status(500).json({ error: 'Failed to fetch logs', details: error.message }); }
    });

    router.get('/api/admin/cron-next', async (req, res) => {
        const { schedule } = req.query;
        if (!schedule) return res.status(400).json({ error: 'Schedule is required' });
        try {
            const cron = String(schedule);
            const next = cronParser.parse(cron).next();
            let explain: string | null = null;
            try { explain = cronToString(cron); } catch { explain = null; }
            res.json({ next: next.toISOString(), explain });
        }
        catch (e: any) { res.status(400).json({ error: e.message }); }
    });

    // ----- mattermost ------------------------------------------------------------

    router.get('/api/admin/mattermost', async (req, res) => res.json(await stateRepo.getMattermostConfigs()));
    router.post('/api/admin/mattermost', async (req, res) => {
        const { server_url, webhook_token, bot_token, channel_id, label } = req.body || {};
        await stateRepo.addMattermostConfig({
            server_url,
            webhook_token: String(webhook_token || '').trim(),
            bot_token,
            channel_id: String(channel_id || '').trim(),
            label,
        });
        res.json({ success: true });
    });
    router.delete('/api/admin/mattermost/:id', async (req, res) => {
        await stateRepo.removeMattermostConfig(parseInt(String(req.params.id), 10));
        res.json({ success: true });
    });

    router.post('/api/admin/mattermost/test/:id', async (req, res) => {
        try {
            const config = await stateRepo.getMattermostConfig(parseInt(String(req.params.id), 10));
            if (!config) return res.status(404).json({ error: 'Mattermost config not found' });
            const env = process.env.APP_ENV;
            const prefix = (env && env !== 'production') ? `[${env.toUpperCase()}] ` : '';
            const notifier = new (require('../services/mattermost.notifier').MattermostNotifier)(stateRepo);
            const message = `${prefix}🧪 **Test from Washodo Ward Admin**\n\nIf you can read this, alerts and digests for this server will use this channel.`;
            await notifier.sendMattermostTest(message, config);
            res.json({ success: true });
        } catch (error: any) {
            Logger.error('Warden MM', `Mattermost test failed: ${error.message}`);
            res.status(500).json({ error: error.message || 'Mattermost test failed' });
        }
    });

    // List every public/private team channel on a Mattermost server (powers
    // the channel pickers across the panel). The bot token never leaves the
    // server: prefer a stored config id; the add-config form may pass
    // serverUrl + botToken in the POST body it is about to store.
    router.post('/api/admin/mattermost/channels', async (req, res) => {
        try {
            const body = req.body || {};
            let serverUrl = String(body.serverUrl || '').trim().replace(/\/+$/, '');
            let botToken = String(body.botToken || '').trim();
            if (body.serverId) {
                const cfg = await stateRepo.getMattermostConfig(parseInt(String(body.serverId), 10));
                if (!cfg) return res.status(404).json({ error: 'Mattermost config not found' });
                serverUrl = String(cfg.server_url || '').trim().replace(/\/+$/, '');
                botToken = String(cfg.bot_token || '').trim();
            }
            if (!/^https?:\/\//i.test(serverUrl)) return res.status(400).json({ error: 'A valid server URL is required (https://…).' });
            if (!botToken) return res.status(400).json({ error: 'A bot token is required to list channels.' });

            const headers = { 'Authorization': `Bearer ${botToken}`, 'Content-Type': 'application/json' };
            const onRetry = (label: string) => (err: any, attempt: number) => Logger.info('MM Channels', `${label} retry ${attempt}: ${err.message}`);

            // 1) Identity — classifies the token before anything else (401 ⇒
            // stale/rotated token). Bots authorize via /users/me per the docs.
            const me = await withRetry(
                () => axios.get(`${serverUrl}/api/v4/users/me`, { headers, timeout: 10000 }),
                2,
                1000,
                onRetry('Me'),
            ).then((r) => r.data || null).catch((err: any) => { throw mmChannelsError('Token rejected', err); });

            const warnings: string[] = [];

            // 2) Teams — the bot-scoped endpoint (/users/me/teams) is the one
            // bots are allowed to call; GET /teams needs list_all_teams
            // (sysadmin) on most versions. Fall back to /teams in case the
            // token IS an admin.
            let teams: any[] = [];
            try {
                teams = await withRetry(
                    () => axios.get(`${serverUrl}/api/v4/users/me/teams`, { headers, timeout: 10000 }),
                    2,
                    1000,
                    onRetry('Teams'),
                ).then((r) => (r.data as any[]) || []).catch(() => null) || [];
                if (!teams.length) {
                    // 403/[] from the scoped call — an admin token may still
                    // list everything via /teams.
                    try {
                        const adminTeams = await withRetry(
                            () => axios.get(`${serverUrl}/api/v4/teams`, { headers, timeout: 10000 }),
                            2,
                            1000,
                            onRetry('Teams'),
                        ).then((r) => (r.data as any[]) || []).catch(() => null) || [];
                        if (adminTeams.length) teams = adminTeams;
                    } catch { /* keep scoped (empty) result */ }
                }
            } catch (err: any) {
                throw mmChannelsError('Could not load teams', err);
            }
            if (!teams.length) {
                warnings.push('This token is not a member of any team — invite the bot to the team (Team → Manage Members).');
            }

            // 3) Channels per team. A failing team is skipped with a warning —
            // one restricted team never hides the others.
            const channels: any[] = [];
            for (const team of teams || []) {
                const tid = String(team?.id || '');
                const teamName = String(team?.display_name || team?.name || '') || 'Unknown team';
                if (!tid) continue;
                let page = 0;
                try {
                    for (;;) {
                        const rows = await withRetry(
                            () => axios.get(`${serverUrl}/api/v4/teams/${tid}/channels`, {
                                headers,
                                params: { page, per_page: 200 },
                                timeout: 10000,
                            }),
                            2,
                            1000,
                            onRetry('Channels'),
                        ).then((r) => (r.data as any[]) || []);
                        if (!rows.length) break;
                        for (const ch of rows || []) {
                            const type = String(ch?.type || 'O');
                            if (type === 'D' || type === 'G') continue; // no DMs / group messages
                            channels.push({
                                id: String(ch?.id || ''),
                                name: String(ch?.name || ''),
                                display_name: String(ch?.display_name || ch?.name || ''),
                                type,
                                team_id: tid,
                                team_name: teamName,
                            });
                        }
                        if ((rows || []).length < 200) break;
                        page += 1;
                    }
                } catch (err: any) {
                    warnings.push(`Could not list channels for ${teamName} (token lacks read access) — paste a channel ID instead.`);
                    Logger.warn('MM Channels', `Channel listing failed for ${teamName} | Context: ${(err as Error)?.message || err}`);
                }
            }
            if (teams.length && !channels.length && !warnings.length) {
                warnings.push('This team has no channels the bot can see — add the bot to the channel if it is private.');
            }

            res.json({ ok: true, serverUrl, me: me?.username || me?.display_name || null, teamsFound: (teams || []).length, channels, warnings });
        } catch (error: any) {
            const status = Number(error?.status) >= 400 ? Number(error.status) : 502;
            res.status(status).json({ error: error?.message || 'Failed to list channels' });
        }
    });

    // Action-centric assignments ("which channel gets which message"). GET
    // returns the rows for one action (or all); POST replaces them.
    router.get('/api/admin/action-channels', async (req, res) => {
        try {
            const action = req.query.action ? String(req.query.action) : null;
            const rows = ((await stateRepo.getActionChannels(action)) || []) as any[];
            const configs = (await stateRepo.getMattermostConfigs().catch(() => [])) || [];
            const named = rows.map((r: any) => {
                const cfg = (configs || []).find((c: any) => String(c.server_url || '').trim() === String(r?.server_url || '').trim());
                return { ...r, server_label: cfg?.label || r?.server_url || `server-${r?.id}` };
            });
            res.json({ rows: named, configs });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to load channel assignments', details: error.message });
        }
    });

    router.post('/api/admin/action-channels', async (req, res) => {
        try {
            const { action, picks } = req.body || {};
            const actionKey = String(action || '').trim();
            if (!actionKey || (!['crew', 'signup', 'live', 'youtube', 'moderation', 'errors', 'clips'].includes(actionKey) && !/^announcement:\d+$/.test(actionKey))) {
                return res.status(400).json({ error: 'Invalid action' });
            }
            await stateRepo.setActionChannels(actionKey, Array.isArray(picks) ? picks : []);
            res.json({ ok: true });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to save channel assignments', details: error.message });
        }
    });

    router.post('/api/admin/mattermost/toggle', async (req, res) => {
        const { id, active } = req.body;
        await stateRepo.toggleMattermostConfig(id, active);
        res.json({ success: true });
    });

    router.post('/api/admin/mattermost/toggle-youtube', async (req, res) => {
        try {
            const { id, active } = req.body;
            if (id === undefined || active === undefined) return res.status(400).json({ error: 'id and active are required' });
            await stateRepo.toggleMattermostYouTubeNotifications(id, Boolean(active));
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to update Mattermost YouTube setting', details: error.message }); }
    });

    router.post('/api/admin/mattermost/toggle-twitch', async (req, res) => {
        try {
            const { id, active } = req.body;
            if (id === undefined || active === undefined) return res.status(400).json({ error: 'id and active are required' });
            await stateRepo.toggleMattermostTwitchNotifications(id, Boolean(active));
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to update Mattermost go-live setting', details: error.message }); }
    });

    router.post('/api/admin/mattermost/toggle-broadcasts', async (req, res) => {
        try {
            const { id, active } = req.body;
            if (id === undefined || active === undefined) return res.status(400).json({ error: 'id and active are required' });
            await stateRepo.toggleMattermostBroadcastNotifications(id, Boolean(active));
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to update Mattermost broadcasts setting', details: error.message }); }
    });

    router.post('/api/admin/mattermost/update', async (req, res) => {
        try {
            const { id, label } = req.body;
            if (!id || label === undefined) return res.status(400).json({ error: 'ID and label are required' });
            await stateRepo.updateMattermostLabel(id, label);
            res.json({ success: true });
        } catch (error: any) { res.status(500).json({ error: 'Failed to update label', details: error.message }); }
    });

    router.get('/api/admin/mattermost/logs', async (req, res) => {
        try {
            res.json(await stateRepo.getMattermostLogs());
        } catch (error: any) {
            Logger.error('Admin API', 'Failed to fetch Mattermost logs:', error);
            res.status(500).json({ error: 'Failed to fetch Mattermost logs', details: error.message });
        }
    });

    // ----- webhooks -------------------------------------------------------------

    router.get('/api/admin/webhooks', async (req, res) => res.json(await stateRepo.getWebhooks()));
    router.post('/api/admin/webhooks', async (req, res) => {
        const { url, label } = req.body || {};
        if (!url) return res.status(400).json({ error: 'URL is required' });
        await stateRepo.addWebhook({ url: String(url).trim(), label: String(label || '').trim() });
        res.json({ success: true });
    });
    router.delete('/api/admin/webhooks/:id', async (req, res) => {
        await stateRepo.removeWebhook(parseInt(String(req.params.id), 10));
        res.json({ success: true });
    });
    router.post('/api/admin/webhooks/toggle', async (req, res) => {
        const { id, active } = req.body;
        if (id === undefined || active === undefined) return res.status(400).json({ error: 'id and active are required' });
        await stateRepo.toggleWebhook(parseInt(String(id), 10), Boolean(active));
        res.json({ success: true });
    });
    router.post('/api/admin/webhooks/test/:id', async (req, res) => {
        try {
            const webhooks = await stateRepo.getWebhooks();
            const webhook = (webhooks || []).find((w: any) => Number(w.id) === Number(req.params.id));
            if (!webhook) return res.status(404).json({ error: 'Webhook not found' });
            const axios = require('axios');
            const env = getEnv();
            const prefix = (env && env !== 'production') ? `[${String(env).toUpperCase()}] ` : '';
            await axios.post(webhook.url, { text: `${prefix}🧪 **Test from Washodo Ward Admin**\n\nIf you can read this, go-live alerts will use this webhook.` }, { timeout: 10000 });
            res.json({ success: true });
        } catch (error: any) {
            Logger.error('Warden', `Webhook test failed: ${error.message}`);
            res.status(500).json({ error: error.message || 'Webhook test failed' });
        }
    });

    // ----- database portability ------------------------------------------------

    router.get('/api/admin/db/export', async (req, res) => {
        const dbPath = process.env.DATABASE_PATH || './data/streamers.db';
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(dbPath);
        const tables = ['streamer_status', 'notification_log', 'discord_integrations', 'mattermost_configs', 'webhooks', 'tracked_entities', 'streamer_claims', 'streamer_verifications'];
        const data: any = {};
        for (const table of tables) {
            data[table] = db.prepare(`SELECT * FROM ${table}`).all();
        }
        res.setHeader('Content-Disposition', 'attachment; filename=export.json');
        res.setHeader('Content-Type', 'application/json');
        res.send(JSON.stringify(data, null, 2));
    });

    router.post('/api/admin/db/import', async (req, res) => {
        try {
            const data = req.body;
            if (!data || typeof data !== 'object') return res.status(400).json({ error: 'Invalid JSON body' });
            await stateRepo.importData(data);
            res.json({ success: true, message: 'Database import completed successfully' });
        } catch (error: any) {
            Logger.error('DB Import', 'Error:', error);
            res.status(500).json({ error: 'Import failed', details: error.message });
        }
    });

    return router;
}
