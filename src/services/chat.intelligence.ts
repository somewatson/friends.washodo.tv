import { Logger } from './logger.service';
import axios from 'axios';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { LlmRepository, DEFAULT_CATEGORIES, DEFAULT_CHANNEL_RULES } from '../repositories/llmRepository';
import { LlmClient } from './llm.client';
import { MattermostNotifier } from './mattermost.notifier';
import { getEnvPrefix } from '../utils/env';
import { mmAttachments, mmColor, mmField } from '../utils/mattermostAttachments';
import {
    WindowMessage,
    buildSystemPrompt,
    buildNumberedWindow,
    buildUserPrompt,
    analysisJsonSchema,
    validateAnalysisResponse,
    countWindowStats,
    dayKey,
} from '../utils/chatAnalysis';

/**
 * Chat-intelligence orchestrator: the analysis job (primary LLM only), the
 * deterministic daily stats job, and the clips crawl. Scheduling lives in the
 * main app (index.ts); this class only knows *how* to run each job.
 *
 * All config is read from the DB at the start of every run — never cached,
 * never hard-coded. LLM features short-circuit cleanly when no usable endpoint
 * is configured (the LlmClient gate), so this is also the model for "unset =
 * disabled".
 */

export interface AnalysisRunSummary {
    disabled: boolean;
    channelsAnalyzed: number;
    recapsAdded: number;
    flagsAdded: number;
    droppedFlags: number;
    alertsSent: number;
}

/** Min message volume for a window to be worth analyzing. */
const MIN_WINDOW_MESSAGES = 5;
/** How far before a clip we look for chat context (10 minutes). */
const CLIP_CHAT_WINDOW_MS = 10 * 60 * 1000;
/** Max chat lines fed to the clip caption (+ shown in the UX / MM card). */
const CLIP_CHAT_LINES = 10;
/** Chat-message count that marks a "spike" (triggers frame sampling). */
const CLIP_SPIKE_MIN = 10;
/** Shared output budget: effectively "let the LLM talk". Structured output
 *  self-terminates at the JSON close + EOS and there is no per-token cost; the
 *  cap exists ONLY as a runaway circuit-breaker for the serial completion
 *  queue (32,768 tokens ≈ 12 min even at a crawl; normal jobs finish in
 *  seconds). Used by caption jobs and the channel analysis recap. */
const LLM_MAX_OUTPUT_TOKENS = 32768;

/** In-memory progress for manual re-caption runs (streaming token counter). */
interface CaptionJob {
    runId: string;
    status: 'running' | 'done' | 'error';
    stage: 'prep' | 'llm';
    streamChars: number;
    startedAt: number;
    updatedAt: number;
    caption?: string;
    error?: string;
}
const captionJobs = new Map<string, CaptionJob>();

/** Steady progress for a background clip crawl (the UI polls this). */
interface CrawlJob {
    runId: string;
    status: 'running' | 'done' | 'error';
    stage: 'channels' | 'captions' | 'done';
    totalChannels: number;
    channelIndex: number;
    currentChannel: string;
    entries: number;
    captions: number;
    /** Channels that returned nothing in-window and fell back to their latest clip. */
    fallbackLatest: number;
    errors: string[];
    startedAt: number;
    updatedAt: number;
    detail?: string;
    error?: string;
}
const crawlJobs = new Map<string, CrawlJob>();

/** Per-channel official download access (Twitch: "am I an editor there?"). */
interface EditorStatus {
    connected: boolean;
    login?: string;
    scopes: string[];
    missingScope: boolean;
    editor: string[];
    notEditor: string[];
    unchecked: string[];
    checkedAt: number;
    error?: string;
}

/** One step of the frame-grab diagnostic log (surfaced on the clips card). */
interface FrameAttempt {
    step: string;
    ok: boolean;
    detail: string;
}

/** Background frame-grab job (the "Grab frames" test step). */
interface FramesJob {
    runId: string;
    status: 'running' | 'done' | 'error';
    stage: 'poster' | 'sampling' | 'done';
    startedAt: number;
    updatedAt: number;
    log: FrameAttempt[];
    summary?: string;
    summaryOk?: boolean;
    images: Array<{ mime: string, base64: string }>;
    error?: string;
}
const frameJobs = new Map<string, FramesJob>();

/** Throttle for the moderation channel alert (per run, min gap). */
const MOD_ALERT_MIN_GAP_MS = 5 * 60 * 1000;

export class ChatIntelligenceService {
    private lastModAlertAt = 0;
    /** Endpoint → time when it may be tried again after a failed health check. */
    private healthFailAt = new Map<string, number>();
    private readonly healthCooldownMs = 5 * 60 * 1000;

    constructor(
        private stateRepo: any,
        private llmRepo: LlmRepository,
        private llm: LlmClient,
        private notifier: MattermostNotifier,
        private twitch: any,
    ) {}

    /** Eligible channels: tracked Twitch, active AND shown (per the plan). */
    private async eligibleChannels(): Promise<any[]> {
        const rows = (await this.stateRepo?.getStreamers?.().catch(() => []) || []) as any[];
        return (rows || []).filter((s: any) => s
            && String(s.platform || 'twitch') !== 'youtube'
            && Number(s.is_active) !== 0
            && Number(s.show_on_page) !== 0
            && String(s.username || '').trim());
    }

    /**
     * Persist the built-in default channel rules into bot_settings the first
     * time (so nobody has to write them). Idempotent: once a value exists —
     * whether the auto-seeded default or a crew override — it stays.
     */
    async ensureDefaultRules(): Promise<string> {
        try {
            const existing = String((await this.stateRepo?.getBotSetting?.('channel_rules_default').catch(() => null))?.value || '').trim();
            if (existing) return existing;
            await this.stateRepo?.setBotSetting?.('channel_rules_default', DEFAULT_CHANNEL_RULES);
            Logger.info('ChatIntelligence', 'Seeded default channel rules (channel_rules_default).');
            return DEFAULT_CHANNEL_RULES;
        } catch (err: any) {
            Logger.warn('ChatIntelligence', `Failed to seed default rules | Context: ${err?.message || err}`);
            return DEFAULT_CHANNEL_RULES;
        }
    }

    /** One shared analysis config (bot_settings) — no per-channel tuning. */
    private async analysisSettings(): Promise<{ windowMinutes: number; maxMessages: number; rulesText: string; categoriesJson: string; glossaryJson: string | null }> {
        const g = async (key: string): Promise<string> =>
            String((await this.stateRepo?.getBotSetting?.(key).catch(() => null))?.value || '');
        const windowMinutes = Math.min(1440, Math.max(5, Number(await g('llm_window_minutes')) || 60));
        const maxMessages = Math.min(500, Math.max(10, Number(await g('llm_max_messages')) || 150));
        const rulesText = await this.ensureDefaultRules();
        const categoriesJson = (await g('channel_categories')).trim() || JSON.stringify(DEFAULT_CATEGORIES);
        const glossaryJson = (await g('channel_emote_glossary')).trim() || null;
        return { windowMinutes, maxMessages, rulesText, categoriesJson, glossaryJson };
    }

    private ffmpegCache: { at: number, ok: boolean } | null = null;
    private channelIdCache = new Map<string, string>();
    /** null = unknown yet, true = launch params accepted, false = must retry plain. */
    private blLaunchParamsOk: boolean | null = null;
    /** Cached editor-probe results (official download access per channel). */
    private editorCache: { at: number, data: EditorStatus } | null = null;

    /** Environment config of the Browserless fallback (for the clips page). */
    async browserlessStatus(): Promise<{ urlSet: boolean, tokenSet: boolean }> {
        return {
            urlSet: Boolean(String(process.env.BROWSERLESS_URL || '').trim()),
            tokenSet: Boolean(String(process.env.BROWSERLESS_TOKEN || '').trim()),
        };
    }

    /** Run a /function request with the v2 launch params (stealth/headless/args),
     *  falling back to a plain session when the instance rejects them with a
     *  4xx that isn't auth (some self-hosted builds 400 unknown query params).
     *  Remembers the outcome so we don't pay a failed attempt per clip. */
    private async blLaunchAttempt(opts: { method: 'get' | 'post', base: string, path: string, body?: Record<string, any>, timeoutMs: number }): Promise<{ res: { status: number, data: any }, usedLaunch: boolean }> {
        if (this.blLaunchParamsOk !== false) {
            try {
                const withLaunch = await this.blRequest({ ...opts, query: this.blLaunchQuery() });
                if (withLaunch.status < 400 || withLaunch.status === 401 || withLaunch.status === 403) {
                    if (withLaunch.status < 400) this.blLaunchParamsOk = true;
                    return { res: withLaunch, usedLaunch: true };
                }
            } catch { /* network hiccup — fall through to a plain attempt */ }
        }
        const res = await this.blRequest(opts);
        this.blLaunchParamsOk = false;
        return { res, usedLaunch: false };
    }

    /** Connection probe against Browserless. The test is REAL, not a ping:
     *  via the authenticated /function endpoint it must launch a browser,
     *  navigate, run JS and return data derived from the page — the exact
     *  chain the frame-grab uses (a plain /json/version 200 proves nothing). */
    async testBrowserless(): Promise<{ ok: boolean, detail: string, ms: number }> {
        const base = String(process.env.BROWSERLESS_URL || '').trim();
        if (!base) return { ok: false, detail: 'BROWSERLESS_URL is not set', ms: 0 };
        const started = Date.now();
        const code = ChatIntelligenceService.blFunction([
            '  var out = { ok: false, pong: null };',
            '  try {',
            "    await page.setViewport({ width: 1280, height: 720 });",
            "    await page.goto('data:text/html,<html><body>pong</body></html>', { waitUntil: 'domcontentloaded', timeout: 20000 });",
            "    out.pong = await page.evaluate(function () { return document.body.textContent.trim(); });",
            '    out.webdriver = await page.evaluate(function () { return !!navigator.webdriver; });',
            '    out.ok = true;',
            '  } catch (e) { out.error = String(e && e.message ? e.message : e); }',
            '  return out;',
        ].join('\n'));
        let res: { status: number, data: any };
        let usedLaunch: boolean;
        try {
            const attempt = await this.blLaunchAttempt({ method: 'post', base, path: 'function', body: { code }, timeoutMs: 30000 });
            res = attempt.res;
            usedLaunch = attempt.usedLaunch;
        } catch (err: any) {
            return { ok: false, detail: String(err?.code || err?.message || err).slice(0, 140), ms: Date.now() - started };
        }
        const ms = Date.now() - started;
        const config = usedLaunch ? 'export default ESM + launch params' : 'export default ESM (launch params rejected → plain)';
        if (res.status >= 200 && res.status < 300 && res.data && res.data.ok === true && String(res.data.pong).trim() === 'pong') {
            const detect = res.data.webdriver ? ' · navigator.webdriver=true (headless-detection risk for Twitch)' : '';
            return { ok: true, detail: `real session OK — authenticated browser rendered 'pong' (${config})${detect} · ${ms}ms`, ms };
        }
        if (res.status === 401 || res.status === 403) {
            return { ok: false, detail: `auth rejected (HTTP ${res.status}): check BROWSERLESS_TOKEN (Bearer header / ?token=)`, ms };
        }
        return { ok: false, detail: `function did not return 'pong': HTTP ${res.status} · ${JSON.stringify(res.data || {}).slice(0, 140)}`, ms };
    }

    /** Runtime probe (cached 5 min): is ffmpeg available for frame sampling? */
    async ffmpegStatus(): Promise<{ ok: boolean, checked: boolean }> {
        const now = Date.now();
        if (this.ffmpegCache && now - this.ffmpegCache.at < 5 * 60 * 1000) {
            return { ok: this.ffmpegCache.ok, checked: true };
        }
        const exec = promisify(execFile);
        let ok: boolean;
        try { await exec('ffmpeg', ['-version'], { timeout: 8000 }); ok = true; } catch { ok = false; }
        this.ffmpegCache = { at: now, ok };
        return { ok, checked: false };
    }

    /** The full analysis pass: windows → primary LLM → validated recaps + flags + alert. */
    async runAnalysis(): Promise<AnalysisRunSummary> {
        if (!this.llm.isConfigured()) {
            Logger.info('ChatIntelligence', 'Analysis skipped: no enabled primary LLM endpoint configured.');
            return { disabled: true, channelsAnalyzed: 0, recapsAdded: 0, flagsAdded: 0, droppedFlags: 0, alertsSent: 0 };
        }
        const primary = this.llm.endpoint('primary')!;
        const primaryKey = String(primary.name || 'primary');
        // Health gate + circuit breaker: a single cheap GET /health decides
        // whether a run happens at all, and an unreachable endpoint pauses the
        // job for a few minutes — instead of every channel writing a near-
        // instant error row (the storm we saw in the request log).
        const cooldownUntil = this.healthFailAt.get(primaryKey) || 0;
        if (Date.now() < cooldownUntil) {
            Logger.info('ChatIntelligence', `Analysis skipped: ${primaryKey} still cooling down after a failed health check.`);
            return { disabled: false, channelsAnalyzed: 0, recapsAdded: 0, flagsAdded: 0, droppedFlags: 0, alertsSent: 0 };
        }
        const health = await this.llm.healthCheck(primary);
        if (!health.ok) {
            this.healthFailAt.set(primaryKey, Date.now() + this.healthCooldownMs);
            Logger.warn('ChatIntelligence', `Analysis skipped: ${primaryKey} unreachable (${health.detail}). Paused ${Math.round(this.healthCooldownMs / 60000)} min.`);
            return { disabled: false, channelsAnalyzed: 0, recapsAdded: 0, flagsAdded: 0, droppedFlags: 0, alertsSent: 0 };
        }

        const channels = await this.eligibleChannels();
        const channelsAnalyzed = channels.length;
        const perChannelFlags = new Map<string, number>();
        let recapsAdded = 0;
        let flagsAdded = 0;
        let droppedFlags = 0;
        // One shared analysis config (bot_settings) — seeded on first use so
        // nobody writes rules; nothing is per-channel anymore.
        const settings = await this.analysisSettings();

        for (const s of channels) {
            const channel = String((s && (s.username ?? '')) || '').toLowerCase().replace(/^#/, '').trim();
            if (!channel) continue;
            const out = await this.analyzeChannel(channel, settings, primary, perChannelFlags)
                .catch((err: any) => {
                    Logger.warn('ChatIntelligence', `Analysis loop failed in #${channel} | Context: ${err?.message || err}`);
                    return null;
                });
            if (out) {
                recapsAdded += out.recapsAdded;
                flagsAdded += out.flagsAdded;
                droppedFlags += out.droppedFlags;
            }
        }

        const alertsSent = perChannelFlags.size && this.llm.isConfigured()
            ? await this.alertModeration(perChannelFlags)
            : 0;
        return { disabled: false, channelsAnalyzed, recapsAdded, flagsAdded, droppedFlags, alertsSent };
    }

    /**
     * One channel's analysis pass: numbers + window + primary completion →
     * validated recap + flags. Flag inserts are deduped on (channel, msg_id,
     * category) so scheduled re-runs and on-demand re-scan pushes are idempotent.
     */
    private async analyzeChannel(
        channel: string,
        settings: { windowMinutes: number; maxMessages: number; rulesText: string; categoriesJson: string; glossaryJson: string | null },
        primary: any,
        perChannelFlags: Map<string, number>,
    ): Promise<{ recapsAdded: number, flagsAdded: number, droppedFlags: number }> {
        // Window: the newest N messages within window_minutes.
        const cutoffIso = new Date(Date.now() - settings.windowMinutes * 60000).toISOString();
        const rows = this.llmRepo.listMessagesSince(channel, cutoffIso, settings.maxMessages);
        if (!rows.length || rows.length < MIN_WINDOW_MESSAGES) {
            return { recapsAdded: 0, flagsAdded: 0, droppedFlags: 0 };
        }
        // Chronological (oldest → newest) for a readable window.
        const msgs: WindowMessage[] = rows.slice().reverse();

        const windowStart = new Date(Number(msgs[0]?.tmi_sent_ts) || Date.now()).toISOString();
        const windowEnd = new Date(Number(msgs[msgs.length - 1]?.tmi_sent_ts) || Date.now()).toISOString();
        const systemPrompt = buildSystemPrompt(channel, {
            rules_text: settings.rulesText,
            emote_glossary: settings.glossaryJson,
            categories: settings.categoriesJson,
        });
        const { lines, byId } = buildNumberedWindow(msgs);
        const userPrompt = buildUserPrompt(lines);

        const started = Date.now();
        let result;
        const primaryKey = String(primary.name || 'primary');
        try {
            result = await this.llm.complete(primary, {
                systemPrompt,
                userContent: userPrompt,
                jsonSchema: analysisJsonSchema(),
                maxTokens: LLM_MAX_OUTPUT_TOKENS,
            });
        } catch (err: any) {
            this.llmRepo.logLlmRequest({
                endpoint: primaryKey, channel, windowStart, windowEnd,
                status: 'error', error: err?.message || String(err), durationMs: Date.now() - started,
            });
            Logger.warn('ChatIntelligence', `Analysis failed in #${channel} | Context: ${err?.message || err}`);
            return { recapsAdded: 0, flagsAdded: 0, droppedFlags: 0 };
        }
        this.llmRepo.logLlmRequest({
            endpoint: primaryKey, channel, windowStart, windowEnd,
            promptTokens: result.promptTokens, completionTokens: result.completionTokens,
            promptPerSecond: result.promptPerSecond, predictedPerSecond: result.predictedPerSecond,
            durationMs: result.durationMs, status: 'ok',
        });
        if (result.finishReason === 'length') {
            Logger.warn('ChatIntelligence', `Analysis output hit the cap in #${channel} (finish_reason=length) — summary/highlights may be cut off.`);
        }

        // Parse + validate; counting stays here (never in the model).
        const summary = String(result.data?.summary || '').trim();
        const highlights = Array.isArray(result.data?.highlights)
            ? result.data.highlights.map((h: any) => String(h).slice(0, 200)).filter(Boolean).slice(0, 3)
            : [];
        const { flags, dropped } = validateAnalysisResponse(result.data, byId);

        let recapsAdded = 0;
        let flagsAdded = 0;
        if (summary) {
            this.llmRepo.insertRecap({ channel, windowStart, windowEnd, summary, highlights, model: String(primary.model || '') });
            recapsAdded += 1;
        }
        for (const f of flags) {
            const msg = byId.get(f.id);
            const msgId = msg?.msg_id || null;
            // Idempotency: a pending flag for the same message+category exists
            // (from an earlier run of the same window) → skip.
            if (this.llmRepo.flagExists(channel, msgId, f.category)) continue;
            this.llmRepo.insertFlag({
                channel,
                msg_id: msgId,
                user_id: msg?.user_id || null,
                username: msg?.username || null,
                category: f.category,
                ruleViolation: f.rule_violation,
                reason: f.reason,
                evidence: f.evidence,
                message: msg?.message || null,
                confidence: f.confidence,
            });
            flagsAdded += 1;
            perChannelFlags.set(channel, (perChannelFlags.get(channel) || 0) + 1);
        }
        return { recapsAdded, flagsAdded, droppedFlags: dropped.length };
    }

    /** On-demand re-scan of one tracked channel: fresh recap + not-yet-flagged flags. */
    async rerunChannel(channel: string): Promise<{ ok: boolean, reason?: string, recapsAdded: number, flagsAdded: number }> {
        const ch = String(channel || '').toLowerCase().replace(/^#/, '').trim();
        if (!ch) return { ok: false, reason: 'no channel', recapsAdded: 0, flagsAdded: 0 };
        if (!this.llm.isConfigured()) return { ok: false, reason: 'LLM not configured', recapsAdded: 0, flagsAdded: 0 };
        const eligible = await this.eligibleChannels();
        const known = (eligible || []).some((s: any) => String((s && (s.username ?? '')) || '').toLowerCase().replace(/^#/, '').trim() === ch);
        if (!known) return { ok: false, reason: 'channel is not tracked/active/shown', recapsAdded: 0, flagsAdded: 0 };
        const primary = this.llm.endpoint('primary')!;
        const out = await this.analyzeChannel(ch, await this.analysisSettings(), primary, new Map<string, number>());
        return { ok: true, recapsAdded: out.recapsAdded, flagsAdded: out.flagsAdded };
    }

    /** One batched, throttled alert to the 'moderation' action channel. */
    private async alertModeration(perChannelFlags: Map<string, number>): Promise<number> {
        const now = Date.now();
        if (now - this.lastModAlertAt < MOD_ALERT_MIN_GAP_MS) {
            Logger.info('ChatIntelligence', 'Moderation alert throttled (last alert too recent).');
            return 0;
        }
        const parts = [...perChannelFlags.entries()].map(([ch, n]) => `#${ch} (${n})`).join(', ');
        const message = `${getEnvPrefix()}⚠️ ${perChannelFlags.size} channel(s) just produced ${[...perChannelFlags.values()].reduce((a, b) => a + b, 0)} chat flag(s): ${parts} — full log at /warden/moderation.`;
        try {
            const sent = await this.notifier.postToAction('moderation', message, mmAttachments({
                color: mmColor('red'),
                title: 'Moderation flags',
                text: parts,
            }));
            this.lastModAlertAt = now;
            return sent;
        } catch (err: any) {
            Logger.warn('ChatIntelligence', `Moderation alert failed | Context: ${err?.message || err}`);
            return 0;
        }
    }

    /** Deterministic daily stats ("counting in SQL/code, never in the model"). */
    async runDailyStats(): Promise<{ channels: number }> {
        const channels = await this.eligibleChannels();
        const sinceIso = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
        let done = 0;
        for (const s of channels) {
            const channel = String(s.username || '').toLowerCase().replace(/^#/, '').trim();
            if (!channel) continue;
            try {
                const rows = this.llmRepo.listMessagesSince(channel, sinceIso, 5000);
                const stats = countWindowStats(rows);
                this.llmRepo.upsertChannelStats({
                    channel,
                    day: dayKey(Date.now()),
                    uniqueChatters: stats.uniqueChatters,
                    totalMessages: stats.totalMessages,
                    topChatters: stats.topChatters,
                    topEmotes: stats.topEmotes,
                    peakHour: stats.peakHour,
                });
                done += 1;
            } catch (err: any) {
                Logger.debug('ChatIntelligence', `Daily stats failed for #${channel} | Context: ${err?.message}`);
            }
        }
        return { channels: done };
    }

    /** Crawl clips for eligible channels; optional LLM caption pass. The window
     *  comes from bot_settings `clip_crawl_window_hours` (default 48) unless the
     *  caller forces `hours`; a channel with nothing in-window falls back to its
     *  LATEST clip regardless of age so every streamer yields ≥1 clip. Progress
     *  (per channel + running tallies) is streamed through onProgress for the
     *  background crawl job. */
    async runClipCrawl(opts: { hours?: number, perChannel?: number, captions?: boolean, onProgress?: (p: Partial<{ totalChannels: number, channelIndex: number, currentChannel: string, entries: number, captions: number, fallbackLatest: number, errors: string[] }>) => void } = {}): Promise<{ entries: number, captions: number, fallbackLatest: number, channels: number }> {
        const settingHours = Number((await this.stateRepo?.getBotSetting?.('clip_crawl_window_hours').catch(() => null))?.value) || 0;
        const hours = Math.min(2160, Math.max(1, Number(opts.hours) || settingHours || 48));
        // Persist an explicitly-chosen window so the cron uses the same one.
        if (opts.hours) await this.stateRepo?.setBotSetting?.('clip_crawl_window_hours', String(hours)).catch(() => null);
        const perChannel = Math.min(20, Math.max(1, Number(opts.perChannel) || 10));
        const flags = Number(opts.captions) === 1 || opts.captions === true;
        const onProgress = opts.onProgress || (() => {});
        const channels = await this.eligibleChannels();
        const usernames = channels.map((s: any) => String(s.username || '').toLowerCase().replace(/^#/, ''));
        const users = await this.twitch?.getUsers?.(usernames).catch(() => []) || [];
        const idByLogin = new Map<string, string>();
        for (const u of users || []) idByLogin.set(String(u.login || '').toLowerCase(), String(u.id || ''));

        let entries = 0;
        let captions = 0;
        let fallbackLatest = 0;
        const errors: string[] = [];
        const clipCaptions = new Map<string, string[]>(); // run-level dedupe per channel
        const startedAt = new Date(Date.now() - hours * 3600 * 1000).toISOString();
        onProgress({ totalChannels: channels.length });
        for (let i = 0; i < channels.length; i += 1) {
            const s = channels[i];
            const channel = String(s.username || '').toLowerCase().replace(/^#/, '');
            const broadcasterId = idByLogin.get(channel);
            onProgress({ channelIndex: i + 1, currentChannel: channel, entries, captions, fallbackLatest });
            if (!broadcasterId) continue;
            try {
                let clips = await this.twitch?.getClips?.(broadcasterId, { first: perChannel, startedAt }).catch(() => []) || [];
                let viaFallback = false;
                if (!clips.length) {
                    // Nothing in the window → grab the latest clip regardless of
                    // age (Twitch serves the newest first when started_at is out).
                    clips = await this.twitch?.getClips?.(broadcasterId, { first: 1 }).catch(() => []) || [];
                    viaFallback = clips.length > 0;
                    if (viaFallback) fallbackLatest += 1;
                }
                for (const c of clips || []) {
                    const clipId = String(c.id || '');
                    if (!clipId || this.llmRepo.clipExists(clipId)) continue;
                    this.llmRepo.upsertClip({
                        clip_id: clipId,
                        channel,
                        title: c.title || null,
                        url: c.url || null,
                        thumbnail: c.thumbnail_url || null,
                        creator: String(c.creator_name || c.broadcaster_name || '').trim() || null,
                        views: Number(c.view_count) || 0,
                        clippedAt: c.created_at || null,
                    });
                    entries += 1;
                    if (flags && this.llm.isConfigured()) {
                        const row = this.llmRepo.getClip(clipId);
                        if (row) {
                            const out = await this.runCaption(this.llm.endpoint('primary')!, row, { retry: false, differentFrom: clipCaptions.get(channel) || [] });
                            if (out?.ok && out.caption) {
                                captions += 1;
                                clipCaptions.set(channel, [...(clipCaptions.get(channel) || []), out.caption].slice(-3));
                            }
                            onProgress({ channelIndex: i + 1, currentChannel: channel, entries, captions, fallbackLatest });
                        }
                    }
                }
            } catch (err: any) {
                const msg = `#${channel}: ${String(err?.message || err).slice(0, 200)}`;
                errors.push(msg);
                onProgress({ errors: errors.slice(-5) });
                Logger.debug('ChatIntelligence', `Clip crawl failed for #${channel} | Context: ${err?.message || err}`);
            }
        }
        onProgress({ entries, captions, fallbackLatest });
        return { entries, captions, fallbackLatest, channels: channels.length };
    }

    /** Kick off the crawl as a background job so the UI can show progress
     *  (per-channel tally — the caption pass is the slow part). */
    async startClipCrawlJob(opts: { hours?: number, perChannel?: number, captions?: boolean } = {}): Promise<{ ok: boolean, jobId: string, error?: string }> {
        const runId = `cc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const job: CrawlJob = {
            runId, status: 'running', stage: 'channels',
            totalChannels: 0, channelIndex: 0, currentChannel: '',
            entries: 0, captions: 0, fallbackLatest: 0, errors: [],
            startedAt: Date.now(), updatedAt: Date.now(),
        };
        crawlJobs.set(runId, job);
        (async () => {
            try {
                const out = await this.runClipCrawl({ ...opts, onProgress: (p) => { Object.assign(job, p); job.updatedAt = Date.now(); } });
                job.status = 'done';
                job.stage = 'done';
                job.detail = `${out.entries} new clip(s), ${out.captions} captioned${out.fallbackLatest ? `, ${out.fallbackLatest} channel(s) via latest-clip fallback` : ''} (${out.channels} channel(s))`;
            } catch (err: any) {
                job.status = 'error';
                job.error = String(err?.message || err).slice(0, 300);
            } finally {
                job.updatedAt = Date.now();
            }
        })();
        return { ok: true, jobId: runId };
    }

    // --- Official download access ("which streamers can we jump MP4s for?") ---

    /** Load the stored clips:edit credential into the Twitch client (lazy and
     *  cheap; called before any caption/frame run and by the editor probe).
     *  Persisted as bot_settings `twitch_clips_token` (a JSON blob). */
    async ensureClipsCredential(): Promise<{ ok: boolean, login?: string, scopes: string[], missingScope: boolean, error?: string }> {
        const raw = String((await this.stateRepo?.getBotSetting?.('twitch_clips_token').catch(() => null))?.value || '');
        if (!raw.trim()) {
            this.twitch?.setClipsCredential?.(null);
            return { ok: false, scopes: [], missingScope: false, error: 'no clips:edit token stored' };
        }
        let parsed: any;
        try {
            parsed = JSON.parse(raw);
        } catch {
            this.twitch?.setClipsCredential?.(null);
            return { ok: false, scopes: [], missingScope: false, error: 'stored clips token is corrupt — re-authorize' };
        }
        this.twitch?.setClipsCredential?.({
            accessToken: String(parsed.access_token || ''),
            refreshToken: String(parsed.refresh_token || ''),
            expiresAt: Number(parsed.expires_at) || 0,
            scopes: Array.isArray(parsed.scopes) ? parsed.scopes.map(String) : [],
            login: String(parsed.login || ''),
        });
        const v = await this.twitch?.validateClipsToken?.().catch(() => ({ ok: false as const, error: 'validate failed' }));
        if (v?.ok !== true) {
            return { ok: false, scopes: [], missingScope: false, login: String(parsed.login || ''), error: String(v?.error || 'invalid token') };
        }
        return { ok: true, login: v.login, scopes: v.scopes || [], missingScope: !(v.scopes || []).includes('clips:edit') };
    }

    /** Newest locally-known clip id for a channel (used to probe editor access —
     *  no extra Helix call needed). */
    private latestClipIdForChannel(channel: string): string | null {
        const rows = (this.llmRepo?.listClips?.({ limit: 500 }) || []) as any[];
        let best: { t: number, id: string } | null = null;
        for (const r of rows) {
            if (String(r.channel || '').toLowerCase() !== String(channel).toLowerCase()) continue;
            const id = String(r.clip_id || '').trim();
            if (!id) continue;
            const t = new Date(String(r.clipped_at || r.created_at || '')).getTime() || 0;
            if (!best || t > best.t) best = { t, id };
        }
        return best ? best.id : null;
    }

    /** Cached (6h) editor probe — which eligible channels accept official
     *  clip-download URLs for the connected clips:edit account. */
    async editorStatus(): Promise<EditorStatus> {
        if (this.editorCache && Date.now() - this.editorCache.at < 6 * 3600 * 1000) return this.editorCache.data;
        return this.refreshEditorStatus();
    }

    /** Run the editor probe now: per eligible channel, ask the official
     *  clip-download endpoint for that channel's newest local clip. A signed
     *  URL back = the connected account is an editor there. */
    async refreshEditorStatus(): Promise<EditorStatus> {
        const base: EditorStatus = { connected: false, missingScope: false, scopes: [], editor: [], notEditor: [], unchecked: [], checkedAt: Date.now() };
        const cred = await this.ensureClipsCredential().catch(() => null);
        if (!cred || !cred.ok) {
            base.error = cred?.error || 'no clips:edit token';
            this.editorCache = { at: Date.now(), data: base };
            return base;
        }
        base.connected = true;
        if (cred.login) base.login = cred.login;
        base.scopes = cred.scopes;
        if (cred.missingScope) {
            base.missingScope = true;
            base.error = 'connected token lacks the clips:edit scope — re-authorize';
            this.editorCache = { at: Date.now(), data: base };
            return base;
        }
        const channels = await this.eligibleChannels();
        const usernames = channels.map((s: any) => String(s.username || '').toLowerCase().replace(/^#/, ''));
        const users = await this.twitch?.getUsers?.(usernames).catch(() => []) || [];
        const idByLogin = new Map<string, string>();
        for (const u of users || []) idByLogin.set(String(u.login || '').toLowerCase(), String(u.id || ''));
        for (const s of channels) {
            const channel = String(s.username || '').toLowerCase().replace(/^#/, '');
            const bid = idByLogin.get(channel);
            if (!bid) { base.unchecked.push(channel); continue; }
            const clipId = this.latestClipIdForChannel(channel);
            if (!clipId) { base.unchecked.push(channel); continue; }
            try {
                const url = await this.twitch?.getClipDownload?.(bid, clipId);
                if (url) base.editor.push(channel); else base.notEditor.push(channel);
            } catch {
                base.unchecked.push(channel);
            }
        }
        this.editorCache = { at: Date.now(), data: base };
        return base;
    }

    /** Drop the in-memory clips credential + cached probe (after disconnecting). */
    clearClipsCredential(): void {
        this.twitch?.setClipsCredential?.(null);
        this.editorCache = null;
    }

    /**
     * Best-effort extraction of caption/description from the raw completion
     * when the top-level JSON parse fails (e.g. output truncated by the token
     * budget) — so a re-caption never silently drops the fields.
     */
    private static extractTextFields(content: string): { caption: string, description: string } {
        const grab = (key: string): string => {
            const m = String(content || '').match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
            return m && m[1] ? String(m[1]).replace(/\\"/g, '"').replace(/\\\\/g, '\\') : '';
        };
        return { caption: grab('caption'), description: grab('description') };
    }

    private async runCaption(primary: any, row: Record<string, any>, opts: { retry: boolean, differentFrom: string[] }): Promise<{ ok: boolean, caption?: string } | null> {
        const clipId = String(row.clip_id || '');
        const channel = String(row.channel || '').toLowerCase().replace(/^#/, '').trim();
        if (!clipId || !channel) return null;
        // Prime the clips:edit credential so the official-download candidate in
        // the frame cascade can actually run (lazy, cheap-read, refreshed).
        await this.ensureClipsCredential().catch(() => null);
        // Heal rows that lost metadata (the pre-COALESCE re-caption wipe, or
        // thin crawls): refetch the clip from Helix and fill the gaps.
        if (!row.title || !row.thumbnail || !row.url || !row.creator) {
            try {
                if (this.twitch?.getClipsById) {
                    const meta = (await this.twitch.getClipsById([clipId])).find((c: any) => String(c.id || '') === clipId);
                    if (meta) {
                        row.title = row.title || meta.title || null;
                        row.thumbnail = row.thumbnail || meta.thumbnail_url || null;
                        row.url = row.url || meta.url || null;
                        row.creator = row.creator || String(meta.creator_name || '').trim() || null;
                        row.views = Number(row.views) || Number(meta.view_count) || 0;
                        row.clipped_at = row.clipped_at || meta.created_at || null;
                    }
                }
            } catch { /* metadata is best-effort */ }
        }
        const started = Date.now();
        try {
            const clippedAt = String(row.clipped_at || new Date().toISOString());
            const clippedMs = new Date(clippedAt).getTime() || Date.now();
            const fromIso = new Date(clippedMs - CLIP_CHAT_WINDOW_MS).toISOString();
            const toIso = new Date(clippedMs).toISOString();
            // Real chat in the window (newest-first API → oldest→newest display).
            const chatRows = this.llmRepo.listMessagesBetween(channel, fromIso, toIso, CLIP_CHAT_LINES);
            const chatChrono = chatRows.slice().reverse();
            const spike = this.llmRepo.countMessagesBetween(channel, fromIso, toIso);
            const spikeHour = spike >= CLIP_SPIKE_MIN ? new Date(clippedMs).getUTCHours() : null;

            // Images: the poster frame always (when the endpoint supports images),
            // plus best-effort sampled frames for spike clips (opt-in via
            // bot_settings clip_frame_sampling — default on when the binary exists).
            // The summary records exactly what was sent (UI + MM thread reply).
            let captionImages = 'endpoint does not accept images';
            let images: Array<{ mime: string, base64: string }> = [];
            if (Number(primary.supports_images) === 1) {
                const built = await this.buildClipImages(row);
                images = built.images;
                captionImages = built.summary;
            }

            const chatLines = chatChrono.map((m) => `[${m.username || '?'}] ${String(m.message || '').slice(0, 200)}`);
            const differentFrom = (opts.differentFrom || []).filter(Boolean).slice(-3);
            const keepDistinct = differentFrom.length
                ? `\nPreviously captioned clips in this stream: ${differentFrom.map((c) => `"${c.slice(0, 80)}"`).join(', ')}. If this clip shows a DIFFERENT moment, write a clearly different caption.`
                : '';
            const userContent = [
                `Channel: #${channel}`,
                `Clip title (the clip-maker's framing — NOT a reliable description of what's on screen): ${String(row.title || '(untitled)').slice(0, 200)}`,
                ...(row.url ? [`Clip link: ${row.url}`] : []),
                `Creator: ${row.creator || '?'} · Views: ${Number(row.views) || 0}`,
                `Chat in the ~10 min before this clip (${spike} messages):`,
                ...(chatLines.length ? chatLines : ['(no captured chat in this window)']),
                keepDistinct,
            ].filter(Boolean).join('\n');
            const systemPrompt = [
                'You write ONE short, fun caption + a longer description + 1-3 plain tag words for a Twitch clip from a cozy anime/gaming community channel.',
                'The clip title is the clip-maker\'s framing — do not trust it to describe what happens; use the chat context.',
                "NAMES ARE PEOPLE: a name in the title (e.g. 'Will') is a person's name, never a modal verb or idiom. Never reinterpret it.",
                'Only describe what the chat context + clip support. No fake events. If context is thin, keep both generic about the moment.',
                'caption: the short punchy hook (under 140 characters).',
                'description: a fuller 2-3 sentence expanded description (under 600 characters) of what happened and why it is a moment — written so it works on its own without the hook.',
                'Return caption + description + 1-3 hashtag-free tags.',
            ].join('\n');

            const promptFor = (different: string[]): string => {
                const extra = different.length
                    ? `\nDifferentiate from: ${different.map((c) => `"${c.slice(0, 80)}"`).join(', ')}.`
                    : '';
                return userContent + extra;
            };
            const schema = {
                name: 'clip_caption',
                schema: {
                    type: 'object',
                    properties: {
                        caption: { type: 'string' },
                        description: { type: 'string' },
                        tags: { type: 'array', items: { type: 'string' } },
                    },
                    // caption is the one we always need; description is a
                    // best-effort extra (a strict requirement here would make
                    // the whole completion fail on models that skip it).
                    required: ['caption', 'tags'],
                },
            };

            const captions = async (opts: { userContent: string }) => this.llm.complete(primary, {
                systemPrompt,
                userContent: opts.userContent,
                jsonSchema: schema,
                images,
                maxTokens: LLM_MAX_OUTPUT_TOKENS,
            });
            let result = await captions({ userContent: promptFor([]) });
            let caption = String(result.data?.caption || '').trim();
            let description = String(result.data?.description || '').trim();
            // Lenient fallback: the completion may parse partially (token
            // budget cutting the output mid-JSON) — pull fields from the raw
            // text so caption/description are never dropped.
            const fromContent = ChatIntelligenceService.extractTextFields(String(result.content || ''));
            if (!caption && fromContent.caption) caption = fromContent.caption;
            if (!description && fromContent.description) description = fromContent.description;
            // Cross-clip dedupe: gave the same caption as its stream-mates? One
            // regeneration pass with 'keep distinct' pushed into the prompt.
            const seen = new Set(differentFrom.map((c) => String(c).trim().toLowerCase()));
            if (caption && seen.has(String(caption).trim().toLowerCase())) {
                const again = await captions({ userContent: promptFor([caption]) });
                result = again;
                caption = String(again.data?.caption || '').trim();
                description = String(again.data?.description || '').trim();
                const againContent = ChatIntelligenceService.extractTextFields(String(again.content || ''));
                if (!caption && againContent.caption) caption = againContent.caption;
                if (!description && againContent.description) description = againContent.description;
            }
            this.llmRepo.logLlmRequest({
                endpoint: String(primary.name || 'primary'), channel,
                promptTokens: result.promptTokens, completionTokens: result.completionTokens,
                promptPerSecond: result.promptPerSecond, predictedPerSecond: result.predictedPerSecond,
                durationMs: result.durationMs, status: 'ok', error: null,
            });
            // Truncation is flagged, never silent (the cap is a breaker only).
            const truncated = result.finishReason === 'length';
            if (truncated) {
                Logger.warn('ChatIntelligence', `Clip caption hit the output cap (${clipId}) — finish_reason=length, output may be cut off.`);
            }

            // Retry accounting: a fresh clip → 0; any re-caption / failed-then-
            // redone clip → previous count + 1.
            const retries = opts.retry && Boolean(row.caption || row.caption_prompt)
                ? (Number(row.caption_retries) || 0) + 1
                : 0;

            this.llmRepo.upsertClip({
                clip_id: clipId, channel,
                title: row.title || null,
                url: row.url || null,
                thumbnail: row.thumbnail || null,
                creator: row.creator || null,
                views: Number(row.views) || 0,
                clippedAt: row.clipped_at || null,
                caption: caption || null,
                description: description || null,
                tags: Array.isArray(result.data?.tags) ? result.data.tags.map((t: any) => String(t)).filter(Boolean).slice(0, 5) : null,
                spikeHour,
                captionPrompt: `${systemPrompt}\n\n${promptFor([])}`,
                captionOutput: (truncated ? '⚠ TRUNCATED (finish_reason=length — the raw output below is cut off).\n\n' : '') + String(result.content || '').slice(0, 1000) || (caption ? JSON.stringify({ caption, description, tags: result.data?.tags }) : ''),
                captionModel: String(primary.model || ''),
                captionImages,
                captionTokensIn: result.promptTokens,
                captionTokensOut: result.completionTokens,
                captionPromptPerS: (result.promptPerSecond != null && Number.isFinite(Number(result.promptPerSecond))) ? Number(result.promptPerSecond) : null,
                captionPredictedPerS: (result.predictedPerSecond != null && Number.isFinite(Number(result.predictedPerSecond))) ? Number(result.predictedPerSecond) : null,
                captionMs: result.durationMs,
                captionRetries: retries,
            });
            if (caption) {
                const fresh = this.llmRepo.getClip(clipId) || row;
                await this.postClipCaption(row, channel, caption, spikeHour, retries, chatChrono, fresh);
            }
            return caption ? { ok: true, caption } : { ok: false };
        } catch (err: any) {
            this.llmRepo.logLlmRequest({
                endpoint: String(primary.name || 'primary'), channel,
                status: 'error', error: err?.message || String(err), durationMs: Date.now() - started,
            });
            // Persist the failure onto the clip row so /warden/clips
            // 'Inspect prompt & output' explains WHY (empty caption, model
            // error, auth…) instead of silently keeping the old caption.
            this.llmRepo.upsertClip({
                clip_id: clipId, channel,
                captionOutput: `ERROR: ${String(err?.message || err).slice(0, 800)}`,
            });
            Logger.warn('ChatIntelligence', `Clip caption failed (${clipId}) | Context: ${err?.message || err}`);
            return { ok: false };
        }
    }

    /** Re-caption one existing clip (the /warden/clips button). */
    async recaptionClip(clipId: string): Promise<{ ok: boolean, caption?: string, error?: string }> {
        const row = this.llmRepo.getClip(String(clipId || ''));
        if (!row) return { ok: false, error: 'clip not found' };
        if (!this.llm.isConfigured()) return { ok: false, error: 'LLM not configured' };
        const primary = this.llm.endpoint('primary')!;
        const out = await this.runCaption(primary, row, { retry: true, differentFrom: [String(row.caption || '')].filter(Boolean) });
        if (!out) return { ok: false, error: 'caption job returned nothing (no prior attempt)' };
        return { ok: out.ok, ...(out.caption ? { caption: out.caption } : {}) };
    }

    /** Kick off an async, streaming re-caption so the UI can show live progress. */
    async startRecaptionJob(clipId: string): Promise<{ ok: boolean, jobId: string, error?: string }> {
        const row = this.llmRepo.getClip(String(clipId || ''));
        if (!row) return { ok: false, jobId: '', error: 'clip not found' };
        if (!this.llm.isConfigured()) return { ok: false, jobId: '', error: 'LLM not configured' };
        await this.ensureClipsCredential().catch(() => null);
        const runId = `rc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const job: CaptionJob = {
            runId, status: 'running', stage: 'prep', streamChars: 0,
            startedAt: Date.now(), updatedAt: Date.now(),
        };
        captionJobs.set(runId, job);
        const primary = this.llm.endpoint('primary')!;
        // Fire-and-forget background run: stream + progress → persist → MM post.
        (async () => {
            try {
                // Healing: refill any metadata that is missing.
                if (!row.title || !row.thumbnail || !row.url || !row.creator) {
                    try {
                        if (this.twitch?.getClipsById) {
                            const meta = (await this.twitch.getClipsById([String(row.clip_id || '')])).find((c: any) => String(c.id || '') === String(row.clip_id || ''));
                            if (meta) {
                                row.title = row.title || meta.title || null;
                                row.thumbnail = row.thumbnail || meta.thumbnail_url || null;
                                row.url = row.url || meta.url || null;
                                row.creator = row.creator || String(meta.creator_name || '').trim() || null;
                                row.views = Number(row.views) || Number(meta.view_count) || 0;
                                row.clipped_at = row.clipped_at || meta.created_at || null;
                            }
                        }
                    } catch { /* metadata optional */ }
                }
                const channel = String(row.channel || '').toLowerCase().replace(/^#/, '').trim();
                const clippedMs = new Date(String(row.clipped_at || '')).getTime() || Date.now();
                const fromIso = new Date(clippedMs - CLIP_CHAT_WINDOW_MS).toISOString();
                const toIso = new Date(clippedMs).toISOString();
                const chatRows = this.llmRepo.listMessagesBetween(channel, fromIso, toIso, CLIP_CHAT_LINES);
                const chatChrono = chatRows.slice().reverse();
                const spike = this.llmRepo.countMessagesBetween(channel, fromIso, toIso);
                const spikeHour = spike >= CLIP_SPIKE_MIN ? new Date(clippedMs).getUTCHours() : null;
                let captionImages = 'endpoint does not accept images';
                let images: Array<{ mime: string, base64: string }> = [];
                if (Number(primary.supports_images) === 1) {
                    const built = await this.buildClipImages(row);
                    images = built.images;
                    captionImages = built.summary;
                }
                const chatLines = chatChrono.map((m) => `[${m.username || '?'}] ${String(m.message || '').slice(0, 200)}`);
                const differentFrom = [String(row.caption || '')].filter(Boolean).slice(-3);
                const keepDistinct = differentFrom.length
                    ? `\nPreviously captioned clips in this stream: ${differentFrom.map((c) => `"${c.slice(0, 80)}"`).join(', ')}. If this clip shows a DIFFERENT moment, write a clearly different caption.`
                    : '';
                const userContent = [
                    `Channel: #${channel}`,
                    `Clip title (the clip-maker's framing — NOT a reliable description of what's on screen): ${String(row.title || '(untitled)').slice(0, 200)}`,
                    ...(row.url ? [`Clip link: ${row.url}`] : []),
                    `Creator: ${row.creator || '?'} · Views: ${Number(row.views) || 0}`,
                    `Chat in the ~10 min before this clip (${spike} messages):`,
                    ...(chatLines.length ? chatLines : ['(no captured chat in this window)']),
                    keepDistinct,
                ].filter(Boolean).join('\n');
                const systemPrompt = [
                    'You write ONE short, fun caption + a longer description + 1-3 plain tag words for a Twitch clip from a cozy anime/gaming community channel.',
                    'The clip title is the clip-maker\'s framing — do not trust it to describe what happens; use the chat context.',
                    "NAMES ARE PEOPLE: a name in the title (e.g. 'Will') is a person's name, never a modal verb or idiom. Never reinterpret it.",
                    'Only describe what the chat context + clip support. No fake events. If context is thin, keep both generic about the moment.',
                    'caption: the short punchy hook (under 140 characters).',
                    'description: a fuller 2-3 sentence expanded description (under 600 characters) of what happened and why it is a moment — written so it works on its own without the hook.',
                    'Return caption + description + 1-3 hashtag-free tags.',
                ].join('\n');
                const schema = {
                    name: 'clip_caption',
                    schema: {
                        type: 'object',
                        properties: {
                            caption: { type: 'string' },
                            description: { type: 'string' },
                            tags: { type: 'array', items: { type: 'string' } },
                        },
                        required: ['caption', 'tags'],
                    },
                };
                const promptFor = (different: string[]): string => {
                    const extra = different.length ? `\nDifferentiate from: ${different.map((c) => `"${c.slice(0, 80)}"`).join(', ')}.` : '';
                    return userContent + extra;
                };

                job.stage = 'llm';
                let result = await this.llm.completeStream(
                    primary,
                    { systemPrompt, userContent: promptFor([]), jsonSchema: schema, images, maxTokens: LLM_MAX_OUTPUT_TOKENS },
                    (info) => { job.streamChars = info.cumulativeChars; job.updatedAt = Date.now(); },
                );
                let caption = String(result.data?.caption || '').trim();
                let description = String(result.data?.description || '').trim();
                const fromContent = ChatIntelligenceService.extractTextFields(result.content);
                if (!caption && fromContent.caption) caption = fromContent.caption;
                if (!description && fromContent.description) description = fromContent.description;
                const seen = new Set(differentFrom.map((c) => String(c).trim().toLowerCase()));
                if (caption && seen.size && seen.has(String(caption).trim().toLowerCase())) {
                    result = await this.llm.completeStream(
                        primary,
                        { systemPrompt, userContent: promptFor([caption]), jsonSchema: schema, images, maxTokens: LLM_MAX_OUTPUT_TOKENS },
                        (info) => { job.streamChars = info.cumulativeChars; job.updatedAt = Date.now(); },
                    );
                    caption = String(result.data?.caption || '').trim();
                    description = String(result.data?.description || '').trim();
                    const againContent = ChatIntelligenceService.extractTextFields(result.content);
                    if (!caption && againContent.caption) caption = againContent.caption;
                    if (!description && againContent.description) description = againContent.description;
                }
                const truncated = result.finishReason === 'length';
                const retries = ((row.caption || row.caption_prompt) ? (Number(row.caption_retries) || 0) + 1 : 0);
                this.llmRepo.upsertClip({
                    clip_id: String(row.clip_id || ''), channel,
                    title: row.title || null, url: row.url || null, thumbnail: row.thumbnail || null,
                    creator: row.creator || null, views: Number(row.views) || 0, clippedAt: row.clipped_at || null,
                    caption: caption || null, description: description || null,
                    tags: Array.isArray(result.data?.tags) ? result.data.tags.map((t: any) => String(t)).filter(Boolean).slice(0, 5) : null,
                    spikeHour,
                    captionPrompt: `${systemPrompt}\n\n${promptFor([])}`,
                    captionOutput: (truncated ? '⚠ TRUNCATED (finish_reason=length — the raw output below is cut off).\n\n' : '') + String(result.content || '').slice(0, 1000),
                    captionModel: String(primary.model || ''),
                    captionImages,
                    captionTokensIn: result.promptTokens, captionTokensOut: result.completionTokens,
                    captionPromptPerS: (result.promptPerSecond != null && Number.isFinite(Number(result.promptPerSecond))) ? Number(result.promptPerSecond) : null,
                    captionPredictedPerS: (result.predictedPerSecond != null && Number.isFinite(Number(result.predictedPerSecond))) ? Number(result.predictedPerSecond) : null,
                    captionMs: result.durationMs, captionRetries: retries,
                });
                this.llmRepo.logLlmRequest({
                    endpoint: String(primary.name || 'primary'), channel,
                    promptTokens: result.promptTokens, completionTokens: result.completionTokens,
                    durationMs: result.durationMs, status: 'ok', error: truncated ? 'finish_reason=length' : null,
                });
                if (caption) await this.postClipCaption(row, channel, caption, spikeHour, retries, chatChrono, this.llmRepo.getClip(String(row.clip_id || '')) || row);
                job.status = 'done';
                if (caption) job.caption = caption;
                if (truncated) Logger.warn('ChatIntelligence', `Clip caption hit the output cap (${row.clip_id}) — finish_reason=length.`);
            } catch (err: any) {
                job.status = 'error';
                job.error = String(err?.message || err).slice(0, 300);
                Logger.warn('ChatIntelligence', `Recaption job failed (${runId}) for ${String(row.clip_id || '')} | Context: ${job.error}`);
            } finally {
                job.updatedAt = Date.now();
            }
        })();
        return { ok: true, jobId: runId };
    }

    /** Progress snapshot for the re-caption UI. */
    getCaptionJob(runId: string): CaptionJob | null {
        const job = captionJobs.get(String(runId || ''));
        if (!job) return null;
        return { ...job };
    }

    /** Unified job lookup (re-caption / frame-grab / clip-crawl) so one polling
     *  endpoint serves every background run on the clips + LLM pages. */
    getJob(runId: string): Record<string, any> | null {
        const r = String(runId || '');
        const c = captionJobs.get(r);
        if (c) return { ...c };
        const f = frameJobs.get(r);
        if (f) return { ...f };
        const w = crawlJobs.get(r);
        if (w) return { ...w };
        return null;
    }

    /** "Grab frames" step: run ONLY the frame pipeline (poster + sampled frames
     *  at 25/50/75% via browserless / direct-download+ffmpeg) with a full
     *  per-attempt log — no LLM call, nothing persisted. Lets the operator test
     *  frame extraction first, before spending a caption run. */
    async startFramesJob(clipId: string): Promise<{ ok: boolean, jobId: string, error?: string }> {
        const row = this.llmRepo.getClip(String(clipId || ''));
        if (!row) return { ok: false, jobId: '', error: 'clip not found' };
        const runId = `fr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const job: FramesJob = {
            runId, status: 'running', stage: 'poster',
            startedAt: Date.now(), updatedAt: Date.now(), log: [], images: [],
        };
        frameJobs.set(runId, job);
        (async () => {
            try {
                job.stage = 'sampling';
                job.updatedAt = Date.now();
                const built = await this.buildClipImages(row);
                job.log = built.log;
                job.images = built.images;
                job.summary = built.summary;
                job.summaryOk = built.summaryOk;
                job.stage = 'done';
                job.status = 'done';
            } catch (err: any) {
                job.status = 'error';
                job.error = String(err?.message || err).slice(0, 300);
                job.log = [...job.log, { step: 'frame grab', ok: false, detail: job.error }];
            } finally {
                job.updatedAt = Date.now();
            }
        })();
        return { ok: true, jobId: runId };
    }

    /** Re-caption clips that still lack a caption (the bulk button). */
    async recaptionAllMissing(limit = 20): Promise<{ ok: boolean, updated: number, error?: string }> {
        if (!this.llm.isConfigured()) return { ok: false, updated: 0, error: 'LLM not configured' };
        const primary = this.llm.endpoint('primary')!;
        const clips = this.llmRepo.listClips({ limit: 100 }).filter((c: any) => !String(c.caption || '').trim()).slice(0, Math.min(50, Math.max(1, Number(limit) || 20)));
        let updated = 0;
        for (const row of clips) {
            const out = await this.runCaption(primary, row, { retry: Boolean(row.caption_prompt), differentFrom: [] });
            if (out?.ok) updated += 1;
        }
        return { ok: updated > 0 || clips.length === 0, updated };
    }

    /** Captured chat around a clip (the /warden/clips 'Chat around clip' block). */
    async getClipChat(clipId: string): Promise<Array<{ username: string | null, message: string, tmi_sent_ts: number | null }>> {
        const row = this.llmRepo.getClip(String(clipId || ''));
        if (!row) return [];
        const clippedMs = new Date(String(row.clipped_at || '')).getTime() || Date.now();
        const rows = this.llmRepo.listMessagesBetween(String(row.channel || ''), new Date(clippedMs - CLIP_CHAT_WINDOW_MS).toISOString(), new Date(clippedMs).toISOString(), CLIP_CHAT_LINES);
        return rows.slice().reverse().map((m) => ({
            username: m.username != null ? String(m.username) : null,
            message: String(m.message || ''),
            tmi_sent_ts: Number.isFinite(Number(m.tmi_sent_ts)) ? Number(m.tmi_sent_ts) : null,
        }));
    }

    /** The 'clips' MM card: thumbnail + "Generated caption:" + clip facts + an
     *  LLM-details line, then a threaded reply carrying the exact prompt/output. */
    private async postClipCaption(
        row: Record<string, any>, channel: string, caption: string, spikeHour: number | null,
        retries: number, chatChrono: Array<Record<string, any>>, freshRow: Record<string, any> | null,
    ): Promise<void> {
        const thumb = String(row.thumbnail || '').trim();
        const num = (v: any): number | null => (Number.isFinite(Number(v)) ? Number(v) : null);
        const inp = num(freshRow?.caption_tokens_in);
        const outp = num(freshRow?.caption_tokens_out);
        const ms = num(freshRow?.caption_ms);
        const os = num(freshRow?.caption_predicted_per_s);
        const model = String(freshRow?.caption_model || '');
        const description = String(freshRow?.description || '').trim();
        const fmt = (v: number | null): string => (v == null ? '?' : `${Math.round(v)}`);

        const mainAttachments: object[] = mmAttachments([
            {
                color: mmColor('teal'),
                title: `✂️ #${channel} — clip caption`,
                text: [
                    thumb ? `[![](${thumb})](${String(row.url || '')})` : '',
                    `**Generated caption:** ${caption}`,
                    description ? `**Description:** ${description}` : '',
                ].filter(Boolean).join('\n\n'),
                fields: [
                    mmField('Clip', String(row.title || '(untitled)').slice(0, 180)),
                    mmField('Creator', String(row.creator || '?').slice(0, 60)),
                    mmField('Views', String(Number(row.views) || 0)),
                    ...(spikeHour != null ? [mmField('Chat spike', `~${spikeHour}:00 UTC`)] : []),
                    ...(retries > 0 ? [mmField('Re-caption', `#${retries}`)] : []),
                    mmField('Watch', String(row.url || '')),
                ],
            },
        ]);
        const chatLines = chatChrono.map((m) => `**${String(m.username || '?')}:** ${String(m.message || '').slice(0, 160)}`);
        if (chatLines.length) {
            mainAttachments.push(...mmAttachments({ color: mmColor('blue'), title: 'Chat around the clip', text: chatLines.join('\n').slice(0, 1500) }));
        }

        // Threaded reply: LLM details (incl. which screen grabs were sent) +
        // the exact prompt (+ raw output) that produced the caption. The root
        // post stays about the clip; the internals live in the thread.
        const imagesSummary = String(freshRow?.caption_images || '').trim() || '(not recorded)';
        const replyAttachment: object[] = mmAttachments([
            {
                color: mmColor('purple'),
                title: 'LLM details',
                text: `${model || '?'} · ${fmt(inp)} prompt / ${fmt(outp)} gen · ${fmt(ms)}ms${os != null ? ` · ${fmt(os)} gen tok/s` : ''} · ${retries > 0 ? `re-caption #${retries}` : 'fresh'}\n\n**Screen grabs sent to the model:** ${imagesSummary}`,
            },
            { color: mmColor('teal'), title: 'Generated caption prompt', text: String(freshRow?.caption_prompt || '(prompt not recorded)').slice(0, 1500) },
            ...(freshRow?.caption_output ? mmAttachments({ title: 'Output', text: String(freshRow.caption_output).slice(0, 800) }) : []),
        ]);

        try {
            const { sent } = await this.notifier.postToActionThreaded(
                'clips',
                `${getEnvPrefix()}✂️ New clip caption — #${channel}`,
                mainAttachments,
                `${getEnvPrefix()}Caption internals — #${channel}`,
                replyAttachment,
            );
            if (sent === 0) {
                Logger.warn('ChatIntelligence', `Clip caption (${row.clip_id}) posted to NO channels — assign 'clips' in Mattermost → Where messages go → Clip captions, or check the server_url matches a Mattermost config.`);
            }
        } catch (err: any) {
            Logger.warn('ChatIntelligence', `Clip caption post failed (${row.clip_id}) | Context: ${err?.message || err}`);
        }
    }

    /**
     * Best-effort images for the caption request: the poster frame (thumbnail)
     * always, plus sampled frames (25/50/75%) via browserless first and the
     * direct-download+ffmpeg fallback. Returns a human summary of EXACTLY what
     * was sent (surfaced in the UI and in the MM thread reply) PLUS the
     * per-attempt log (the clips card's "Grab frames" step renders it).
     */
    private async buildClipImages(row: Record<string, any>): Promise<{ summary: string, summaryOk: boolean, images: Array<{ mime: string, base64: string }>, log: FrameAttempt[] }> {
        const images: Array<{ mime: string, base64: string }> = [];
        const parts: string[] = [];
        const log: FrameAttempt[] = [];
        if (row.thumbnail) {
            const buf = await this.fetchImage(String(row.thumbnail));
            if (buf) {
                images.push({ mime: 'image/jpeg', base64: buf.toString('base64') });
                parts.push('poster frame');
                log.push({ step: 'poster frame', ok: true, detail: `${buf.length} bytes (thumbnail)` });
            } else {
                parts.push('poster frame (fetch failed)');
                log.push({ step: 'poster frame', ok: false, detail: 'thumbnail fetch failed' });
            }
        }
        let frames: Array<{ mime: string, base64: string }> = [];
        let source = '';
        // Frame sampling ALWAYS runs (3 frames at 25/50/75%, regardless of chat
        // traffic) unless the clip_frame_sampling toggle is off. Attempt order:
        // browserless canvas frame-grab → direct download + ffmpeg. Every
        // attempt's outcome lands in the summary AND the per-attempt log.
        const samplingOn = String((await this.stateRepo?.getBotSetting?.('clip_frame_sampling').catch(() => null))?.value || '1') === '1';
        if (samplingOn) {
            const grab = await this.browserlessFrames(row);
            if (grab.frames.length) {
                frames = grab.frames;
                source = 'browserless';
                log.push({ step: 'browserless /function', ok: true, detail: `${grab.frames.length} PNG frame(s) at 25/50/75%` });
            } else {
                log.push({ step: 'browserless /function', ok: false, detail: grab.note || 'no frames' });
                try {
                    const dl = await this.sampleClipFrames(row);
                    if (dl.frames.length) {
                        frames = dl.frames;
                        source = 'ffmpeg';
                        log.push({ step: 'direct download + ffmpeg', ok: true, detail: `${dl.frames.length} PNG frame(s) at 25/50/75% (source: ${dl.source})` });
                    } else {
                        log.push({ step: 'direct download + ffmpeg', ok: false, detail: 'video downloaded but ffmpeg produced no frames' });
                    }
                } catch (err: any) {
                    const msg = String(err?.message || err);
                    log.push({ step: 'direct download + ffmpeg', ok: false, detail: msg.slice(0, 400) });
                }
            }
            images.push(...frames);
            if (frames.length) {
                parts.push(`${frames.length} ${source} frame(s) (25%, 50%, 75%)`);
            } else {
                const fails = log.filter((l) => !l.ok).map((l) => l.detail).filter(Boolean);
                parts.push(`frame sampling failed: ${fails.join(' · ') || 'no frames extracted'}`);
            }
        } else {
            parts.push('frame sampling disabled (clip_frame_sampling=0)');
            log.push({ step: 'frame sampling', ok: false, detail: 'disabled (clip_frame_sampling=0)' });
        }

        return { summary: parts.length ? parts.join(' + ') : '(no images)', summaryOk: frames.length > 0, images: images.slice(0, 4), log };
    }

    private async fetchImage(url: string): Promise<Buffer | null> {
        try {
            const res = await axios.get(url, {
                responseType: 'arraybuffer', timeout: 12000, maxContentLength: 12 * 1024 * 1024,
                headers: { 'User-Agent': 'WashodoWard-Bot/1.0 (https://friends.washodo.tv)' },
            });
            const b = Buffer.from(res.data);
            return b.length ? b : null;
        } catch {
            return null;
        }
    }

    /** Relaxed video sniff: reject bodies Twitch serves that are clearly NOT
     *  video (HTML error pages / JSON), accept anything else — a short clip MP4
     *  may well place its moov atom past the first few KB. ffmpeg is the real
     *  validator; its stderr is surfaced when it fails. */
    private static isLikelyVideoContent(buf: Buffer): boolean {
        if (!buf || buf.length < 32) return false;
        const head = buf.subarray(0, 512).toString('latin1').trimStart();
        if (!head) return false;
        const first = head[0];
        // '<' html / '{' '[' json error pages are never extractable.
        if (first === '<' || first === '{' || first === '[') return false;
        return true;
    }

    /** Browserless v2 is ESM: /function code must `export default` the handler.
     *  (v1's `module.exports` form is gone.) The handler receives { page, context }
     *  and whatever it returns becomes the HTTP response. */
    private static blFunction(body: string): string {
        return `export default async ({ page, context }) => {\n${body}\n};\n`;
    }

    /** v2 launch parameters — the documented query-string mechanism (/function's
     *  JSON body only takes code + context). Passed URL-encoded; individual
     *  params merge with the `launch` JSON (individual params win). */
    private blLaunchQuery(): Record<string, string> {
        return {
            stealth: 'true',
            headless: 'new',
            launch: JSON.stringify({
                args: [
                    '--window-size=1920,1080',
                    '--mute-audio',
                    '--autoplay-policy=no-user-gesture-required',
                    '--disable-blink-features=AutomationControlled',
                ],
            }),
        };
    }

    /** Browserless auth: try the schemes the instances accept — the
     *  x-browserless-token header, then ?token=, then Basic browserless:<token>,
     *  and finally unauthenticated. Returns the first non-auth-rejected
     *  response, or the last auth error when all reject. */
    private async blRequest(opts: { method: 'get' | 'post', base: string, path: string, body?: Record<string, any>, timeoutMs: number, responseType?: 'json' | 'arraybuffer', query?: Record<string, string> }): Promise<{ status: number, data: any }> {
        const token = String(process.env.BROWSERLESS_TOKEN || '').trim();
        const qs = opts.query ? `?${new URLSearchParams(opts.query).toString()}` : '';
        const url0 = `${opts.base.replace(/\/+$/, '')}/${opts.path}${qs}`;
        const common = { 'Content-Type': 'application/json' } as Record<string, string>;
        const respType = (opts.responseType === 'arraybuffer' ? 'arraybuffer' : 'json') as any;
        const attempts: Array<{ url: string, headers: Record<string, string> }> = [];
        if (token) {
            // This instance's proven scheme (visual-loop verify-connection):
            // Authorization: Bearer <token> on the HTTP API, ?token= on WS/CDP.
            attempts.push({ url: url0, headers: { ...common, Authorization: `Bearer ${token}` } });
            attempts.push({ url: url0, headers: { ...common, 'x-browserless-token': token } });
            attempts.push({ url: `${url0}${qs ? '&' : '?'}token=${encodeURIComponent(token)}`, headers: common });
            attempts.push({ url: url0, headers: { ...common, Authorization: `Basic ${Buffer.from(`browserless:${token}`).toString('base64')}` } });
        } else {
            attempts.push({ url: url0, headers: common });
        }
        let last: any = null;
        for (const a of attempts) {
            try {
                const res = opts.method === 'get'
                    ? await axios.get(a.url, { headers: a.headers, timeout: opts.timeoutMs, responseType: respType as any })
                    : await axios.post(a.url, opts.body || {}, { headers: a.headers, timeout: opts.timeoutMs, responseType: respType as any });
                return { status: res.status, data: res.data };
            } catch (err: any) {
                last = err;
                const s = err?.response?.status;
                if (s && s !== 401 && s !== 403) break; // non-auth errors: stop trying
            }
        }
        const status = last?.response?.status;
        if (status) return { status, data: last?.response?.data };
        throw last;
    }

    /**
     * Browserless fallback: let Twitch's own player (headless Chromium) do the
     * CDN auth/handshake, seek to 25%/50%/75% of the clip and capture PNG
     * frames off the <video> element — no video download, no playback token.
     * v2 semantics: the code is an ESM `export default async ({ page, context })`
     * handler (launch params via query string; the clip URL via `context`).
     * Returns [] + a note when Browserless is not configured or the page can't
     * deliver frames (with diagnostics so the reason is never a guess).
     */
    private async browserlessFrames(row: Record<string, any>): Promise<{ frames: Array<{ mime: string, base64: string }>, note: string }> {
        const base = String(process.env.BROWSERLESS_URL || '').trim();
        if (!base) return { frames: [], note: 'not configured' };
        const clipUrl = (row.url && String(row.url).trim()) ? String(row.url).trim() : `https://clips.twitch.tv/${encodeURIComponent(String(row.clip_id || ''))}`;
        const code = ChatIntelligenceService.blFunction([
            '  await page.setViewport({ width: 1280, height: 720 });',
            "  await page.goto(context.url, { waitUntil: 'domcontentloaded', timeout: 45000 });",
            "  await page.waitForFunction(function () { return !!document.querySelector('video'); }, { timeout: 20000 }).catch(function () {});",
            "  try { await page.mouse.click(640, 360); } catch (e) {}",
            "  await page.evaluate(function () { var v = document.querySelector('video'); if (v) { v.muted = true; v.playsInline = true; try { v.play(); } catch (e) {} } });",
            "  try { await new Promise(function (r) { setTimeout(r, 1500); }); await page.mouse.click(640, 360); } catch (e) {}",
            "  await page.evaluate(function () { var v = document.querySelector('video'); if (v) { try { v.play(); } catch (e) {} } });",
            '  var r = await page.evaluate(async function () {',
            "    var v = document.querySelector('video');",
            "    if (!v) return { error: 'no video element' };",
            '    var ready = await new Promise(function (res) {',
            '      var tries = setInterval(function () { if (v.readyState >= 2 || (v.duration > 0 && !v.paused)) { clearInterval(tries); res(true); } }, 250);',
            '      setTimeout(function () { clearInterval(tries); res(false); }, 20000);',
            '    });',
            "    if (!ready) return { error: 'video never became ready', diag: { url: location.href.slice(0, 120), title: String(document.title).slice(0, 80), webdriver: !!navigator.webdriver, readyState: v.readyState, paused: v.paused, vw: v.videoWidth, vh: v.videoHeight, src: String(v.currentSrc || '').slice(0, 120) } };",
            '    var dur = (v.duration && isFinite(v.duration)) ? v.duration : 30;',
            '    var out = [];',
            '    var fracs = [0.25, 0.5, 0.75];',
            '    for (var i = 0; i < fracs.length; i++) {',
            '      var t = Math.max(0, Math.min(dur, dur * fracs[i]));',
            '      v.currentTime = t;',
            '      await new Promise(function (res) { var done = function () { res(); }; v.addEventListener("seeked", done, { once: true }); setTimeout(done, 5000); });',
            '      await new Promise(function (r) { setTimeout(r, 600); });',
            '      try {',
            '        var c = document.createElement("canvas");',
            '        c.width = Math.min(1280, v.videoWidth || 640);',
            '        c.height = v.videoHeight ? Math.round(c.width * v.videoHeight / (v.videoWidth || 1)) : 360;',
            '        c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);',
            '        out.push(c.toDataURL("image/png"));',
            '      } catch (e) { out.push(""); }',
            '    }',
            '    return { duration: dur, frames: out.filter(function (x) { return x && x.length; }) };',
            '  });',
            '  return r;',
        ].join('\n'));
        try {
            const attempt = await this.blLaunchAttempt({ method: 'post', base, path: 'function', body: { code, context: { url: clipUrl } }, timeoutMs: 90000 });
            const res = attempt.res;
            const usedLaunch = attempt.usedLaunch;
            const d = res.data || {};
            if (d.error) {
                const diag = d.diag
                    ? ` | webdriver=${d.diag.webdriver ? 'true (headless detected — Twitch may be refusing playback)' : 'false'} readyState=${d.diag.readyState} paused=${d.diag.paused}${d.diag.vw ? ` video=${d.diag.vw}x${d.diag.vh}` : ''} src=${d.diag.src || 'none'}`
                    : '';
                return { frames: [], note: `${String(d.error).slice(0, 60)}${diag}${usedLaunch ? '' : ' (launch params rejected → plain session)'}` };
            }
            const frames = Array.isArray(d.frames) ? d.frames : [];
            const out: Array<{ mime: string, base64: string }> = [];
            for (const f of frames.slice(0, 3)) {
                const comma = String(f).indexOf(',');
                if (comma > 0) out.push({ mime: 'image/png', base64: String(f).slice(comma + 1) });
            }
            return { frames: out, note: out.length ? '' : `no frames extracted (page loaded, video empty${usedLaunch ? ', launch params' : ''})` };
        } catch (err: any) {
            const isAuth = err?.response?.status === 401;
            if (isAuth) {
                Logger.warn('ChatIntelligence', `Browserless auth rejected (401) — check BROWSERLESS_TOKEN (Bearer header / ?token=): ${row.clip_id}`);
            } else {
                Logger.debug('ChatIntelligence', `Browserless frames unavailable (${row.clip_id}) | Context: ${err?.message || err}`);
            }
            return { frames: [], note: isAuth ? 'auth rejected (401)' : `request failed: ${String(err?.message || err).slice(0, 60)}` };
        }
    }

    /** ffprobe duration + ffmpeg PNG frames at 25/50/75% of a local video file. */
    private async framesFromVideoFile(file: string, label: string): Promise<Array<{ mime: string, base64: string }>> {
        const exec = promisify(execFile);
        let duration = 0;
        try {
            const { stdout } = await exec('ffprobe', ['-v', 'quiet', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { timeout: 10000 });
            duration = Number(String(stdout || '').trim());
        } catch { /* duration optional */ }
        const out: Array<{ mime: string, base64: string }> = [];
        for (const frac of [0.25, 0.5, 0.75]) {
            if (out.length >= 3) break;
            const t = duration > 0 ? Math.max(0, Math.min(duration, duration * frac)) : 0;
            const { stdout: png, stderr } = await exec('ffmpeg', [
                '-ss', t.toFixed(2), '-i', file, '-frames:v', '1', '-vf', 'scale=640:-2',
                '-f', 'image2pipe', '-vcodec', 'png', '-',
            ], { timeout: 25000, encoding: 'buffer' }).catch((err: any) => {
                throw new Error(`ffmpeg (${label}) frame extraction failed: ${String(err?.stderr || err?.message || err).trim().slice(0, 140)}`);
            });
            const b = Buffer.from(png as any);
            if (b.length) out.push({ mime: 'image/png', base64: b.toString('base64') });
        }
        return out;
    }

    /**
     * Fetch the clip's video as a real MP4. Twitch removed the naive
     * thumbnail→.mp4 link, so try, in order:
     *   1. the official Helix clip-download endpoint (own channels),
     *   2. a thumbnail-derived .mp4 / -source.mp4 (still works for some),
     *   3. ?source=1 (legacy).
     * Validates the bytes are an MP4 and returns the first that parses.
     */
    private async fetchClipVideo(row: Record<string, any>): Promise<{ buffer: Buffer, source: string }> {
        const candidates: Array<{ url: string, label: string }> = [];
        // 1) official — resolvable for channels we are the broadcaster/editor of.
        const channel = String(row.channel || '').toLowerCase().replace(/^#/, '').trim();
        if (channel && this.twitch?.getUsers && this.twitch?.getClipDownload) {
            try {
                let bId = this.channelIdCache.get(channel);
                if (!bId) {
                    const users = await this.twitch.getUsers([channel]).catch(() => []);
                    if (users?.[0]?.id) {
                        bId = String(users[0].id);
                        this.channelIdCache.set(channel, bId);
                    }
                }
                if (bId) {
                    const official = await this.twitch.getClipDownload(bId, String(row.clip_id || '')).catch(() => null);
                    if (official) candidates.push({ url: official, label: 'official API' });
                }
            } catch { /* official optional */ }
        }
        // 2) thumbnail-derived (the classic trick, various modern shapes):
        //    -preview-<w>x<h>.jpg / -<w>x<h>.jpg / just a final .jpg.
        const thumb = String(row.thumbnail || '').trim();
        if (thumb) {
            const base0 = thumb.includes('-preview-') ? thumb.split('-preview-')[0] : '';
            if (base0) {
                candidates.push({ url: `${base0}.mp4`, label: 'thumbnail .mp4' });
                candidates.push({ url: `${base0}-source.mp4`, label: 'thumbnail -source.mp4' });
            }
            const stripped = thumb.replace(/-\d+x\d+(\.\w+)?$/i, '');
            if (stripped !== thumb) candidates.push({ url: `${stripped}.mp4`, label: 'thumbnail sized→.mp4' });
            const naive = thumb.replace(/\.\w+$/i, '.mp4');
            if (naive !== thumb) candidates.push({ url: naive, label: 'thumbnail naive .mp4' });
        }
        // 3) legacy ?source=1.
        const url = String(row.url || '').trim();
        if (url) candidates.push({ url: url.includes('?') ? `${url}&source=1` : `${url}?source=1`, label: '?source=1' });

        const seen: string[] = [];
        for (const c of candidates) {
            try {
                const res = await axios.get(c.url, {
                    responseType: 'arraybuffer', timeout: 30000, maxContentLength: 80 * 1024 * 1024,
                    headers: { 'User-Agent': 'WashodoWard-Bot/1.0 (https://friends.washodo.tv)' },
                });
                const buf = Buffer.from(res.data);
                const hex = buf.length ? buf.subarray(0, 8).toString('hex') : 'empty';
                seen.push(`${c.label}:${res.status}(${buf.length}B 0x${hex})`);
                if (buf.length && ChatIntelligenceService.isLikelyVideoContent(buf)) {
                    return { buffer: buf, source: c.label };
                }
            } catch (err: any) {
                seen.push(`${c.label}:ERR ${err?.response?.status || err?.code || 'x'}`);
            }
        }
        throw new Error(`Twitch did not serve an extractable video — tried [${seen.join(', ')}]`);
    }

    /** Direct-download path: fetch the video, then feed it to the shared
     *  ffmpeg frame extractor (3 frames at 25/50/75%). Returns the frames plus
     *  which download candidate won (for the grab-frames log). May throw with
     *  the full candidate forensics when no candidate serves a video. */
    private async sampleClipFrames(row: Record<string, any>): Promise<{ frames: Array<{ mime: string, base64: string }>, source: string }> {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'washodo-clip-'));
        try {
            const { buffer, source } = await this.fetchClipVideo(row);
            const mp4 = path.join(dir, 'clip.mp4');
            fs.writeFileSync(mp4, buffer);
            const frames = await this.framesFromVideoFile(mp4, `download/${source}`);
            return { frames, source };
        } finally {
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
        }
    }
}

export { DEFAULT_CATEGORIES };
