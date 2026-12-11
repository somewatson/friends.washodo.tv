import axios from 'axios';
import { withRetry } from '../utils/resilience';
import { getEnvPrefix } from '../utils/env';
import { Logger } from './logger.service';
import { loadJoinConfig } from '../utils/joinConfig';
import { UmamiAnalytics } from './umami.service';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const RATE_LIMIT_PER_IP = 5;
const RATE_LIMIT_GLOBAL_PER_HOUR = 120;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

/**
 * Homepage "build your own network" sign-up. Validates the email, stores the
 * lead in SQLite (so an Mattermost outage never loses it), then pings the
 * configured Mattermost channel. All outbound calls are fire-and-forget: a
 * slow/down notification target must never block or fail the visitor's submit.
 */
export class JoinService {
    private stateRepo: any;
    private ipHits = new Map<string, number[]>();
    private globalHits: number[] = [];

    constructor(stateRepo: any) {
        this.stateRepo = stateRepo;
    }

    private prune(now: number, arr: number[]): number[] {
        return arr.filter(t => now - t < RATE_LIMIT_WINDOW_MS);
    }

    async submit(input: { email?: string, ip?: string }): Promise<{ ok: boolean, error?: string, message?: string }> {
        const email = String(input.email || '').trim().toLowerCase();
        if (!EMAIL_RE.test(email) || email.length > 254) {
            return { ok: false, error: 'Please enter a valid email address.' };
        }

        const now = Date.now();
        const ip = String(input.ip || 'unknown');
        this.ipHits.set(ip, this.prune(now, this.ipHits.get(ip) || []));
        this.globalHits = this.prune(now, this.globalHits);
        // Keep the in-memory limiter from growing without bound.
        if (this.ipHits.size > 1000) {
            for (const [key, hits] of this.ipHits) {
                const kept = this.prune(now, hits);
                if (kept.length === 0) this.ipHits.delete(key);
                else this.ipHits.set(key, kept);
            }
        }
        const ipCount = (this.ipHits.get(ip) || []).length;
        if (ipCount >= RATE_LIMIT_PER_IP || this.globalHits.length >= RATE_LIMIT_GLOBAL_PER_HOUR) {
            return { ok: false, error: 'Too many requests — please try again later.' };
        }

        const cfg = await loadJoinConfig(this.stateRepo);
        if (!cfg.enabled) {
            return { ok: false, error: 'This sign-up is currently unavailable.' };
        }

        try {
            await this.stateRepo.addJoinRequest(email, 'network', ip);
        } catch (err: any) {
            Logger.error('JoinService', `Failed to store join request: ${err.message}`);
        }

        this.ipHits.get(ip)!.push(now);
        this.globalHits.push(now);

        // Mattermost ping — fire-and-forget, never block the visitor on it.
        // The content rides in a "message attachment" (the bordered box); the
        // message line carries the mention + env tag so the ping still works.
        const envPrefix = getEnvPrefix();
        const text = `${envPrefix}New join request`;
        const attachments = [{
            color: '#b60076',
            title: 'New “build your own network” request',
            fallback: `New “build your own network” request — Email: ${email}`,
            text: `**Email:** ${email}\nFrom the Washodo Friends homepage`,
        }];
        postJoinMessage(this.stateRepo, {
            mode: cfg.mode,
            webhook: cfg.webhook,
            channel: cfg.botChannel,
            server: cfg.botServer,
            mention: cfg.mention,
            text,
            attachments,
        }).catch((err: any) =>
            Logger.error('JoinService', `Failed to send join request to Mattermost: ${err.message}`));

        // Analytics — non-critical side effect, never awaited in this path.
        UmamiAnalytics.trackEvent('Join Network Submit', { source: 'network' }, { url: '/api/join/network' }).catch(() => { /* analytics is best-effort */ });

        return { ok: true, message: cfg.success };
    }

    /**
     * Ping the same join-CTA Mattermost channel when a brand-new account signs
     * up on the platform. Same delivery method (webhook or bot) + config gate
     * as the homepage join form; fire-and-forget — a slow/down Mattermost must
     * never fail or slow the signup.
     */
    async postSignup(displayName: string, email: string): Promise<void> {
        try {
            const cfg = await loadJoinConfig(this.stateRepo);
            if (!cfg.enabled) return;
            const envPrefix = getEnvPrefix();
            // Action-centric: the 'signup' action row (server + channel) wins
            // when present; the join page's own fields stay as the fallback.
            const signupRows = (await this.stateRepo?.getActionChannels?.('signup').catch(() => [])) || [];
            const channel = signupRows.length ? String(signupRows[0]?.channel_id || cfg.botChannel) : cfg.botChannel;
            const server = signupRows.length ? String(signupRows[0]?.server_url || cfg.botServer) : cfg.botServer;
            const synthetic = /@oauth\.local$/i.test(String(email || ''));
            const emailLine = synthetic
                ? '**Email:** <not shared — signed up via a connected account>'
                : `**Email:** ${String(email || '—')}`;
            await postJoinMessage(this.stateRepo, {
                mode: cfg.mode,
                webhook: cfg.webhook,
                channel,
                server,
                mention: cfg.mention,
                text: `${envPrefix}New account signup`,
                attachments: [{
                    color: '#a970ff',
                    title: '🎉 New account signup',
                    fallback: `New account signup — ${displayName || 'New friend'}${synthetic ? '' : ` (${email})`}`,
                    text: `**Name:** ${displayName || '—'}\n${emailLine}`,
                }],
            });
        } catch (err: any) {
            Logger.error('JoinService', `Failed to post signup to Mattermost: ${err.message}`);
        }
    }
}

/**
 * Send one message to Mattermost for the join sign-up. Supports both delivery
 * modes: 'webhook' posts to an incoming webhook; 'bot' posts via the bot-token
 * API as the selected Mattermost integration (the same path live alerts use).
 * 'attachments' renders as Mattermost rich message attachments — the bordered
 * "box" card. Shared by the homepage submit and the Warden "Send test message".
 */
export async function postJoinMessage(
    stateRepo: any,
    opts: { mode: 'webhook' | 'bot', webhook: string, channel: string, server?: string, mention?: string, text: string, attachments?: any[] }
): Promise<void> {
    const mention = String(opts.mention || '').trim();
    const body = `${mention ? `${mention} ` : ''}${opts.text}`;
    const onRetry = (err: any, attempt: number) => Logger.info('JoinService', `Mattermost retry ${attempt}: ${err.message}`);
    const attachments = (opts.attachments && opts.attachments.length) ? opts.attachments : undefined;

    if (opts.mode === 'bot') {
        const channelId = String(opts.channel || '').trim();
        if (!channelId) {
            Logger.warn('JoinService', 'Bot delivery selected but no channel ID is configured.');
            return;
        }
        const configs = (await stateRepo?.getMattermostConfigs?.()) || [];
        const active = configs.filter((c: any) => Number(c.is_active) !== 0 && c.bot_token && c.server_url);
        const wanted = String(opts.server || '').trim();
        const bot = active.find((c: any) => String(c.server_url || '').trim() === wanted) || active[0];
        if (!bot) throw new Error('No active Mattermost bot is configured. See Warden → Mattermost.');
        const payload: any = { channel_id: channelId, message: body };
        if (attachments) payload.props = { attachments };
        await withRetry(
            () => axios.post(`${String(bot.server_url).replace(/\/$/, '')}/api/v4/posts`, payload, {
                headers: { Authorization: `Bearer ${bot.bot_token}` },
                timeout: 10000,
            }),
            3,
            1000,
            onRetry
        );
        return;
    }

    const url = String(opts.webhook || '').trim();
    if (!url) return; // store-only: no delivery target configured
    const payload: any = { text: body };
    if (attachments) payload.attachments = attachments;
    await withRetry(
        () => axios.post(url, payload, { timeout: 10000 }),
        3,
        1000,
        onRetry
    );
}
