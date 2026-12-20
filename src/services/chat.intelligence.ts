import { Logger } from './logger.service';
import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { LlmRepository, DEFAULT_CATEGORIES, DEFAULT_CHANNEL_RULES } from '../repositories/llmRepository';
import { LlmClient } from './llm.client';
import { MattermostNotifier } from './mattermost.notifier';
import { CopypartyClient } from './copyparty.client';
import { getEnvPrefix } from '../utils/env';
import { mmAttachments, mmColor, mmField, mmEscapeLinks } from '../utils/mattermostAttachments';
import { ScribeClient } from './scribe.client';
import { formatClock, parseTwitchDuration } from '../utils/twitchTime';
import {
    WindowMessage,
    buildSystemPrompt,
    buildNumberedWindow,
    buildUserPrompt,
    analysisJsonSchema,
    validateAnalysisResponse,
    countWindowStats,
    dayKey,
    isFlagWorthy,
} from '../utils/chatAnalysis';
import { RaidEventLike, raidHypeReason } from '../utils/raidHype';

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
    /** Spam-batch cards posted by the trailing flush (0 when batching is idle). */
    batchesPosted: number;
}

/** Min message volume for a window to be worth analyzing. */
const MIN_WINDOW_MESSAGES = 5;
/** How far before a clip we look for chat context (10 minutes). */
const CLIP_CHAT_WINDOW_MS = 10 * 60 * 1000;
/** Max chat lines fed to the clip caption (+ shown in the UX / MM card). */
const CLIP_CHAT_LINES = 10;
/** Chat-message count that marks a "spike" (triggers frame sampling). */
const CLIP_SPIKE_MIN = 10;
/** How many clips to pull when the window comes up empty, so the fallback can
 *  pick the MOST RECENT one by created_at (the API's default order isn't
 *  guaranteed chronological). */
const CLIP_FALLBACK_FETCH = 50;
/** Thumbnail (Twitch CDN) scrape caps — global sliding windows so crawls and
 *  re-captions don't hammer Twitch's image CDN and get us flagged. */
const THUMB_MAX_PER_MINUTE = 20;
const THUMB_MAX_PER_HOUR = 200;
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

/** Progress for a background "caption missing clips" batch run (the
 *  /warden/clips/caption-missing page: operator picks clips → queue → poll). */
interface MissingCaptionJob {
    runId: string;
    status: 'running' | 'done' | 'error';
    stage: 'captioning' | 'done';
    /** How many clips the operator asked for. */
    requested: number;
    /** = requested (the page uses total to draw a progress bar). */
    total: number;
    /** Clips processed so far. */
    done: number;
    /** Clips that got a fresh caption. */
    updated: number;
    /** Clips that failed or were missing (kept separate from skipped). */
    failed: number;
    /** Clips skipped because they already had a caption when the job ran. */
    skipped: number;
    /** Clip ids that finished this run, bucketed by outcome — the page flips
     *  each card live (green ✓ / red ✗ / grey) as they complete. */
    updatedIds: string[];
    failedIds: string[];
    skippedIds: string[];
    /** Title + id of the clip currently being captioned (the page highlights
     *  that card). Cleared when the run finishes. */
    currentClip: string;
    currentClipId: string;
    errors: string[];
    startedAt: number;
    updatedAt: number;
    error?: string;
}
const missingCaptionJobs = new Map<string, MissingCaptionJob>();

/** Steady progress for a background clip crawl (the UI polls this). */
interface CrawlJob {
    runId: string;
    status: 'running' | 'done' | 'error';
    stage: 'channels' | 'captions' | 'done';
    source: 'manual' | 'cron' | 'bulk';
    /** Crawl window in hours (shown in the queue UI). */
    hours?: number;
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

/** Background clip-video download job (the "📥 Download video" button). */
interface VideoJob {
    runId: string;
    status: 'running' | 'done' | 'error';
    stage: 'discover' | 'download' | 'done';
    startedAt: number;
    updatedAt: number;
    log: FrameAttempt[];
    bytes?: number;
    path?: string;
    copypartyUrl?: string;
    error?: string;
}
const videoJobs = new Map<string, VideoJob>();

/** Clip ids whose background Scribe transcription fetch is currently running.
 *  In-process dedupe only — the durable "threads waiting for a transcript"
 *  state lives in SQLite (pending_transcript_threads) so restarts can resume. */
const pendingTranscriptInFlight = new Set<string>();

/** A Mattermost thread/card that triggered a bot action (rescan / re-caption) —
 *  used to reply with permalinks to the fresh cards, and to link back from
 *  them. `label` is the human-friendly name shown in the link list. */
export interface MmThreadRef {
    server_url: string;
    channel_id: string;
    post_id: string;
    label?: string;
}

/** Whisper transcript → compact prompt lines for the caption job. Drops
 *  segments flagged as non-speech (music/game-sound hallucination guard),
 *  prefixes each line with a clock stamp, and caps the total so the prompt
 *  stays light. Exported for tests. */
export function condenseTranscript(segments: Array<Record<string, any>>, maxLines = 18): string[] {
    const out: string[] = [];
    for (const s of segments || []) {
        if (Number(s?.no_speech_prob) > 0.5) continue;
        const text = String(s?.text || '').trim();
        if (!text) continue;
        const start = Number(s?.start ?? s?.source_start ?? 0);
        const secs = Math.max(0, Math.floor(Number.isFinite(start) ? start : 0));
        const h = Math.floor(secs / 3600);
        const m = Math.floor((secs % 3600) / 60);
        const sec = secs % 60;
        const pad = (n: number) => String(n).padStart(2, '0');
        out.push(`[${h ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`}] ${text.slice(0, 160)}`);
        if (out.length >= maxLines) break;
    }
    return out;
}

/**
 * Prompt rule shared by the recap-speech summarizer and the caption jobs:
 * whisper transcribes chat the streamer READS ALOUD too, so attribution must
 * never assume "the streamer said it" — cross-check the captured chat, and stay
 * unattributed when there is no matching chat (speech may be chat read aloud,
 * a Discord call, or game audio).
 */
const SPEECH_ATTRIBUTION_RULE =
    'SPEECH ATTRIBUTION: parts of the transcript may be the STREAMER READING CHAT ALOUD (streamers often read viewer messages on stream). If a transcript line closely matches a chat message you are given (same wording, around the same moment), it is that viewer\'s message being read aloud — say the streamer READ THAT CHAT MESSAGE and credit the user (e.g. \'read @name\'s chat: "…"\'); NEVER present chat-read text as the streamer\'s own words. If a transcript line has NO matching chat, do not attribute the speech to the streamer at all (it could be chat read aloud, a Discord call, or game audio) — describe the moment neutrally, e.g. "the moment includes \'…\'", instead of assigning it to a speaker.';

export class ChatIntelligenceService {
    /** Endpoint → time when it may be tried again after a failed health check. */
    private healthFailAt = new Map<string, number>();
    private readonly healthCooldownMs = 5 * 60 * 1000;
    /** Scribe worker client (clip/VOD cutting + whisper transcription). */
    private readonly scribe: ScribeClient = new ScribeClient();
    /** Twitch-CDN thumbnail scrape limiter (sliding windows, see THUMB_MAX_*). */
    private thumbCalls: Array<number> = [];
    private thumbDenied = false;
    /** Per-target throttle for the 'file upload blocked' errors-channel alert. */
    private uploadWarnedAt = new Map<string, number>();
    private _cp?: CopypartyClient;
    /** In-process guard so overlapping ticks (analysis trailing flush + the
     *  dedicated batch cron) can't double-post the same spam batch. */
    private batchFlushRunning = false;

    /** Lazy Copyparty client (reads DB config + .env password per call). */
    private cp(): CopypartyClient {
        if (!this._cp) this._cp = new CopypartyClient(this.stateRepo);
        return this._cp;
    }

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
    private async analysisSettings(): Promise<{
        windowMinutes: number;
        maxMessages: number;
        rulesText: string;
        categoriesJson: string;
        glossaryJson: string | null;
        nonFlagCategories: string[];
        exemptBots: string[];
        exemptMods: boolean;
        dropDeletedFlags: boolean;
        batchCategories: string[];
        batchMinutes: number;
        batchMax: number;
        /** Spam flags whose message lands this many minutes after a raid are
         *  dropped (raid hype is not spam). 0 = disabled. */
        raidHypeMinutes: number;
    }> {
        const g = async (key: string): Promise<string> =>
            String((await this.stateRepo?.getBotSetting?.(key).catch(() => null))?.value || '');
        const windowMinutes = Math.min(1440, Math.max(5, Number(await g('llm_window_minutes')) || 60));
        const maxMessages = Math.min(500, Math.max(10, Number(await g('llm_max_messages')) || 150));
        const rulesText = await this.ensureDefaultRules();
        const categoriesJson = (await g('channel_categories')).trim() || JSON.stringify(DEFAULT_CATEGORIES);
        const glossaryJson = (await g('channel_emote_glossary')).trim() || null;
        // Categories the analysis may classify (recap context) but NEVER flags —
        // questions are welcome chat, not moderation fodder.
        const nonFlagRaw = (await g('non_flag_categories')).trim();
        let nonFlagCategories: string[] = [];
        try {
            const parsed = JSON.parse(nonFlagRaw);
            nonFlagCategories = Array.isArray(parsed) ? parsed.map((x: any) => String(x)).filter(Boolean) : [];
        } catch { /* older comma-list form */ }
        if (!nonFlagCategories.length && nonFlagRaw) nonFlagCategories = nonFlagRaw.split(',').map((s) => s.trim()).filter(Boolean);
        if (!nonFlagCategories.length) nonFlagCategories = ['question_to_streamer'];
        // Moderation-bot usernames exempt from flagging. Seeded with the usual
        // Twitch suite; the crew can extend (or shrink) via exempt_bot_usernames.
        const DEFAULT_EXEMPT_BOTS = ['nightbot', 'sery_bot', 'moobot', 'streamlabs', 'streamelements', 'fossabot', 'wizebot', 'own3d', 'pretzelrocks', 'snipbot'];
        const botsRaw = (await g('exempt_bot_usernames')).trim();
        let exemptBots: string[] = [];
        try {
            const parsed = JSON.parse(botsRaw);
            exemptBots = Array.isArray(parsed) ? parsed.map((x: any) => String(x)) : [];
        } catch { /* older comma-list form */ }
        if (!exemptBots.length && botsRaw) exemptBots = botsRaw.split(',').map((s) => s.trim()).filter(Boolean);
        exemptBots = (exemptBots.length ? exemptBots : DEFAULT_EXEMPT_BOTS)
            .map((u) => String(u).toLowerCase().replace(/^@/, '').trim())
            .filter(Boolean);
        // Spam batching: which categories accumulate into the per-channel digest
        // instead of posting an instant card, how long a batch may wait, and how
        // many flags cap one card (beyond that, flush immediately — a raid).
        let batchCategories: string[] = [];
        try {
            const parsed = JSON.parse((await g('flag_batch_categories')).trim() || '[]');
            batchCategories = Array.isArray(parsed) ? parsed.map((x: any) => String(x)) : [];
        } catch { /* not JSON */ }
        if (!batchCategories.length) batchCategories = ['spam_or_scam'];
        const batchMinutes = Math.min(1440, Math.max(1, Number(await g('flag_batch_minutes')) || 30));
        const batchMax = Math.min(100, Math.max(3, Number(await g('flag_batch_max')) || 12));
        const raidHypeMinutes = Math.min(60, Math.max(0, Number(await g('raid_hype_window_minutes')) || 5));
        return {
            windowMinutes, maxMessages, rulesText, categoriesJson, glossaryJson, nonFlagCategories,
            exemptBots,
            exemptMods: String(await g('exempt_mods')) !== '0',
            dropDeletedFlags: String(await g('drop_deleted_flags')) !== '0',
            batchCategories,
            batchMinutes,
            batchMax,
            raidHypeMinutes,
        };
    }

    private ffmpegCache: { at: number, ok: boolean } | null = null;
    private channelIdCache = new Map<string, string>();
    /** Cached editor-probe results (official download access per channel). */
    private editorCache: { at: number, data: EditorStatus } | null = null;

    /** Public base URL (for queues/links in MM cards). */
    private siteBase(): string {
        return String(process.env.BASE_URL || 'https://friends.washodo.tv').replace(/\/+$/, '');
    }

    /** Browserless CDP websocket URL (the visual-loop scheme: http→ws + token). */
    private browserlessWs(): string {
        const base = String(process.env.BROWSERLESS_URL || '').trim();
        const token = String(process.env.BROWSERLESS_TOKEN || '').trim();
        if (!base) return '';
        const ws = base.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
        return `${ws}${token ? `?token=${encodeURIComponent(token)}` : ''}`;
    }

    /** Environment config of the Browserless fallback (for the clips page). */
    async browserlessStatus(): Promise<{ urlSet: boolean, tokenSet: boolean }> {
        return {
            urlSet: Boolean(String(process.env.BROWSERLESS_URL || '').trim()),
            tokenSet: Boolean(String(process.env.BROWSERLESS_TOKEN || '').trim()),
        };
    }

    /** Connection probe against Browserless. The test is REAL, not a ping:
     *  an authenticated Playwright CDP session must connect, render a page,
     *  run JS and return page-derived data — the exact mechanism the frame
     *  grab uses (a plain /json/version 200 proves nothing). */
    async testBrowserless(): Promise<{ ok: boolean, detail: string, ms: number }> {
        const started = Date.now();
        const ws = this.browserlessWs();
        if (!ws) return { ok: false, detail: 'BROWSERLESS_URL is not set', ms: 0 };
        let browser: any = null;
        try {
            const { chromium } = await import('playwright');
            const ms = Date.now() - started;
            browser = await chromium.connectOverCDP(ws);
            const context = await browser.newContext({
                userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
                viewport: { width: 1280, height: 720 },
            });
            const page = await context.newPage();
            await page.goto('data:text/html,<html><body>pong</body></html>', { waitUntil: 'domcontentloaded', timeout: 20000 });
            const pong = await page.evaluate(() => document.body.textContent.trim());
            const webdriver = await page.evaluate(() => !!navigator.webdriver);
            if (String(pong).trim() === 'pong') {
                return { ok: true, detail: `real session OK — browserless Playwright (CDP) rendered 'pong' · ${ms}ms${webdriver ? ' · webdriver=true' : ''}`, ms };
            }
            return { ok: false, detail: `session ran but did not render 'pong' (got ${String(pong).slice(0, 20)}) · ${ms}ms`, ms };
        } catch (err: any) {
            return { ok: false, detail: String(err?.code || err?.message || err).slice(0, 140), ms: Date.now() - started };
        } finally {
            if (browser) browser.close().catch(() => { /* best-effort */ });
        }
    }

    /** Sliding-window gate for Twitch-CDN thumbnail scrapes: allow the request
     *  only when we're under both the per-minute and per-hour caps. Marks
     *  thumbDenied when a cap is hit so the poster log says why it was skipped. */
    private canFetchThumb(): boolean {
        const now = Date.now();
        this.thumbCalls = this.thumbCalls.filter((t) => now - t < 3600_000);
        if (this.thumbCalls.length >= THUMB_MAX_PER_HOUR) {
            this.thumbDenied = true;
            return false;
        }
        const thisMinute = this.thumbCalls.filter((t) => now - t < 60_000).length;
        if (thisMinute >= THUMB_MAX_PER_MINUTE) {
            this.thumbDenied = true;
            return false;
        }
        this.thumbCalls.push(now);
        this.thumbDenied = false;
        return true;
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
            return { disabled: true, channelsAnalyzed: 0, recapsAdded: 0, flagsAdded: 0, droppedFlags: 0, alertsSent: 0, batchesPosted: 0 };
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
            return { disabled: false, channelsAnalyzed: 0, recapsAdded: 0, flagsAdded: 0, droppedFlags: 0, alertsSent: 0, batchesPosted: 0 };
        }
        const health = await this.llm.healthCheck(primary);
        if (!health.ok) {
            this.healthFailAt.set(primaryKey, Date.now() + this.healthCooldownMs);
            Logger.warn('ChatIntelligence', `Analysis skipped: ${primaryKey} unreachable (${health.detail}). Paused ${Math.round(this.healthCooldownMs / 60000)} min.`);
            return { disabled: false, channelsAnalyzed: 0, recapsAdded: 0, flagsAdded: 0, droppedFlags: 0, alertsSent: 0, batchesPosted: 0 };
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

        // Trailing spam-batch flush: any channel whose accumulated spam is due
        // (timer elapsed or raid threshold) posts ONE "Spam batch — #channel"
        // card now instead of N instant ones.
        const batchesPosted = await this.flushFlagBatches({ settings }).catch((err: any) => {
            Logger.warn('ChatIntelligence', `Spam-batch flush failed | Context: ${err?.message || err}`);
            return 0;
        });

        const alertsSent = 0; // per-flag cards replace the old batched alert
        return { disabled: false, channelsAnalyzed, recapsAdded, flagsAdded, droppedFlags, alertsSent, batchesPosted };
    }

    /**
     * One channel's analysis pass: numbers + window + primary completion →
     * validated recap + flags. Flag inserts are deduped on (channel, msg_id,
     * category) so scheduled re-runs and on-demand re-scan pushes are idempotent.
     */
    private async analyzeChannel(
        channel: string,
        settings: { windowMinutes: number; maxMessages: number; rulesText: string; categoriesJson: string; glossaryJson: string | null; nonFlagCategories: string[]; exemptBots: string[]; exemptMods: boolean; dropDeletedFlags: boolean; batchCategories: string[]; batchMinutes: number; batchMax: number; raidHypeMinutes: number },
        primary: any,
        perChannelFlags: Map<string, number>,
        source?: MmThreadRef,
    ): Promise<{ recapsAdded: number, flagsAdded: number, droppedFlags: number, posted: MmThreadRef[] }> {
        // Window: the newest N messages within window_minutes. The read is the
        // "clean window" — messages the channel's own mods already deleted, mod
        // messages, and known moderator bots are excluded up front, so the LLM
        // never wastes a window slot (or a flag) on noise the stream handled.
        const cutoffIso = new Date(Date.now() - settings.windowMinutes * 60000).toISOString();
        const rows = this.llmRepo.listMessagesSince(channel, cutoffIso, settings.maxMessages, {
            excludeDeleted: settings.dropDeletedFlags,
            excludeMods: settings.exemptMods,
            excludedUsernames: settings.exemptBots,
        });
        if (!rows.length || rows.length < MIN_WINDOW_MESSAGES) {
            return { recapsAdded: 0, flagsAdded: 0, droppedFlags: 0, posted: [] };
        }
        // Chronological (oldest → newest) for a readable window.
        const msgs: WindowMessage[] = rows.slice().reverse();

        // Raid context for this channel, recorded by the chat-runner from the
        // raid USERNOTICE (tmi 'raided'). Spam-category flags whose message
        // lands inside the raid-hype window are dropped below — a raid notice
        // PRECEDES the hype flurry, so this is trustworthy: real pre-raid spam
        // still flags. Fetch covers the whole analysis window + the max hype
        // window, best-effort (a missing raid log never blocks analysis).
        let raids: RaidEventLike[] = [];
        try {
            const raidSince = new Date(Date.now() - (settings.windowMinutes + settings.raidHypeMinutes) * 60000).toISOString();
            raids = ((await this.stateRepo?.getRecentRaidEvents?.(channel, raidSince).catch(() => [])) || []) as RaidEventLike[];
        } catch { /* raid context is best-effort */ }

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
            return { recapsAdded: 0, flagsAdded: 0, droppedFlags: 0, posted: [] };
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
        const posted: MmThreadRef[] = [];
        if (summary) {
            // Speech around the chat's top highlights (bounded to ≤10 min of
            // audio per hour; chat-only when coverage/machinery is unavailable).
            const speechJson = await this.recapSpeechForWindow(channel, msgs, highlights)
                .catch((err: any) => {
                    Logger.debug('ChatIntelligence', `Recap speech skipped (#${channel}) | Context: ${err?.message || err}`);
                    return null;
                });
            this.llmRepo.insertRecap({ channel, windowStart, windowEnd, summary, highlights, speech: speechJson, model: String(primary.model || '') });
            recapsAdded += 1;
            // Post the recap card to the shared 'moderation' channel.
            const rc = this.llmRepo.getLatestRecap(channel);
            if (rc) {
                const rr = await this.postRecapCard(rc, source).catch(() => [] as MmThreadRef[]);
                if (rr && rr.length) posted.push(...rr);
            }
        }
        for (const f of flags) {
            // The "never flag" allow-list: questions (and anything else the crew
            // adds) stay chat context, never moderation cards — enforced in code
            // so a model slip can't re-flag them.
            if (!isFlagWorthy(f.category, settings.nonFlagCategories)) {
                dropped.push(`never-flag category ${String(f.category || '?')}`);
                continue;
            }
            const msg = byId.get(f.id);
            const msgId = msg?.msg_id || null;
            const username = String(msg?.username || '').toLowerCase();
            // Belt-and-braces re-checks (the window was already clean, but the
            // channel's mod bot could have deleted the message — or a moderator
            // bot could have been added to the exempt list — between the window
            // read and this insert).
            if (settings.dropDeletedFlags && msgId && this.stateRepo?.isMessageDeleted?.(msgId)) {
                dropped.push(`deleted ${String(f.category || '?')} (${msgId})`);
                Logger.debug('ChatIntelligence', `Flag skipped — message deleted | Context: { channel: ${channel}, msg_id: ${msgId} }`);
                continue;
            }
            if (username && settings.exemptBots.includes(username)) {
                dropped.push(`exempt bot @${username} (${String(f.category || '?')})`);
                Logger.debug('ChatIntelligence', `Flag skipped — exempt bot | Context: { channel: ${channel}, user: @${username} }`);
                continue;
            }
            // Raid-hype window: a spam-category flag whose message was sent
            // shortly after a raid is raid hype, not spam — dropped (and
            // counted) instead of fed to the batch. Non-spam categories still
            // flag normally: a raid doesn't grant immunity for real offenses.
            const isBatchable = settings.batchCategories.includes(String(f.category || '').toLowerCase());
            const msgTs = Number(msg?.tmi_sent_ts) || NaN;
            const hype = Number.isFinite(msgTs) ? raidHypeReason(raids, msgTs, settings.raidHypeMinutes) : null;
            if (isBatchable && hype) {
                dropped.push(`${hype} — raid-hype spam window`);
                Logger.debug('ChatIntelligence', `Flag skipped — ${hype} | Context: { channel: ${channel}, msg_id: ${msgId}, category: ${String(f.category || '?')} }`);
                continue;
            }
            // Idempotency: a pending flag for the same message+category exists
            // (from an earlier run of the same window) → skip.
            if (this.llmRepo.flagExists(channel, msgId, f.category)) continue;
            const flagId = this.llmRepo.insertFlag({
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
            // Batchable categories (spam) accumulate — the flush job posts ONE
            // "Spam batch — #channel" card per cadence window, not an instant
            // card per message. Everything else keeps its immediate card.
            if (flagId != null && !isBatchable) {
                const row = this.llmRepo.getFlag(flagId);
                if (row) {
                    const rr = await this.postFlagCard(row, source).catch(() => [] as MmThreadRef[]);
                    if (rr && rr.length) posted.push(...rr);
                }
            }
        }
        return { recapsAdded, flagsAdded, droppedFlags: dropped.length, posted };
    }

    /** On-demand re-scan of one tracked channel: fresh recap + not-yet-flagged flags.
     *  When `source` (the thread that triggered the rescan) is given, the fresh
     *  cards are linked back into it via permalink once the analysis finishes. */
    async rerunChannel(channel: string, source?: MmThreadRef): Promise<{ ok: boolean, reason?: string, recapsAdded: number, flagsAdded: number }> {
        const ch = String(channel || '').toLowerCase().replace(/^#/, '').trim();
        if (!ch) return { ok: false, reason: 'no channel', recapsAdded: 0, flagsAdded: 0 };
        if (!this.llm.isConfigured()) return { ok: false, reason: 'LLM not configured', recapsAdded: 0, flagsAdded: 0 };
        const eligible = await this.eligibleChannels();
        const known = (eligible || []).some((s: any) => String((s && (s.username ?? '')) || '').toLowerCase().replace(/^#/, '').trim() === ch);
        if (!known) return { ok: false, reason: 'channel is not tracked/active/shown', recapsAdded: 0, flagsAdded: 0 };
        const primary = this.llm.endpoint('primary')!;
        const out = await this.analyzeChannel(ch, await this.analysisSettings(), primary, new Map<string, number>(), source);
        // Link the fresh cards (or a "nothing new" note) back into the thread
        // that asked for the re-scan — best-effort, never blocks the response.
        if (source) {
            if (out.posted && out.posted.length) {
                await this.linkNewCards(source, `Rescan #${ch}`, out.posted).catch(() => null);
            } else {
                await this.notifier.postThreadReply(source, `🔁 Rescan of #${ch} finished — nothing new to show this time.`).catch(() => null);
            }
        }
        return { ok: true, recapsAdded: out.recapsAdded, flagsAdded: out.flagsAdded };
    }

    /** Reply into `source` with permalinks to the freshly posted cards (capped
     *  list — the full set still lives in the channel). Shared by rescan and
     *  re-caption so both flows leave a breadcrumb back to the result. */
    private async linkNewCards(source: MmThreadRef, summary: string, posted: MmThreadRef[]): Promise<void> {
        const shown: string[] = [];
        for (const p of (posted || []).slice(0, 5)) {
            const url = await this.notifier.permalinkOf(p.server_url, p.channel_id, p.post_id).catch(() => null);
            if (url) shown.push(`- [${String(p.label || 'new card').slice(0, 80)}](${url})`);
        }
        if (!shown.length) return;
        const more = posted.length > shown.length ? `\n_…and ${posted.length - shown.length} more_` : '';
        const text = `🔁 **${summary}** — new card${posted.length === 1 ? '' : 's'}:\n${shown.join('\n')}${more}\n\n_(the full cards post as new threads in the moderation channel)_`;
        await this.notifier.postThreadReply({ server_url: source.server_url, channel_id: source.channel_id, post_id: source.post_id }, text).catch(() => null);
    }

    /** One flag row by id — used by the warden UI and the MM thread replies so
     *  wording (Flag vs Notable Chat) matches the record being acted on. */
    getFlag(id: number): Record<string, any> | null {
        return this.llmRepo?.getFlag?.(Number(id)) || null;
    }

    /** Post one moderation card (a FLAG or a NOTABLE CHAT) to the shared
     *  'moderation' channel, threaded. The reply-in-thread commands live ONLY in
     *  the thread reply; the main card carries the data + a deep link to the
     *  per-flag warden view. Notables get positive green branding. Returns the
     *  posted card threads so a re-scan can link them back to the source. */
    private async postFlagCard(flag: Record<string, any>, source?: MmThreadRef): Promise<MmThreadRef[]> {
        if (!flag || !flag.id) return [];
        const violation = Number(flag.rule_violation) === 1;
        const kindLabel = violation ? 'Flag' : 'Notable Chat';
        const base = `${getEnvPrefix()}${violation ? '🛡️' : '✨'} ${kindLabel} #${flag.id} — #${String(flag.channel || '?')}`;
        const sourceLink = source ? await this.notifier.permalinkOf(source.server_url, source.channel_id, source.post_id).catch(() => null) : null;
        // Quoted chat text can carry spam/self-promotion links — backtick them
        // so Mattermost never renders a clickable link inside a moderation card.
        const quote = mmEscapeLinks(String(flag.message || flag.evidence || '').slice(0, 300));
        const evidence = mmEscapeLinks(String(flag.evidence || '').slice(0, 300));
        const why = mmEscapeLinks(String(flag.reason || '').slice(0, 300));
        const att: object[] = mmAttachments({
            color: mmColor(violation ? 'red' : 'green'),
            title: `${kindLabel} #${flag.id} · #${String(flag.channel)} · @${String(flag.username || '?')}`,
            text: [
                `“${quote}”`,
                '',
                `**Evidence:** ${evidence}`,
                `**Why:** ${why}`,
                ...(violation ? [] : ['', '_Notable moment in chat — no rule violation. No action needed unless you want to review it._']),
            ].join('\n'),
            fields: [
                mmField('Category', String(flag.category || '—'), true),
                mmField('Kind', violation ? 'rule violation' : 'notable — no rule broken', true),
                mmField('Confidence', Number(flag.confidence ?? 0).toFixed(2), true),
                mmField('Verdict', String(flag.verdict || 'pending'), true),
                mmField('Manage', `${this.siteBase()}/warden/moderation/flag/${flag.id}`, false),
                mmField('Queue', `${this.siteBase()}/warden/moderation`, false),
                ...(sourceLink ? [mmField('Re-run from', `[this review](${sourceLink})`, false)] : []),
            ],
        });
        const replyTitle = `${violation ? 'Flag' : 'Notable'} internals — #${flag.id}`;
        const { roots } = await this.notifier.postToActionThreaded(
            'moderation',
            base,
            att,
            `${getEnvPrefix()}${replyTitle}\n_(reply in this thread with \`@wardbot !safe\` / \`@wardbot !dismiss\` / \`@wardbot !review\` / \`@wardbot !rescan\`)_`,
            [],
            { kind: violation ? 'flag' : 'notable', id: Number(flag.id), channel: String(flag.channel || '') },
        );
        // Remember the first card's thread so the warden UI can reply in-thread too.
        const r0 = roots && roots[0];
        if (r0) this.llmRepo.setFlagMmPost(Number(flag.id), r0);
        const label = `${violation ? '🛡️' : '✨'} ${kindLabel} #${flag.id} — #${String(flag.channel || '?')}`;
        return (roots || []).map((r) => ({ server_url: r.server_url, channel_id: r.channel_id, post_id: r.post_id, label }));
    }

    /**
     * Flush due spam batches: every channel whose accumulated batchable flags
     * are old enough (flag_batch_minutes — the "delay flagging" window) OR past
     * the per-card cap (flag_batch_max — a spam raid) posts ONE combined
     * "Spam batch — #channel" card instead of an instant card per message.
     * Messages the channel's mods deleted while the batch waited are dropped
     * here (and auto-dismissed with a reason — the stream already handled them).
     * Called at the end of every analysis run AND on its own cron. Returns how
     * many batch cards were posted.
     */
    async flushFlagBatches(opts: { settings?: any } = {}): Promise<number> {
        if (this.batchFlushRunning) return 0;
        const settings = opts.settings || await this.analysisSettings().catch(() => null);
        if (!settings || !settings.batchCategories || !settings.batchCategories.length) return 0;
        const pending = this.llmRepo?.listPendingBatchFlags?.({ limit: 200, categories: settings.batchCategories }) || [];
        if (!pending.length) return 0;
        const byChannel = new Map<string, Array<Record<string, any>>>();
        for (const f of pending) {
            const ch = String(f?.channel || '').toLowerCase().replace(/^#/, '').trim();
            if (!ch) continue;
            const list = byChannel.get(ch) || [];
            list.push(f);
            byChannel.set(ch, list);
        }
        this.batchFlushRunning = true;
        let posted = 0;
        try {
            for (const [ch, flags] of byChannel) {
                const ts = flags.map((f) => new Date(String(f?.created_at || '')).getTime()).filter((t) => Number.isFinite(t));
                const oldest = ts.length ? Math.min(...ts) : Date.now();
                // Timer OR raid: the batch goes out as soon as it's either old
                // enough or big enough — never both waiting forever.
                const due = flags.length >= settings.batchMax
                    || Date.now() - oldest >= settings.batchMinutes * 60000;
                if (!due) continue;
                const out = await this.postBatchCard(ch, flags, settings).catch((err: any) => {
                    Logger.warn('ChatIntelligence', `Spam batch failed for #${ch} | Context: ${err?.message || err}`);
                    return null;
                });
                if (!out) continue;
                const included = (out.included || []).map((f: any) => Number(f?.id)).filter((n: number) => Number.isFinite(n) && n > 0);
                this.llmRepo?.markFlagsBatched?.(included, out.root || null);
                posted += 1;
                Logger.info('ChatIntelligence',
                    `Spam batch posted for #${ch} | Context: { flags: ${included.length}, droppedDeleted: ${out.droppedDeleted || 0}, categories: [${settings.batchCategories.join(', ')}] }`);
            }
        } finally {
            this.batchFlushRunning = false;
        }
        return posted;
    }

    /** Post one combined "Spam batch — #channel" card to the shared moderation
     *  channel. Flags whose message was deleted during the wait are dropped
     *  from the card and auto-dismissed (the stream's mods already handled
     *  them). Returns the included flags + the batch thread root (so the flush
     *  can mark them batched and the warden UI can reply in-thread). */
    private async postBatchCard(channel: string, flags: Array<Record<string, any>>, settings: any):
        Promise<{ included: Array<Record<string, any>>, droppedDeleted: number, root: { server_url: string, channel_id: string, post_id: string } | null }> {
        const included: Array<Record<string, any>> = [];
        let droppedDeleted = 0;
        const base = this.siteBase();
        for (const f of flags) {
            const msgId = String(f?.msg_id || '');
            if (msgId && this.stateRepo?.isMessageDeleted?.(msgId)) {
                droppedDeleted += 1;
                this.llmRepo?.setFlagReview?.(Number(f?.id), 'dismissed', 'Message deleted by channel mods before the batch flush.', 'auto-batch');
                continue;
            }
            included.push(f);
        }
        if (!included.length) return { included: [], droppedDeleted, root: null };
        const lines = included.map((f: any) => {
            const who = `@${String(f?.username || '?')}`;
            const quote = mmEscapeLinks(String(f?.message || f?.evidence || '').slice(0, 160));
            const why = String(f?.reason || f?.category || '').slice(0, 90);
            const conf = Number(f?.confidence ?? 0).toFixed(2);
            const manage = `${base}/warden/moderation/flag/${Number(f?.id)}`;
            return `- **${who}** — “${quote}”\n  ${why} · *${conf}* · [Manage #${f?.id}](${manage})`;
        });
        const more = flags.length > included.length ? `\n_${flags.length - included.length} flag(s) dropped — removed by channel mods during the wait._` : '';
        const att: object[] = mmAttachments({
            color: mmColor('red'),
            title: `🛡️ Spam batch — #${String(channel || '?')} (${included.length})`,
            text: `${lines.join('\n')}${more}`,
            fields: [
                mmField('Category', (settings.batchCategories || []).join(', '), true),
                mmField('Channel', `#${String(channel || '?')}`, true),
                mmField('Queue', `${base}/warden/moderation`, false),
                mmField('Links', 'URLs in the quotes are shown as code — unclickable.', false),
            ],
        });
        const { roots } = await this.notifier.postToActionThreaded(
            'moderation',
            `${getEnvPrefix()}🛡️ Spam batch — #${String(channel || '?')} (${included.length})`,
            att,
            `${getEnvPrefix()}Spam batch — #${String(channel || '?')} · ${included.length} flag(s) reviewable\n_(reply in this thread with \`@wardbot !safe\` / \`@wardbot !dismiss\` / \`@wardbot !review\`)\nEach flag keeps its own Manage link — open one to act on that message._`,
            [],
            { kind: 'batch', channel: String(channel || ''), count: included.length },
        );
        const root = roots && roots[0] ? { server_url: roots[0].server_url, channel_id: roots[0].channel_id, post_id: roots[0].post_id } : null;
        return { included, droppedDeleted, root };
    }

    /** Post one channel recap to the shared 'moderation' channel, threaded.
     *  Returns the posted card threads so a re-scan can link them back. */
    // --- recap speech (around chat highlights, bounded) ----------------------

    /** Transcribe ONE short pocket of a VOD (audio-only). null on any failure
     *  or when nothing is spoken (music/silence). */
    private async transcribeVodSlice(vodId: string, start: number, end: number): Promise<{ text: string; stamp: string } | null> {
        if (!this.scribe?.isConfigured?.()) return null;
        const sub = await this.scribe.submitJob({
            url: `https://www.twitch.tv/videos/${String(vodId)}`,
            start, end,
            media: 'none', transcribe: true, upload: false,
            idempotency_key: `recap_${String(vodId)}_${start}_${Date.now()}`,
            metadata: { source: 'ward-recap' },
        });
        if (!sub.ok || !sub.job?.id) return null;
        const { job, terminal } = await this.scribe.pollJob(sub.job.id, { timeoutMs: 120000, intervalMs: 1500 });
        const t = terminal && job.status === 'completed' ? await this.scribe.fetchTranscript(sub.job.id).catch(() => null) : null;
        await this.scribe.deleteJob(sub.job.id).catch(() => null);
        if (!t || !Array.isArray(t.segments)) return null;
        const segs = t.segments.filter((s: any) => String(s?.text || '').trim());
        if (!segs.length) return null;
        const text = segs.map((s: any) => String(s.text || '').trim()).join(' ').slice(0, 240);
        const s0 = Math.max(0, Math.floor(Number(segs[0]?.start) || 0));
        const h = Math.floor(s0 / 3600), m = Math.floor((s0 % 3600) / 60), s = s0 % 60;
        const p = (n: number) => String(n).padStart(2, '0');
        return { text, stamp: h ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}` };
    }

    /** One short LLM call: a past-tense sentence per moment, quoting the
     *  transcript — nothing beyond what is actually spoken. */
    private async summarizeRecapSpeech(channel: string, items: Array<{ stamp: string, text: string, chatLines?: Array<string> }>): Promise<Array<{ idx: number, note: string }> | null> {
        if (!this.llm.isConfigured()) return null;
        const primary = this.llm.endpoint('primary');
        if (!primary) return null;
        const userContent = `Channel: #${String(channel || '').replace(/^#/, '')}\n\n${items.map((it, i) => {
            const chat = Array.isArray(it.chatLines) && it.chatLines.length
                ? `\nchat visible at that moment: ${it.chatLines.slice(0, 8).join(' · ')}`
                : '\n(no chat captured at that moment)';
            return `[${i + 1}] ${it.stamp} · ${it.text.slice(0, 220)}${chat}`;
        }).join('\n')}`;
        const systemPrompt = 'You summarize what was SAID in 1-3 short moments of a stream recap. For each moment write ONE concise past-tense sentence about what was spoken, quoting a short key phrase in double quotes. ONLY quote/paraphrase what is actually in the transcript text — never add words that are NOT in it. IMPORTANT: the streamer\'s name and gender are UNKNOWN. Never use gendered pronouns (he/she/him/her) and never guess a name or anything about the person — refer only as "the streamer" or, better, phrase the sentence without a subject (e.g. \'"these things suck", over the off-road vehicles\'). ' + SPEECH_ATTRIBUTION_RULE;
        try {
            const result = await this.llm.complete(primary, {
                systemPrompt,
                userContent,
                jsonSchema: {
                    name: 'recap_speech',
                    schema: {
                        type: 'object',
                        properties: {
                            items: {
                                type: 'array',
                                items: {
                                    type: 'object',
                                    properties: { idx: { type: 'integer' }, note: { type: 'string' } },
                                    required: ['idx', 'note'],
                                },
                            },
                        },
                        required: ['items'],
                    },
                },
                maxTokens: 2048,
            });
            return (Array.isArray(result.data?.items) ? result.data.items : [])
                .map((x: any) => ({ idx: Number(x?.idx), note: String(x?.note || '').slice(0, 240) }))
                .filter((x: any) => Number.isInteger(x.idx) && x.idx >= 1 && x.idx <= items.length && x.note);
        } catch (err: any) {
            Logger.debug('ChatIntelligence', `Recap speech summarizer failed | Context: ${err?.message || err}`);
            return null;
        }
    }

    /** Map highlights → message timestamps, topped up with the densest-message
     *  spikes (falls back to real chat moments when a highlight doesn't match a
     *  captured line). Shared by the live recap path and the backfill button. */
    private pickSpeechMoments(msgs: Array<any>, highlights: string[], momentCount: number, pad: number): Array<{ ts: number, highlight: string }> {
        const norm = (s: string) => String(s || '').toLowerCase().replace(/[«»"“”‘’'*_]/g, '').trim();
        const used = new Set<string>();
        const picks: Array<{ ts: number, highlight: string }> = [];
        for (const h of highlights || []) {
            const hn = norm(h).slice(0, 120);
            const msg = msgs.find((mm) => {
                const mn = norm(mm?.message);
                return hn && mn && (mn === hn || mn.includes(hn) || hn.includes(mn));
            });
            if (msg && Number.isFinite(Number(msg?.tmi_sent_ts)) && !used.has(String(msg.tmi_sent_ts))) {
                used.add(String(msg.tmi_sent_ts));
                picks.push({ ts: Number(msg.tmi_sent_ts), highlight: String(h).slice(0, 160) });
            }
        }
        // Fill up with the densest-message pockets (chat spikes) when fewer than
        // the highlight mapping matched.
        while (picks.length < momentCount) {
            let best: any = null;
            let bestCount = 0;
            for (const mm of msgs) {
                const t = Number(mm?.tmi_sent_ts);
                if (!Number.isFinite(t) || used.has(String(t))) continue;
                let c = 0;
                for (const o of msgs) {
                    const ot = Number(o?.tmi_sent_ts);
                    if (Number.isFinite(ot) && Math.abs(ot - t) <= pad * 1000) c += 1;
                }
                if (c >= 2 && c > bestCount) { best = mm; bestCount = c; }
            }
            if (!best) break;
            used.add(String(best.tmi_sent_ts));
            picks.push({ ts: Number(best.tmi_sent_ts), highlight: '' });
        }
        return picks;
    }

    /** Grab speech around the chat's top highlights (bounded). Returns a JSON
     *  string of moments ({ ts, highlight, stamp, text, note }), or null. */
    private async recapSpeechForWindow(channel: string, msgs: Array<any>, highlights: string[]): Promise<string | null> {
        if (!this.scribe?.isConfigured?.()) return null;
        if (!msgs || !msgs.length) return null;
        const momentCount = Math.min(4, Math.max(1, Number((await this.stateRepo?.getBotSetting?.('recap_speech_moments').catch(() => null))?.value) || 3));
        const pad = Math.min(300, Math.max(30, Number((await this.stateRepo?.getBotSetting?.('recap_speech_pad_seconds').catch(() => null))?.value) || 60));
        // 10-minute budget per hour of VOD.
        if (momentCount * 2 * pad > 600) return null;

        const picks = this.pickSpeechMoments(msgs, highlights, momentCount, pad);
        if (!picks.length) return null;

        // The VOD that covers the window (stream-start anchor → VOD-seconds).
        const users = (await this.twitch?.getUsers?.([channel]).catch(() => [])) || [];
        const uid = users[0]?.id;
        if (!uid) return null;
        const { videos } = (await this.twitch?.getVideos?.(uid, { first: 1 }).catch(() => ({ videos: [] as any[], cursor: null }))) || { videos: [] as any[], cursor: null };
        const vod = videos?.[0];
        if (!vod) return null;
        const anchorMs = new Date(String(vod.published_at || vod.created_at || '')).getTime();
        const durSec = parseTwitchDuration(vod.duration);
        if (!Number.isFinite(anchorMs) || anchorMs <= 0 || durSec <= 0) return null;

        const items: Array<{ ts: number, highlight: string, stamp: string, text: string, note: string | null, chatLines?: Array<string> }> = [];
        for (const p of picks) {
            const secAbs = (p.ts - anchorMs) / 1000;
            if (secAbs < -10 || secAbs > durSec + 10) continue; // not covered by this VOD
            const out = await this.transcribeVodSlice(String(vod.id), Math.max(0, Math.floor(secAbs - pad)), Math.min(durSec, Math.ceil(secAbs + pad)));
            if (!out) continue;
            const chatNear = this.llmRepo?.listMessagesBetween
                ? (this.llmRepo.listMessagesBetween(channel, new Date(p.ts - 20 * 1000).toISOString(), new Date(p.ts + 20 * 1000).toISOString(), 8) || [])
                : [];
            items.push({
                ts: p.ts, highlight: p.highlight, stamp: out.stamp, text: out.text, note: null,
                chatLines: chatNear.map((cm: any) => `@${String(cm.username || '?')}: ${String(cm.message || '').slice(0, 160)}`),
            });
            if (items.length >= momentCount) break;
        }
        if (!items.length) return null;

        const notes = await this.summarizeRecapSpeech(channel, items);
        if (notes) {
            for (const n of notes) {
                const it = items[n.idx - 1];
                if (it) it.note = n.note;
            }
        }
        return JSON.stringify(items.map((it) => ({ ts: it.ts, highlight: it.highlight, stamp: it.stamp, text: it.text, note: it.note })));
    }

    /** Backfill speech for a STORED recap (the /warden/recaps "Add speech"
     *  button): re-derive the moments from the captured chat of the recap's own
     *  window + highlights, then grab the whisper pockets from the VOD that
     *  covered them (paging back through recent archives, not just the newest). */
    async transcribeRecapSpeech(recapId: number | string): Promise<{ ok: boolean, moments?: number, speech?: string, error?: string }> {
        const row = this.llmRepo.getRecapById?.(Number(recapId)) || null;
        if (!row) return { ok: false, error: 'recap not found' };
        if (!this.scribe?.isConfigured?.()) return { ok: false, error: 'Scribe is not configured' };
        const channel = String(row.channel || '').replace(/^#/, '').trim().toLowerCase();
        if (!channel) return { ok: false, error: 'recap has no channel' };
        const fromIso = String(row.window_start || '');
        const toIso = String(row.window_end || '');
        const highlights = (() => { try { return JSON.parse(String(row.highlights || '[]')); } catch { return []; } })();
        const msgs = (fromIso && toIso) ? (this.llmRepo.listMessagesBetween?.(channel, fromIso, toIso, 500) || []) : [];
        if (!Array.isArray(msgs) || !msgs.length) return { ok: false, error: 'no captured chat for this recap window' };
        const momentCount = Math.min(4, Math.max(1, Number((await this.stateRepo?.getBotSetting?.('recap_speech_moments').catch(() => null))?.value) || 3));
        const pad = Math.min(300, Math.max(30, Number((await this.stateRepo?.getBotSetting?.('recap_speech_pad_seconds').catch(() => null))?.value) || 60));
        if (momentCount * 2 * pad > 600) return { ok: false, error: 'speech budget would exceed 10 min/hour — lower moments or pad' };
        const picks = this.pickSpeechMoments(msgs, highlights, momentCount, pad);
        if (!picks.length) return { ok: false, error: 'no highlight moments to transcribe' };

        const users = (await this.twitch?.getUsers?.([channel]).catch(() => [])) || [];
        const uid = users[0]?.id;
        if (!uid) return { ok: false, error: 'could not resolve the channel' };

        // A VOD that covers the recap's window — page back through recent
        // archives and pick the one whose [start, start+duration] contains a
        // moment (old recaps need the archive FROM that period, not the newest).
        let covering: { id: string, anchorMs: number, durSec: number } | null = null;
        let cursor: string | null = null;
        for (let page = 0; page < 6 && !covering; page += 1) {
            const { videos, cursor: c }: { videos: any[], cursor: string | null } = (await this.twitch?.getVideos?.(uid, { first: 25, cursor }).catch(() => ({ videos: [] as any[], cursor: null }))) || { videos: [] as any[], cursor: null };
            for (const v of videos || []) {
                const a = new Date(String(v.published_at || v.created_at || '')).getTime();
                const d = parseTwitchDuration(v.duration);
                if (!Number.isFinite(a) || a <= 0 || d <= 0) continue;
                if (picks.some((p) => (p.ts - a) / 1000 >= -10 && (p.ts - a) / 1000 <= d + 10)) {
                    covering = { id: String(v.id), anchorMs: a, durSec: d };
                    break;
                }
            }
            cursor = c || null;
        }
        if (!covering) return { ok: false, error: 'no VOD covers this recap window (too old or removed)' };

        const items: Array<{ ts: number, highlight: string, stamp: string, text: string, note: string | null, chatLines?: Array<string> }> = [];
        for (const p of picks) {
            const secAbs = (p.ts - covering.anchorMs) / 1000;
            if (secAbs < -10 || secAbs > covering.durSec + 10) continue;
            const out = await this.transcribeVodSlice(covering.id, Math.max(0, Math.floor(secAbs - pad)), Math.min(covering.durSec, Math.ceil(secAbs + pad)));
            if (!out) continue;
            const chatNear = this.llmRepo?.listMessagesBetween
                ? (this.llmRepo.listMessagesBetween(channel, new Date(p.ts - 20 * 1000).toISOString(), new Date(p.ts + 20 * 1000).toISOString(), 8) || [])
                : [];
            items.push({
                ts: p.ts, highlight: p.highlight, stamp: out.stamp, text: out.text, note: null,
                chatLines: chatNear.map((cm: any) => `@${String(cm.username || '?')}: ${String(cm.message || '').slice(0, 160)}`),
            });
            if (items.length >= momentCount) break;
        }
        if (!items.length) return { ok: false, error: 'nothing transcribable in those moments (quiet?)' };
        const notes = await this.summarizeRecapSpeech(channel, items);
        if (notes) for (const n of notes) { const it = items[n.idx - 1]; if (it) it.note = n.note; }
        const speech = JSON.stringify(items.map((it) => ({ ts: it.ts, highlight: it.highlight, stamp: it.stamp, text: it.text, note: it.note })));
        this.llmRepo.setRecapSpeech?.(Number(row.id), speech);
        return { ok: true, moments: items.length, speech };
    }

    private async postRecapCard(recap: Record<string, any>, source?: MmThreadRef): Promise<MmThreadRef[]> {
        if (!recap || !recap.channel) return [];
        const highlights = (() => {
            try { return JSON.parse(String(recap.highlights || '[]')); } catch { return []; }
        })();
        const hl = Array.isArray(highlights) && highlights.length
            ? `\n\n**Highlights:**\n${highlights.slice(0, 3).map((h: any) => `- ${String(h).slice(0, 200)}`).join('\n')}`
            : '';
        // Speech around the top moments (from the whisper grab, bounded).
        let spk = '';
        try {
            const speech = (() => { try { return JSON.parse(String(recap.speech || '[]')); } catch { return []; } })();
            if (Array.isArray(speech) && speech.length) {
                const lines = speech.slice(0, 4).map((m: any) => {
                    const note = m?.note ? String(m.note) : (m?.text ? `""${String(m.text).slice(0, 80)}""` : '');
                    const who = m?.highlight ? ` when chat flagged \`${String(m.highlight).slice(0, 60)}\`` : '';
                    return `- ${note}${who}`;
                });
                if (lines.length) spk = `\n\n**🗣 What was said:**\n${lines.join('\n')}`;
            }
        } catch { /* no speech */ }
        const sourceLink = source ? await this.notifier.permalinkOf(source.server_url, source.channel_id, source.post_id).catch(() => null) : null;
        const att: object[] = [{
            color: mmColor('blue'),
            title: `💬 Chat recap — #${String(recap.channel)}`,
            text: `${String(recap.summary || '').slice(0, 900)}${hl}${spk}`,
            fields: [
                mmField('Channel', `#${String(recap.channel)}`, true),
                ...(sourceLink ? [mmField('Re-run from', `[this review](${sourceLink})`, false)] : []),
            ],
        }];
        const { roots } = await this.notifier.postToActionThreaded(
            'moderation',
            `${getEnvPrefix()}💬 Recap — #${String(recap.channel)}`,
            att,
            `${getEnvPrefix()}Recap — #${String(recap.channel)} · ${String(recap.model || '?')} · ${String(recap.created_at || '').slice(0, 10)}\n_(reply in this thread with \`@wardbot !rescan\` to re-run the channel)_`,
            [],
            { kind: 'recap', channel: String(recap.channel || '') },
        );
        const label = `💬 Recap — #${String(recap.channel)}`;
        return (roots || []).map((r) => ({ server_url: r.server_url, channel_id: r.channel_id, post_id: r.post_id, label }));
    }

    /** Human review: update a flag's verdict (+ optional reason) and reflect it
     *  in the flag's MM thread when we know its card thread. `reflectInThread`
     *  defaults to true (the Warden UI path, where this is the only reflection);
     *  the Mattermost thread-command path passes false — it already posts the
     *  confirmation itself (sendResponse), so reflecting here too would double it. */
    async updateFlagVerdict(flagId: number, verdict: string, reason?: string | null, reviewer?: string | null, opts?: { reflectInThread?: boolean }): Promise<{ ok: boolean, error?: string }> {
        const id = Number(flagId);
        const flag = this.llmRepo.getFlag(id);
        if (!flag) return { ok: false, error: `flag #${id} not found` };
        if (!['verified', 'dismissed', 'review', 'pending'].includes(String(verdict))) {
            return { ok: false, error: `unknown verdict '${String(verdict)}'` };
        }
        this.llmRepo.setFlagReview(id, verdict as any, reason ? String(reason).slice(0, 300) : null, reviewer ? String(reviewer).slice(0, 60) : null);
        if (opts?.reflectInThread === false) return { ok: true };
        const mmRaw = String(flag.mm_post || '').trim();
        if (mmRaw) {
            try {
                const t = JSON.parse(mmRaw);
                const notable = Number(flag.rule_violation) !== 1;
                const line = `${notable ? '✨' : '✅'} ${notable ? `Notable #${id}` : `Flag #${id}`} marked **${verdict}**${reason ? ` — _${String(reason).slice(0, 200)}_` : ''}${reviewer ? ` (by ${String(reviewer).slice(0, 40)})` : ''}`;
                await this.notifier.postThreadReply({ server_url: String(t.server_url), channel_id: String(t.channel_id), post_id: String(t.post_id) }, line).catch(() => null);
            } catch { /* best-effort */ }
        }
        return { ok: true };
    }

    /** Throttled alert to the 'errors' channel when the bot's file uploads are
     *  blocked (e.g. 403 — bot not a channel member / upload_file missing). */
    private async warnUploadBlocked(roots: Array<{ server_url: string, channel_id: string, post_id: string }>, detail: string): Promise<void> {
        try {
            const root = Array.isArray(roots) && roots[0] ? roots[0] : null;
            const key = root ? `${root.server_url}:${root.channel_id}` : 'upload';
            const last = this.uploadWarnedAt.get(key) || 0;
            if (Date.now() - last < 60 * 60 * 1000) return; // once per hour per target
            this.uploadWarnedAt.set(key, Date.now());
            const label = root ? String(root.server_url).replace(/^https?:\/\//, '') : 'mattermost';
            await this.notifier.postToAction('errors', `${getEnvPrefix()}🖼 Mattermost file upload blocked (${label})`, mmAttachments({
                color: mmColor('red'),
                title: 'Bot cannot upload files',
                text: `Clip screen grabs couldn't be attached to the caption card.\n\n${String(detail).slice(0, 400)}\n\nFix: add the bot account as a **channel member** (Invite People → the bot) and/or allow **Upload files** in the channel's permissions — then a re-caption attaches them automatically.`,
            })).catch(() => null);
        } catch { /* best-effort */ }
    }

    /** Deterministic daily stats ("counting in SQL/code, never in the model"). */
    async runDailyStats(): Promise<{ channels: number }> {
        const channels = await this.eligibleChannels();
        const sinceIso = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
        // Stats count real human chatter: deleted + mod/crew messages and known
        // moderator bots are excluded exactly like the analysis window.
        const settings = await this.analysisSettings().catch(() => null);
        let done = 0;
        for (const s of channels) {
            const channel = String(s.username || '').toLowerCase().replace(/^#/, '').trim();
            if (!channel) continue;
            try {
                const rows = this.llmRepo.listMessagesSince(channel, sinceIso, 5000, {
                    excludedUsernames: settings?.exemptBots || [],
                });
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
        const perChannel = Math.min(100, Math.max(1, Number(opts.perChannel) || 10));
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
        // endedAt must be explicit: without it Twitch's window is
        // [started_at, started_at + 1 week], so windows wider than 7 days would
        // fetch a stale week near the window's start (mostly purged clips).
        const endedAt = new Date().toISOString();
        onProgress({ totalChannels: channels.length });
        for (let i = 0; i < channels.length; i += 1) {
            const s = channels[i];
            const channel = String(s.username || '').toLowerCase().replace(/^#/, '');
            const broadcasterId = idByLogin.get(channel);
            onProgress({ channelIndex: i + 1, currentChannel: channel, entries, captions, fallbackLatest });
            if (!broadcasterId) continue;
            try {
                // Helix orders clips by VIEW COUNT (never chronological), so pull
                // a generous in-window batch (explicit startedAt→endedAt), re-sort
                // it newest-first, then cap at perChannel — otherwise fresh
                // low-view clips miss the cut.
                const fetched = await this.twitch?.getClips?.(broadcasterId, { first: 100, startedAt, endedAt }).catch(() => []) || [];
                let clips = [...(fetched || [])]
                    .sort((a: any, b: any) => new Date(String(b?.created_at || '')).getTime() - new Date(String(a?.created_at || '')).getTime())
                    .slice(0, perChannel);
                let viaFallback = false;
                if (!clips.length) {
                    // Nothing in the window → the MOST RECENT clip regardless of
                    // age. Pull a batch and pick the newest by created_at — the
                    // API's default ordering is not guaranteed chronological.
                    const recent = await this.twitch?.getClips?.(broadcasterId, { first: CLIP_FALLBACK_FETCH }).catch(() => []) || [];
                    if (recent.length) {
                        clips = [...recent]
                            .sort((a: any, b: any) => new Date(String(b?.created_at || '')).getTime() - new Date(String(a?.created_at || '')).getTime())
                            .slice(0, 1);
                        viaFallback = true;
                        fallbackLatest += 1;
                    }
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
     *  (per-channel tally — the caption pass is the slow part). The job lands
     *  in the crawl queue (surfaced on /warden/clips) whether it was started
     *  by the button, the cron, or a bulk re-caption. */
    async startClipCrawlJob(opts: { hours?: number, perChannel?: number, captions?: boolean, source?: 'manual' | 'cron' | 'bulk' } = {}): Promise<{ ok: boolean, jobId: string, error?: string }> {
        const runId = `cc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const job: CrawlJob = {
            runId, status: 'running', stage: 'channels',
            source: opts.source === 'cron' ? 'cron' : opts.source === 'bulk' ? 'bulk' : 'manual',
            ...(opts.hours ? { hours: Number(opts.hours) } : {}),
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

    /** Recent + running clip crawls, newest first (surfaced on /warden/clips). */
    recentCrawls(limit = 8): Array<Record<string, any>> {
        return [...crawlJobs.values()]
            .sort((a, b) => b.startedAt - a.startedAt)
            .slice(0, Math.max(1, Math.min(20, Number(limit) || 8)))
            .map((j) => ({ ...j, errors: [...(j.errors || [])] }));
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

    private async runCaption(primary: any, row: Record<string, any>, opts: { retry: boolean, differentFrom: string[], recaption?: boolean }): Promise<{ ok: boolean, caption?: string } | null> {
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

        // Whisper transcript grounding: when the toggle is on, use a stored
        // transcript or fetch one on-demand from Scribe (audio-only, bounded).
        // NEVER blocks or fails the caption — a missing/failed transcript just
        // leaves the caption on images + chat as before.
        const transcriptLines: string[] = [];
        const useTranscript = String((await this.stateRepo?.getBotSetting?.('clip_caption_use_transcript').catch(() => null))?.value || '1') === '1';
        if (useTranscript) {
            try {
                const stored = this.llmRepo.getClipTranscript(clipId);
                if (stored && Array.isArray(stored.segments) && stored.segments.length) {
                    transcriptLines.push(...condenseTranscript(stored.segments));
                } else if (this.scribe.isConfigured()) {
                    const hz = await this.scribe.healthz();
                    if (hz && hz.whisper_ready !== false) {
                        const t = await this.scribe.transcribeClip({
                            url: String(row.url || `https://clips.twitch.tv/${clipId}`),
                            // nonce so a failed Scribe job (sticky idempotency) can be retried
                            idempotencyKey: `caption_${clipId}_${Date.now()}`,
                            timeoutMs: 120000,
                        });
                        if (t && Array.isArray(t.segments) && t.segments.length) {
                            this.llmRepo.saveClipTranscript(clipId, { language: t.language ?? null, duration: t.duration ?? null, segments: t.segments });
                            transcriptLines.push(...condenseTranscript(t.segments));
                        }
                    }
                }
            } catch (err: any) {
                Logger.debug('ChatIntelligence', `Transcript fetch skipped (${clipId}) | Context: ${err?.message || err}`);
            }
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
            // plus sampled frames at 25/50/75% via the browserless grab. The
            // summary records exactly what was sent (UI + MM thread reply); the
            // sampled frames are ALSO persisted to disk (data/clip-frames) so
            // the clips card can show them and the MM card can upload them.
            let captionImages = 'endpoint does not accept images';
            let images: Array<{ mime: string, base64: string }> = [];
            let clipFrames: Array<{ mime: string, base64: string }> = [];
            if (Number(primary.supports_images) === 1) {
                const built = await this.buildClipImages(row);
                images = built.images;
                captionImages = built.summary;
                clipFrames = built.frames || [];
                if (clipFrames.length) this.saveClipFrames(clipId, clipFrames);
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
                ...(transcriptLines.length ? [
                    `What was said in this clip (auto-generated whisper transcript; it may mishear — treat as a guide, not scripture):`,
                    ...transcriptLines,
                ] : []),
                keepDistinct,
            ].filter(Boolean).join('\n');
            const systemPrompt = [
                'You write ONE short, fun caption + a longer description + 1-3 plain tag words for a Twitch clip from a cozy anime/gaming community channel.',
                'The clip title is the clip-maker\'s framing — do not trust it to describe what happens; use the chat context.',
                "NAMES ARE PEOPLE: a name in the title (e.g. 'Will') is a person's name, never a modal verb or idiom. Never reinterpret it.",
                'Only describe what the chat context + clip support. No fake events. If context is thin, keep both generic about the moment.',
                "If a whisper transcript is included, match the caption to what is AUDIBLY said — never invent lines the chat implies, and prefer the transcript over the clip title when they conflict.",
                SPEECH_ATTRIBUTION_RULE,
                ...(opts.recaption ? [
                    'RE-CAPTION MODE: this is a RE-RUN of the SAME moment, and the previous caption is deliberately NOT shown here. Approach the transcript and chat FRESH: take a different angle than a first-pass might (e.g. what was actually said, what chat reacted to, or the funniest detail), and write a caption + description that are clearly NEW — different hook, different sentence structure, different word choice.',
                ] : []),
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
            // Fresh AI output — a hand-reviewed pill must flip back to "AI
            // generated" (manual edits set it via updateClipEditable).
            this.llmRepo.setClipHandReviewed?.(String(clipId), 0);
            if (caption) {
                const fresh = this.llmRepo.getClip(clipId) || row;
                await this.postClipCaption(row, channel, caption, spikeHour, retries, chatChrono, fresh, clipFrames);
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
        const out = await this.runCaption(primary, row, { retry: true, differentFrom: [], recaption: true });
        if (!out) return { ok: false, error: 'caption job returned nothing (no prior attempt)' };
        return { ok: out.ok, ...(out.caption ? { caption: out.caption } : {}) };
    }

    /** LLM caption/description for an INTERNAL (VOD-cut) clip, grounded in the
     *  whisper transcript + captured chat stored on the row. Posts a clips-card
     *  when it succeeds. */
    async internalClipCaption(clipId: string, hint?: string): Promise<{ ok: boolean, caption?: string, description?: string, error?: string }> {
        const row = this.llmRepo.getInternalClip(String(clipId || ''));
        if (!row) return { ok: false, error: 'internal clip not found' };
        if (!this.llm.isConfigured()) return { ok: false, error: 'LLM not configured' };
        const primary = this.llm.endpoint('primary');
        if (!primary) return { ok: false, error: 'no primary LLM endpoint' };

        const channel = String(row.channel || '').replace(/^#/, '').trim();
        const title = String(row.title || '').trim() || null;
        const start = Number(row.start_seconds) || 0;
        const end = Number(row.end_seconds) || start + 30;
        const wallClock = row.wall_clock_start ? String(row.wall_clock_start).replace('T', ' ').slice(0, 16) + ' UTC' : null;

        const chatLines: string[] = [];
        try {
            const sn = JSON.parse(String(row.chat_snippet || '[]'));
            if (Array.isArray(sn)) for (const m of sn) chatLines.push(`[${m?.u || '?'}] ${String(m?.m || '').slice(0, 200)}`);
        } catch { /* snippet malformed */ }
        let transcriptLines: string[] = [];
        try {
            const tr = JSON.parse(String(row.transcript || '{}'));
            if (tr && Array.isArray(tr.segments)) transcriptLines = condenseTranscript(tr.segments);
        } catch { /* transcript malformed */ }

        const userContent = [
            `Channel: #${channel}`,
            ...(title ? [`Known title/framing: ${title}`] : []),
            ...(row.vod_title ? [`From stream: ${String(row.vod_title).slice(0, 120)}`] : []),
            `Window: ${formatClock(start)} – ${formatClock(end)} (${Math.max(0, Math.round(end - start))}s)${wallClock ? ` · ~${wallClock}` : ''}`,
            ...(row.vod_url ? [`Source: ${row.vod_url}`] : []),
            ...(hint && String(hint).trim() ? [`OPERATOR HINT — the human running this knows what's going on; make the caption match this: ${String(hint).trim().slice(0, 300)}`] : []),
            'Chat around the moment:',
            ...(chatLines.length ? chatLines : ['(no captured chat for this moment)']),
            ...(transcriptLines.length ? ['What was said (whisper transcript, auto-generated — may mishear):', ...transcriptLines] : ['(no transcript for this moment)']),
        ].join('\n');
        const systemPrompt = [
            'You write ONE short fun caption + a longer description + 1-3 plain tag words for an internal Washodo Friends clip — a moment cut from a stream, not posted to Twitch.',
            'Ground the caption in what the whisper transcript and chat actually say. Describe what really happened/said — never invent lines, moments, or people.',
            "NAMES ARE PEOPLE: a name in the text (e.g. 'Will') is a person's name, never a modal verb or idiom.",
            "PRONOUNS UNKNOWN: the streamer's gender is never known — do not use he/she for them; refer neutrally (\"the streamer\") or by names that appear in the transcript/chat only.",
            SPEECH_ATTRIBUTION_RULE,
            'If the transcript is thin or has silence, keep it about what you can support; do not fabricate.',
            'caption: the short punchy hook (under 140 characters).',
            'description: a fuller 2-3 sentence description (under 600 characters) that works on its own.',
            'Return caption + description + 1-3 hashtag-free tags.',
        ].join('\n');
        const schema = {
            name: 'internal_clip_caption',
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

        try {
            const result = await this.llm.complete(primary, { systemPrompt, userContent, jsonSchema: schema, maxTokens: LLM_MAX_OUTPUT_TOKENS });
            let caption = String(result.data?.caption || '').trim();
            let description = String(result.data?.description || '').trim();
            if (!caption || !description) {
                const fromContent = ChatIntelligenceService.extractTextFields(String(result.content || ''));
                if (!caption && fromContent.caption) caption = fromContent.caption;
                if (!description && fromContent.description) description = fromContent.description;
            }
            this.llmRepo.upsertInternalClip({
                id: String(row.id), channel,
                caption: caption || null, captionDesc: description || null,
                captionAt: new Date().toISOString(),
            });
            // Fresh AI output — the "hand reviewed" pill must flip back.
            this.llmRepo.setInternalClipHandReviewed?.(String(row.id), 0);
            if (caption) {
                // The transcript rides on the card when it exists (bounded — the
                // moment edit page / clip.studio carry the full text). No transcript
                // (transcribe:false cuts, Scribe still busy) → card is unchanged.
                const trBlock = transcriptLines.length
                    ? `\n\n**Transcription**\n${transcriptLines.slice(0, 10).join('\n')}`
                    : '';
                await this.notifier.postToAction('clips', `${getEnvPrefix()}✨ Internal clip caption — #${channel}`, mmAttachments({
                    color: mmColor('purple'),
                    title: caption.slice(0, 120),
                    text: `${description}${trBlock}\n\n▶ [Play the clip](${String(row.video_url || row.folder_url || '/warden/vod-clips')})`,
                })).catch(() => null);
            }
            return { ok: true, caption, description };
        } catch (err: any) {
            Logger.warn('ChatIntelligence', `Internal clip caption failed (${row.id}) | Context: ${err?.message || err}`);
            return { ok: false, error: String(err?.message || err).slice(0, 300) };
        }
    }

    /** Remember a caption thread whose clip had no transcript at post time, and
     *  start (or join) a background Scribe fetch to deliver the Transcription
     *  reply later. The thread refs are persisted in SQLite so a restart can
     *  resume the job; the in-process set only stops duplicate fetches in one run. */
    private async queuePendingTranscript(
        clipId: string,
        refs: Array<{ server_url: string, channel_id: string, post_id: string }>,
        url: string,
    ): Promise<void> {
        if (!clipId || !refs.length) return;
        // Same opt-out as the caption grounding: the transcript toggle gates ALL
        // Scribe transcription spend, including this follow-up.
        const toggle = String((await this.stateRepo?.getBotSetting?.('clip_caption_use_transcript').catch(() => null))?.value || '1') === '1';
        if (!toggle) {
            Logger.debug('ChatIntelligence', `Transcript follow-up skipped (${clipId}) | Context: clip_caption_use_transcript off`);
            return;
        }
        if (!this.scribe?.isConfigured?.()) {
            Logger.debug('ChatIntelligence', `Transcript follow-up skipped (${clipId}) | Context: Scribe not configured`);
            return;
        }
        // Merge this thread into any already-pending entry (a re-caption of the
        // same clip adds its own thread to the same pending row).
        const existing = this.llmRepo.listPendingTranscriptThreads?.().find((p: any) => String(p.clip_id) === clipId) || null;
        const seen = new Set<string>((existing?.refs || []).map((r: any) => `${r.server_url}|${r.channel_id}|${r.post_id}`));
        const merged: Array<{ server_url: string, channel_id: string, post_id: string }> = [...((existing as any)?.refs || [])];
        for (const r of refs) {
            const key = `${r.server_url}|${r.channel_id}|${r.post_id}`;
            if (!seen.has(key)) { seen.add(key); merged.push(r); }
        }
        this.llmRepo.savePendingTranscriptThread?.(clipId, merged, String((existing as any)?.status || 'pending'), Number((existing as any)?.attempts) || 0);
        if (pendingTranscriptInFlight.has(clipId)) {
            Logger.debug('ChatIntelligence', `Transcript follow-up already running (${clipId}) | Context: { threads: ${merged.length} }`);
            return;
        }
        pendingTranscriptInFlight.add(clipId);
        this.startPendingTranscriptFetch(clipId, merged, String(url || `https://clips.twitch.tv/${clipId}`)).catch(() => null);
    }

    /** One background Scribe transcription for a caption that had none yet;
     *  posts the Transcription reply to the persisted threads when it lands. */
    private async startPendingTranscriptFetch(
        clipId: string,
        refs: Array<{ server_url: string, channel_id: string, post_id: string }>,
        url: string,
    ): Promise<void> {
        try {
            const hz = await this.scribe.healthz().catch(() => null);
            if (!hz || hz.whisper_ready === false) {
                Logger.debug('ChatIntelligence', `Transcript follow-up skipped (${clipId}) | Context: whisper not ready`);
                return;
            }
            const t = await this.scribe.transcribeClip({
                url,
                // nonce so a stuck Scribe job (sticky idempotency) can be retried
                idempotencyKey: `mm_${clipId}_${Date.now()}`,
                timeoutMs: 600000,
            });
            if (!t || !Array.isArray(t.segments) || !t.segments.length) {
                Logger.debug('ChatIntelligence', `Transcript follow-up had no speech (${clipId})`);
                return;
            }
            this.llmRepo.saveClipTranscript(clipId, { language: t.language ?? null, duration: t.duration ?? null, segments: t.segments });
            const lines = condenseTranscript(t.segments);
            if (!lines.length) {
                Logger.debug('ChatIntelligence', `Transcript follow-up had no speech lines (${clipId}) — nothing to post`);
                return;
            }
            const reply: object[] = mmAttachments([{
                color: mmColor('blue'),
                title: 'Transcription',
                text: lines.join('\n').slice(0, 1500),
            }]);
            let posted = 0;
            for (const r of refs || []) {
                const ok = await this.notifier.postThreadReply(
                    { server_url: String(r.server_url), channel_id: String(r.channel_id), post_id: String(r.post_id) },
                    'Transcription',
                    reply,
                ).catch(() => false);
                if (ok) posted += 1;
            }
            Logger.info('ChatIntelligence', `Transcript reply posted after async fetch (${clipId}) | Context: { threads: ${posted}/${(refs || []).length} }`);
            this.llmRepo.clearPendingTranscriptThread?.(clipId);
        } catch (err: any) {
            Logger.debug('ChatIntelligence', `Transcript follow-up failed (${clipId}) | Context: ${err?.message || err}`);
        } finally {
            pendingTranscriptInFlight.delete(clipId);
        }
    }

    /** Boot pass: resume any pending transcription replies that survived a
     *  restart. Delivers immediately when the transcript already landed (the
     *  fetch completed while the app was down), re-kicks a bounded Scribe fetch
     *  when it didn't. Fire-and-forget — never blocks boot. */
    async reconcilePendingTranscripts(): Promise<{ done: number, queued: number, skipping: number, errors: number }> {
        const rows = this.llmRepo.listPendingTranscriptThreads?.() || [];
        const summary = { done: 0, queued: 0, skipping: 0, errors: 0 };
        for (const row of rows) {
            const clipId = String(row.clip_id || '');
            const refs = Array.isArray(row.refs) ? row.refs : [];
            try {
                if (!clipId || !refs.length) { this.llmRepo.clearPendingTranscriptThread?.(clipId); summary.skipping += 1; continue; }
                if (pendingTranscriptInFlight.has(clipId)) { summary.skipping += 1; continue; }
                const stored = this.llmRepo.getClipTranscript(clipId);
                if (stored && Array.isArray(stored.segments) && stored.segments.length) {
                    const lines = condenseTranscript(stored.segments);
                    if (lines.length) {
                        const reply: object[] = mmAttachments([{
                            color: mmColor('blue'),
                            title: 'Transcription',
                            text: lines.join('\n').slice(0, 1500),
                        }]);
                        for (const r of refs) {
                            await this.notifier.postThreadReply(
                                { server_url: String(r.server_url), channel_id: String(r.channel_id), post_id: String(r.post_id) },
                                'Transcription',
                                reply,
                            ).catch(() => null);
                        }
                        Logger.info('ChatIntelligence', `Pending transcript delivered at boot (${clipId}) | Context: { threads: ${refs.length} }`);
                        summary.done += 1;
                    } else {
                        // Stored but silent (music/no speech) — nothing to post.
                        Logger.debug('ChatIntelligence', `Pending transcript had no speech lines (${clipId}) — dropped`);
                    }
                    this.llmRepo.clearPendingTranscriptThread?.(clipId);
                    continue;
                }
                // Still waiting on Scribe: re-kick a bounded fetch (a clip can
                // be fetched at most 3 boot passes before we drop it).
                if (Number(row.attempts) >= 3) {
                    Logger.info('ChatIntelligence', `Pending transcript gave up after ${row.attempts} attempts (${clipId})`);
                    this.llmRepo.clearPendingTranscriptThread?.(clipId);
                    summary.skipping += 1;
                    continue;
                }
                const toggle = String((await this.stateRepo?.getBotSetting?.('clip_caption_use_transcript').catch(() => null))?.value || '1') === '1';
                if (!toggle || !this.scribe?.isConfigured?.()) { summary.skipping += 1; continue; }
                const clipRow = this.llmRepo.getClip(clipId);
                const url = String(clipRow?.url || `https://clips.twitch.tv/${clipId}`);
                this.llmRepo.savePendingTranscriptThread?.(clipId, refs, 'pending', Number(row.attempts) + 1);
                pendingTranscriptInFlight.add(clipId);
                this.startPendingTranscriptFetch(clipId, refs, url).catch(() => null);
                summary.queued += 1;
            } catch (err: any) {
                summary.errors += 1;
                Logger.warn('ChatIntelligence', `Pending transcript reconcile failed (${clipId}) | Context: ${err?.message || err}`);
            }
        }
        if (rows.length) Logger.info('ChatIntelligence', `Pending transcript reconcile | Context: ${JSON.stringify(summary)}`);
        return summary;
    }

    /** Kick off an async, streaming re-caption so the UI can show live progress.
     *  `hint` (optional) is operator guidance injected into the prompt — e.g.
     *  "Will drinks the cursed milk and everyone loses it". */
    async startRecaptionJob(clipId: string, source?: MmThreadRef, hint?: string): Promise<{ ok: boolean, jobId: string, error?: string }> {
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
                let clipFrames: Array<{ mime: string, base64: string }> = [];
                if (Number(primary.supports_images) === 1) {
                    const built = await this.buildClipImages(row);
                    images = built.images;
                    captionImages = built.summary;
                    clipFrames = built.frames || [];
                    if (clipFrames.length) this.saveClipFrames(String(row.clip_id || ''), clipFrames);
                }
                const chatLines = chatChrono.map((m) => `[${m.username || '?'}] ${String(m.message || '').slice(0, 200)}`);
                const keepDistinct = ''; // re-cap: never feed the previous caption back in
                const differentFrom: string[] = []; // (dedupe pass never triggers for re-caps)
                const cleanHint = String(hint || '').trim().slice(0, 300);
                const userContent = [
                    `Channel: #${channel}`,
                    `Clip title (the clip-maker's framing — NOT a reliable description of what's on screen): ${String(row.title || '(untitled)').slice(0, 200)}`,
                    ...(cleanHint ? [`OPERATOR HINT — the human running this knows what's going on; make the caption match this: ${cleanHint}`] : []),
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
                    'RE-CAPTION MODE: this is a RE-RUN of the SAME moment, and the previous caption is deliberately NOT shown here. Approach the chat context FRESH: take a different angle than a first-pass might (e.g. what chat reacted to, or the funniest detail), and write a caption + description that are clearly NEW — different hook, different sentence structure, different word choice.',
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
                // Fresh AI output — the hand-reviewed pill flips back to "AI
                // generated" (manual edits set it via updateClipEditable).
                this.llmRepo.setClipHandReviewed?.(String(row.clip_id || ''), 0);
                this.llmRepo.logLlmRequest({
                    endpoint: String(primary.name || 'primary'), channel,
                    promptTokens: result.promptTokens, completionTokens: result.completionTokens,
                    durationMs: result.durationMs, status: 'ok', error: truncated ? 'finish_reason=length' : null,
                });
                if (caption) {
                    const posted = await this.postClipCaption(row, channel, caption, spikeHour, retries, chatChrono, this.llmRepo.getClip(String(row.clip_id || '')) || row, clipFrames, source).catch(() => [] as MmThreadRef[]);
                    // Breadcrumb back into the thread that asked for the re-caption.
                    if (source && posted && posted.length) {
                        await this.linkNewCards(source, `Re-caption #${channel}`, posted).catch(() => null);
                    }
                }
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
        const v = videoJobs.get(r);
        if (v) return { ...v };
        const w = crawlJobs.get(r);
        if (w) return { ...w };
        const m = missingCaptionJobs.get(r);
        if (m) return { ...m };
        return null;
    }

    /** "Grab frames" step: run ONLY the frame pipeline (poster + sampled frames
     *  at 25/50/75%) with a full per-attempt log — no LLM call. Lets the
     *  operator test frame extraction first, before spending a caption run;
     *  successful frames are persisted to disk so the card + MM can reuse them.
     */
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
                if (built.frames && built.frames.length) this.saveClipFrames(String(row.clip_id || ''), built.frames);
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

    // --- Isolated clip-video download ("📥 Download video" on /warden/clips) ------

    /** Download the REAL clip MP4 via browserless. Approach A: play the clip page,
     *  read the signed media URL + session cookies, then stream the file
     *  server-side (UA + Referer + cookies). Approach B fallback: when the CDN 403s
     *  the server pull, trigger the browser's own download and saveAs (over CDP).
     *  Isolated on purpose: no caption, no frame capture, nothing else persisted —
     *  only data/clip-videos/<clipId>.mp4. */
    async startVideoDownloadJob(clipId: string): Promise<{ ok: boolean, jobId: string, error?: string }> {
        const row = this.llmRepo.getClip(String(clipId || ''));
        if (!row) return { ok: false, jobId: '', error: 'clip not found' };
        // Downloads produce a local MP4 that is deleted after the Copyparty save, so
        // they stay off unless Copyparty is configured AND verified (the page gate).
        const gate = await this.cp().gate();
        if (!gate.allowed) return { ok: false, jobId: '', error: gate.reason };
        const runId = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const job: VideoJob = {
            runId, status: 'running', stage: 'discover',
            startedAt: Date.now(), updatedAt: Date.now(), log: [],
        };
        videoJobs.set(runId, job);
        (async () => {
            try {
                const dest = this.clipVideoPath(String(row.clip_id || ''));
                job.stage = 'discover';
                job.updatedAt = Date.now();
                const found = await this.discoverClipVideoUrl(row);
                if (!found.ok || !found.url) {
                    job.status = 'error';
                    job.error = found.note || 'could not discover the clip video URL';
                    job.log = [...job.log, { step: 'discover', ok: false, detail: job.error }];
                    return;
                }
                job.log = [...job.log, { step: 'discover', ok: true, detail: found.note || `media URL + ${(found.cookies || []).length} cookie(s) captured` }];
                const mediaUrl = await this.resolveMediaUrl(found.url, found.cookies || []);
                if (mediaUrl !== found.url) {
                    job.log = [...job.log, { step: 'm3u8', ok: true, detail: 'resolved HLS playlist to the top media rendition' }];
                }
                job.stage = 'download';
                job.updatedAt = Date.now();
                let got = await this.pullClipVideo(mediaUrl, found.cookies || [], dest, (bytes) => { job.bytes = bytes; job.updatedAt = Date.now(); });
                if (!got.ok) {
                    // Approach B: the CDN refused the server-side pull — capture the
                    // file through the browser's own download (same session context).
                    job.log = [...job.log, { step: 'server pull', ok: false, detail: got.note || 'server pull failed' }];
                    got = await this.browserDownloadClipVideo(String(row.url || ''), mediaUrl, dest);
                    if (!got.ok) {
                        job.status = 'error';
                        job.error = got.note || 'download failed (server pull + browser fallback)';
                        job.log = [...job.log, { step: 'browser fallback', ok: false, detail: job.error }];
                        return;
                    }
                    job.log = [...job.log, { step: 'browser fallback', ok: true, detail: `${got.bytes} bytes saved` }];
                } else {
                    job.log = [...job.log, { step: 'download', ok: true, detail: `${got.bytes} bytes saved` }];
                }
                job.bytes = got.bytes;
                job.path = dest;
                // Auto-save to Copyparty (upload → verify → persist cp_url → delete
                // the local MP4). A failed save KEEPS the local file + surfaces the
                // error in the log — never lose data.
                const gate = await this.cp().gate();
                if (gate.allowed) {
                    const saved = await this.uploadClipToCopyparty(String(row.clip_id || ''), String(row.channel || ''), dest);
                    if (saved.ok) {
                        job.log = [...job.log, { step: 'copyparty', ok: true, detail: `saved ${saved.bytes ?? 0} bytes — local file deleted` }];
                        if (saved.url) job.copypartyUrl = saved.url;
                    } else {
                        job.log = [...job.log, { step: 'copyparty', ok: false, detail: saved.note || 'save failed — local file kept' }];
                    }
                }
                job.stage = 'done';
                job.status = 'done';
            } catch (err: any) {
                job.status = 'error';
                job.error = String(err?.message || err).slice(0, 300);
                job.log = [...job.log, { step: 'download', ok: false, detail: job.error }];
            } finally {
                job.updatedAt = Date.now();
            }
        })();
        return { ok: true, jobId: runId };
    }

    // --- Copyparty: config, verification gate + save ----------------------------

    /** Status for the warden config card + the download gate indicator. */
    async copypartyStatus(): Promise<Record<string, any>> {
        return this.cp().status().catch(() => ({ configured: false, verified: false, verifiedAt: null, serverUrl: '', publicBase: '', share: '', shareBase: '', user: '', userSource: '', envFolder: '', error: 'copyparty status unavailable' }));
    }

    /** Save the warden admin's Copyparty config (non-secret bits only). */
    async saveCopypartyConfig(input: { serverUrl?: string, share?: string, publicBase?: string, authMode?: 'password' | 'username' }): Promise<{ ok: boolean, error?: string, reverify?: boolean }> {
        return this.cp().saveConfig(input || {});
    }

    /** Run the real connection test (PUT probe → verify → delete → stamp verifiedAt). */
    async testCopyparty(): Promise<{ ok: boolean, detail: string }> {
        return this.cp().testConnection();
    }

    /** Manual "📤 Save to Copyparty" for clips downloaded before the gate existed. */
    async saveClipToCopyparty(clipId: string): Promise<{ ok: boolean, url?: string, bytes?: number, error?: string }> {
        const id = String(clipId || '');
        const row = this.llmRepo.getClip(id);
        if (!row) return { ok: false, error: 'clip not found' };
        const gate = await this.cp().gate();
        if (!gate.allowed) return { ok: false, error: gate.reason };
        const local = this.clipVideoPath(id);
        try {
            const st = fs.statSync(local);
            if (!st.isFile() || st.size <= 0) {
                return { ok: false, error: 'no local MP4 for this clip — re-run Download video first' };
            }
        } catch {
            return { ok: false, error: 'no local MP4 for this clip — re-run Download video first' };
        }
        const out = await this.uploadClipToCopyparty(id, String(row.channel || ''), local);
        if (!out.ok) return { ok: false, error: out.note || 'save failed' };
        const res: { ok: boolean, url?: string, bytes?: number } = { ok: true };
        if (out.url) res.url = out.url;
        if (out.bytes !== undefined) res.bytes = out.bytes;
        return res;
    }

    /** Shared save path: PUT → verify → persist cp_url → delete the local MP4. */
    private async uploadClipToCopyparty(clipId: string, channel: string, localPath: string): Promise<{ ok: boolean, url?: string, bytes?: number, note?: string }> {
        const out = await this.cp().uploadClipFile(localPath, clipId);
        if (!out.ok) return { ok: false, note: out.note || 'upload failed' };
        this.llmRepo.upsertClip({ clip_id: clipId, channel, cpUrl: out.url || null, cpUploadedAt: new Date().toISOString() });
        this.removeFile(localPath);
        const res: { ok: boolean, url?: string, bytes?: number } = { ok: true };
        if (out.url) res.url = out.url;
        if (out.bytes !== undefined) res.bytes = out.bytes;
        return res;
    }

    /** Saved MP4 probe for one clip (data/clip-videos/<clipId>.mp4) — feeds the
     *  clips page "saved" state and the serve route. Mirrors getSavedClipFrames:
     *  pure fs probe, never throws. */
    getSavedClipVideo(clipId: string): { exists: boolean, bytes: number, name: string } {
        const id = String(clipId || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
        const name = id ? `${id}.mp4` : '';
        if (!name) return { exists: false, bytes: 0, name: '' };
        const file = path.join(process.cwd(), 'data', 'clip-videos', name);
        try {
            const st = fs.statSync(file);
            return st.isFile() && st.size > 0 ? { exists: true, bytes: st.size, name } : { exists: false, bytes: 0, name };
        } catch {
            return { exists: false, bytes: 0, name };
        }
    }

    /** Target path for a clip's MP4 (data/clip-videos/, gitignored like frames). */
    private clipVideoPath(clipId: string): string {
        const id = String(clipId || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'unknown';
        const dir = path.join(process.cwd(), 'data', 'clip-videos');
        fs.mkdirSync(dir, { recursive: true });
        return path.join(dir, `${id}.mp4`);
    }

    /** Best-effort delete of a partial/failed clip video download (sync, never throws). */
    private removeFile(file: string): void {
        try { fs.unlinkSync(file); } catch { /* best-effort */ }
    }

    /** Browserless "discover": play the clip page, then read the signed media URL
     *  (video.currentSrc) + session cookies so the app can pull the file itself.
     *  The browser is closed right after the URL is known — the bytes never flow
     *  through CDP. Returns ok + the URL, or a diagnostic note on failure. */
    private async discoverClipVideoUrl(row: Record<string, any>): Promise<{ ok: boolean, url?: string, cookies?: Array<{ name: string, value: string }>, note?: string }> {
        const ws = this.browserlessWs();
        if (!ws) return { ok: false, note: 'not configured (BROWSERLESS_URL/TOKEN)' };
        const clipUrl = (row.url && String(row.url).trim()) ? String(row.url).trim() : `https://clips.twitch.tv/${encodeURIComponent(String(row.clip_id || ''))}`;
        const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
        let browser: any = null;
        try {
            const { chromium } = await import('playwright');
            browser = await chromium.connectOverCDP(ws);
            const context = await browser.newContext({ userAgent: UA, viewport: { width: 1280, height: 720 } });
            const page = await context.newPage();
            const cdp = await context.newCDPSession(page).catch(() => null);
            if (cdp) {
                await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false }).catch(() => { /* optional */ });
            }
            await page.goto(clipUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
            await page.waitForSelector('video', { timeout: 20000 }).catch(() => { /* playClipPage polls */ });
            const ready = await this.playClipPage(page);
            if (!ready) return { ok: false, note: 'video never became ready (player did not decode in headless)' };
            const url = await page.evaluate(() => {
                const v = document.querySelector('video') as HTMLVideoElement | null;
                return v ? String(v.currentSrc || v.src || '').trim() : '';
            }).catch(() => '');
            if (!url) return { ok: false, note: 'player decoded but no media src on the <video> element' };
            const rawCookies = await context.cookies().catch(() => []) || [];
            const cookies = rawCookies
                .filter((c: any) => c && String(c.name || ''))
                .map((c: any) => ({ name: String(c.name || ''), value: String(c.value || '') }));
            return { ok: true, url, cookies, note: `media URL + ${cookies.length} cookie(s) captured` };
        } catch (err: any) {
            return { ok: false, note: `request failed: ${String(err?.message || err).slice(0, 120)}` };
        } finally {
            if (browser) browser.close().catch(() => { /* best-effort */ });
        }
    }

    /** If Twitch serves the clip as HLS (m3u8), resolve the playlist to the top
     *  media rendition (usually the single MP4); otherwise the URL is used as-is.
     *  Best-effort: any resolution failure keeps the original URL, which then
     *  either works or surfaces in the pull / browser-fallback steps. */
    private async resolveMediaUrl(url: string, cookies: Array<{ name: string, value: string }>): Promise<string> {
        const u = String(url || '');
        if (!/\.m3u8(\?|$)/i.test(u)) return u;
        const cookieHeader = (cookies || []).map((c) => `${String(c.name || '')}=${String(c.value || '')}`).join('; ');
        try {
            const res = await axios.get(u, {
                timeout: 15000,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
                    'Referer': 'https://www.twitch.tv/',
                    ...(cookieHeader ? { Cookie: cookieHeader } : {}),
                },
            });
            const lines = String(res.data || '').split(/\r?\n/).map((l) => l.trim());
            let best: { bw: number, u: string } | null = null;
            let pendingBw = -1;
            for (const line of lines) {
                const bw = /#EXT-X-STREAM-INF[^:]*:.*BANDWIDTH\s*=\s*(\d+)/i.exec(line);
                if (bw) { pendingBw = Number(bw[1]) || -1; continue; }
                if (!line || line.startsWith('#')) continue;
                const target = /^https?:\/\//i.test(line) ? line : new URL(line, u).toString();
                if (pendingBw >= 0) {
                    if (!best || pendingBw > best.bw) best = { bw: pendingBw, u: target };
                    pendingBw = -1;
                } else if (!best) {
                    best = { bw: 0, u: target };
                }
            }
            return (best && best.u) ? best.u : u;
        } catch {
            return u;
        }
    }

    /** Approach A transfer: stream the signed clip MP4 server-side (same UA, a
     *  Twitch Referer, the browser's cookies) into dest. Progress callback fires
     *  per chunk so the job can report live bytes. Results that aren't video (an
     *  HTML error page / JSON) are treated as failures, never saved. */
    private async pullClipVideo(url: string, cookies: Array<{ name: string, value: string }>, dest: string, onProgress?: (bytes: number) => void): Promise<{ ok: boolean, bytes: number, note?: string }> {
        const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
        const cookieHeader = (cookies || []).map((c) => `${String(c.name || '')}=${String(c.value || '')}`).join('; ');
        let out: fs.WriteStream | null = null;
        try {
            const res = await axios.get(url, {
                responseType: 'stream',
                timeout: 120000,
                maxContentLength: 512 * 1024 * 1024,
                maxBodyLength: 512 * 1024 * 1024,
                headers: {
                    'User-Agent': UA,
                    'Referer': 'https://www.twitch.tv/',
                    ...(cookieHeader ? { Cookie: cookieHeader } : {}),
                },
            });
            const ct = String(res.headers?.['content-type'] || '');
            if (/text\/html|application\/json/i.test(ct)) {
                res.data?.destroy?.();
                return { ok: false, bytes: 0, note: `CDN answered ${(ct.split(';')[0] || ct).trim()} instead of video` };
            }
            out = fs.createWriteStream(dest);
            await new Promise<void>((resolve, reject) => {
                res.data.on('data', (chunk: Buffer) => { const b = Number(chunk?.length) || 0; if (b > 0) onProgress?.(b); });
                res.data.on('error', reject);
                out!.on('error', reject);
                res.data.pipe(out!);
                out!.on('finish', resolve);
            });
            const bytes = fs.statSync(dest).size;
            if (bytes <= 0) { this.removeFile(dest); return { ok: false, bytes: 0, note: 'empty response' }; }
            return { ok: true, bytes };
        } catch (err: any) {
            if (out) out.destroy();
            this.removeFile(dest);
            const status = err?.response?.status;
            return { ok: false, bytes: 0, note: status ? `HTTP ${status}` : String(err?.message || err).slice(0, 120) };
        }
    }

    /** Approach B fallback: if the CDN rejects the server-side pull, trigger the
     *  browser's own download (same session cookies / headers) and stream the file
     *  to dest via Playwright's download.saveAs (streamed over CDP — no shared
     *  volume between the app and the browserless container needed). */
    private async browserDownloadClipVideo(pageUrl: string, mediaUrl: string, dest: string): Promise<{ ok: boolean, bytes: number, note?: string }> {
        const ws = this.browserlessWs();
        if (!ws) return { ok: false, bytes: 0, note: 'not configured (BROWSERLESS_URL/TOKEN)' };
        let browser: any = null;
        try {
            const { chromium } = await import('playwright');
            browser = await chromium.connectOverCDP(ws);
            const context = await browser.newContext({
                userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
                viewport: { width: 1280, height: 720 },
                acceptDownloads: true,
            });
            const page = await context.newPage();
            await page.goto(String(pageUrl || mediaUrl), { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => { /* the anchor click works from a bare page too */ });
            const [download] = await Promise.all([
                page.waitForEvent('download', { timeout: 60000 }),
                page.evaluate((media: string) => {
                    const a = document.createElement('a');
                    a.href = media;
                    a.download = 'clip.mp4';
                    document.body.appendChild(a);
                    a.click();
                    a.remove();
                }, String(mediaUrl)),
            ]);
            await download.saveAs(dest);
            const st = fs.statSync(dest);
            if (!st.isFile() || st.size <= 0) { this.removeFile(dest); return { ok: false, bytes: 0, note: 'browser download saved an empty file' }; }
            return { ok: true, bytes: st.size };
        } catch (err: any) {
            this.removeFile(dest);
            return { ok: false, bytes: 0, note: String(err?.message || err).slice(0, 120) };
        } finally {
            if (browser) browser.close().catch(() => { /* best-effort */ });
        }
    }

    /** Kick off a background job that captions EXACTLY the given clips (the
     *  "Caption missing" selection page). Only clips without a caption run —
     *  anything that already has one is skipped defensively (the page filters
     *  them out, but a clip captioned in another tab must never be redone
     *  here). Progress is polled via getJob() (stage / done of total). */
    async startMissingCaptionJob(clipIds: string[]): Promise<{ ok: boolean, jobId: string, error?: string }> {
        if (!this.llm.isConfigured()) return { ok: false, jobId: '', error: 'LLM not configured' };
        const ids = [...new Set((clipIds || []).map((s: any) => String(s || '').trim()).filter(Boolean))];
        if (!ids.length) return { ok: false, jobId: '', error: 'no clips selected' };
        const primary = this.llm.endpoint('primary')!;
        const runId = `mc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const job: MissingCaptionJob = {
            runId, status: 'running', stage: 'captioning',
            requested: ids.length, total: ids.length, done: 0, updated: 0, failed: 0, skipped: 0,
            updatedIds: [], failedIds: [], skippedIds: [],
            currentClip: '', currentClipId: '', errors: [], startedAt: Date.now(), updatedAt: Date.now(),
        };
        missingCaptionJobs.set(runId, job);
        (async () => {
            try {
                for (const clipId of ids) {
                    const row = this.llmRepo.getClip(clipId);
                    if (!row) {
                        job.failed += 1;
                        job.failedIds.push(clipId);
                        if (job.errors.length < 5) job.errors.push(`${clipId}: not found`);
                    } else if (String(row.caption || '').trim()) {
                        job.skipped += 1; // already captioned → never redo here
                        job.skippedIds.push(clipId);
                    } else {
                        job.currentClip = String(row.title || clipId).slice(0, 120);
                        job.currentClipId = clipId;
                        const out = await this.runCaption(primary, row, { retry: Boolean(row.caption_prompt), differentFrom: [] });
                        if (out?.ok) { job.updated += 1; job.updatedIds.push(clipId); }
                        else { job.failed += 1; job.failedIds.push(clipId); }
                    }
                    job.done += 1;
                    job.updatedAt = Date.now();
                }
                job.currentClip = '';
                job.currentClipId = '';
                job.stage = 'done';
                job.status = 'done';
            } catch (err: any) {
                job.status = 'error';
                job.error = String(err?.message || err).slice(0, 300);
            } finally {
                job.updatedAt = Date.now();
            }
        })();
        return { ok: true, jobId: runId };
    }

    /** Recent "caption missing" runs, newest first (the page shows history). */
    recentMissingCaptionJobs(limit = 8): Array<Record<string, any>> {
        return [...missingCaptionJobs.values()]
            .sort((a, b) => b.startedAt - a.startedAt)
            .slice(0, Math.max(1, Number(limit) || 8));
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

    /** The 'clips' MM card: thumbnail + ordered fields (Clip Title, Creator,
     *  Generated Caption, Generated Description, …) + an LLM-details line, then
     *  threaded replies: LLM details, "Chat around the clip", and the re-caption
     *  hint (last, so it stays on top). When `frameImages` (the sampled 25/50/75%
     *  frames) are provided, they are uploaded to each target channel and attached
     *  to the card as real images. */
    private async postClipCaption(
        row: Record<string, any>, channel: string, caption: string, spikeHour: number | null,
        retries: number, chatChrono: Array<Record<string, any>>, freshRow: Record<string, any> | null,
        frameImages: Array<{ mime: string, base64: string }> = [],
        source?: MmThreadRef,
    ): Promise<MmThreadRef[]> {
        // When this card is a re-caption, remember the thread that asked for it
        // so the card can link back (and the follow-up can link forward).
        const sourceLink = source ? await this.notifier.permalinkOf(source.server_url, source.channel_id, source.post_id).catch(() => null) : null;
        const posted: MmThreadRef[] = [];
        const thumb = String(row.thumbnail || '').trim();
        const num = (v: any): number | null => (Number.isFinite(Number(v)) ? Number(v) : null);
        const inp = num(freshRow?.caption_tokens_in);
        const outp = num(freshRow?.caption_tokens_out);
        const ms = num(freshRow?.caption_ms);
        const os = num(freshRow?.caption_predicted_per_s);
        const model = String(freshRow?.caption_model || '');
        const description = String(freshRow?.description || '').trim();
        const fmt = (v: number | null): string => (v == null ? '?' : `${Math.round(v)}`);

        // Card reads as ONE ordered list of labelled rows (thumbnail on top):
        // Clip Title → Creator → Generated Caption → Generated Description →
        // [Chat spike] → [Re-caption] → Watch → Video (the public permalink that
        // resolves to the saved Copyparty file, or Twitch until it's saved).
        // Views is deliberately dropped — crawl-picked clips are fresh and rarely
        // have view counts worth showing. The chat context no longer rides on the
        // main card; it gets its own thread reply right after the LLM details
        // (see the roots loop below).
        const mainAttachments: object[] = mmAttachments([
            {
                color: mmColor('teal'),
                title: `✂️ #${channel} — clip caption`,
                text: thumb ? `[![](${thumb})](${String(row.url || '')})` : '',
                fields: [
                    mmField('Clip Title', String(row.title || '(untitled)').slice(0, 180)),
                    mmField('Creator', String(row.creator || '?').slice(0, 60)),
                    mmField('Generated Caption', String(caption || '(none)').slice(0, 400)),
                    ...(description ? [mmField('Generated Description', description.slice(0, 600))] : []),
                    ...(spikeHour != null ? [mmField('Chat spike', `~${spikeHour}:00 UTC`)] : []),
                    ...(retries > 0 ? [mmField('Re-caption', `#${retries}`)] : []),
                    mmField('Watch', String(row.url || '')),
                    mmField('Video', `${this.siteBase()}/clip/${String(row.clip_id || '')}`),
                    ...(sourceLink ? [mmField('Re-caption from', `[this thread](${sourceLink})`, false)] : []),
                ],
            },
        ]);
        const chatLines = chatChrono.map((m) => `**${String(m.username || '?')}:** ${String(m.message || '').slice(0, 160)}`);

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
            // The grabbed frames ride along as REAL MM file uploads so the card
            // shows the actual moment (not just the poster thumbnail link).
            const files = (frameImages || [])
                .filter((f) => f && String(f.base64 || '').length > 0)
                .slice(0, 3)
                .map((f, i) => {
                    const isJpeg = String(f.mime || '').includes('jpeg');
                    return {
                        name: `clip-frame-${i + 1}.${isJpeg ? 'jpg' : 'png'}`,
                        contentType: isJpeg ? 'image/jpeg' : 'image/png',
                        buffer: Buffer.from(String(f.base64), 'base64'),
                    };
                });
            const { sent, roots, uploads } = await this.notifier.postToActionThreaded(
                'clips',
                `${getEnvPrefix()}✂️ New clip caption — #${channel}`,
                mainAttachments,
                `${getEnvPrefix()}Caption internals — #${channel}`,
                replyAttachment,
                { kind: 'clip', clipId: String(row.clip_id || ''), channel },
                files.length ? files : undefined,
            );
            posted.push(...(roots || []).map((r) => ({
                server_url: r.server_url,
                channel_id: r.channel_id,
                post_id: r.post_id,
                label: `${retries > 0 ? '🔁' : '✂️'} Caption — #${channel}`,
            })));
            if (sent === 0) {
                Logger.warn('ChatIntelligence', `Clip caption (${row.clip_id}) posted to NO channels — assign 'clips' in Mattermost → Where messages go → Clip captions, or check the server_url matches a Mattermost config.`);
            }
            // Screen grabs couldn't attach → tell the operator where they can
            // see it (thread note) and alarm the errors channel (throttled).
            if (uploads && uploads.attempted > 0 && uploads.ok === 0 && uploads.error) {
                for (const root of roots || []) {
                    await this.notifier.postThreadReply(
                        { server_url: root.server_url, channel_id: root.channel_id, post_id: root.post_id },
                        '🖼 The screen grabs couldn\'t attach — the bot isn\'t allowed to upload files in this channel. Add the bot as a **channel member** (Invite People) and/or allow **Upload files** in Channel Permissions. The frames are still in the warden Saved-frames panel.',
                    ).catch(() => null);
                }
                await this.warnUploadBlocked(roots || [], String(uploads.error).slice(0, 300));
            }
            // The chat around the clip lives in the THREAD as its own reply, right
            // after the LLM-details reply — never on the main card — so the thread
            // reads: card → LLM details → chat context → transcription → action hint.
            const chatReply: object[] = mmAttachments([{
                color: mmColor('blue'),
                title: 'Chat around the clip',
                text: chatLines.length
                    ? chatLines.join('\n').slice(0, 1500)
                    : 'No chat captured in the ~10 min before this clip.',
            }]);
            for (const root of roots || []) {
                await this.notifier.postThreadReply(
                    { server_url: root.server_url, channel_id: root.channel_id, post_id: root.post_id },
                    'Chat around the clip',
                    chatReply,
                ).catch(() => null);
            }
            // The whisper transcript (what was said) gets its own reply right
            // after the chat context. When a stored transcript exists (the
            // caption was grounded in one) it posts immediately; otherwise the
            // thread refs are persisted and a background Scribe fetch posts the
            // reply when the transcript lands — never a silent miss.
            const storedTranscript = this.llmRepo.getClipTranscript(String(row.clip_id || ''));
            const trLines = storedTranscript && Array.isArray(storedTranscript.segments) ? condenseTranscript(storedTranscript.segments) : [];
            if (trLines.length) {
                const trReply: object[] = mmAttachments([{
                    color: mmColor('blue'),
                    title: 'Transcription',
                    text: trLines.join('\n').slice(0, 1500),
                }]);
                for (const root of roots || []) {
                    await this.notifier.postThreadReply(
                        { server_url: root.server_url, channel_id: root.channel_id, post_id: root.post_id },
                        'Transcription',
                        trReply,
                    ).catch(() => null);
                }
                Logger.info('ChatIntelligence', `Transcription reply posted (${row.clip_id}) | Context: { threads: ${(roots || []).length} }`);
            } else {
                await this.queuePendingTranscript(
                    String(row.clip_id || ''),
                    (roots || []).map((r) => ({ server_url: r.server_url, channel_id: r.channel_id, post_id: r.post_id })),
                    String(row.url || ''),
                ).catch(() => null);
            }
            // The LAST message in the thread is always the action hint — a neat
            // little card explaining how to re-caption, posted after the
            // internals reply so it stays on top (newest) and never buries the
            // caption or its details.
            for (const root of roots || []) {
                const hint = mmAttachments([{
                    color: mmColor('amber'),
                    title: '🔄 Re-caption this clip',
                    text: [
                        'Reply **in this thread** with `` `@wardbot !retry` `` to re-caption this clip.',
                        'The fresh caption (screen grabs included) will post right here when it\'s done.',
                    ].join('  \n'),
                }]);
                await this.notifier.postThreadReply(
                    { server_url: root.server_url, channel_id: root.channel_id, post_id: root.post_id },
                    'Re-caption this clip — reply in this thread with `@wardbot !retry`',
                    hint,
                ).catch(() => null);
            }
        } catch (err: any) {
            Logger.warn('ChatIntelligence', `Clip caption post failed (${row.clip_id}) | Context: ${err?.message || err}`);
        }
        return posted;
    }

    /**
     * Best-effort images for the caption request: the poster frame (thumbnail)
     * always, plus sampled frames (25/50/75%) via browserless (the ONLY working
     * grab path — the download/CDN routes are dead). Returns a human summary of
     * EXACTLY what was sent (surfaced in the UI and in the MM thread reply),
     * the split sample `frames` (for disk persistence + MM uploads), the full
     * per-attempt log (the clips card's "Grab frames" step renders it) and the
     * LLM-bound `images` (poster + frames, capped at 4).
     */
    private async buildClipImages(row: Record<string, any>): Promise<{ summary: string, summaryOk: boolean, images: Array<{ mime: string, base64: string }>, frames: Array<{ mime: string, base64: string }>, log: FrameAttempt[] }> {
        const images: Array<{ mime: string, base64: string }> = [];
        const parts: string[] = [];
        const log: FrameAttempt[] = [];
        if (row.thumbnail) {
            // Rate-capped: never bombard Twitch's image CDN (crawls + re-captions
            // add up fast) — when a cap is hit the poster is skipped, the log
            // says exactly that, and the sampled frames still ride along.
            const buf = this.canFetchThumb() ? await this.fetchImage(String(row.thumbnail)) : null;
            if (buf) {
                images.push({ mime: 'image/jpeg', base64: buf.toString('base64') });
                parts.push('poster frame');
                log.push({ step: 'poster frame', ok: true, detail: `${buf.length} bytes (thumbnail)` });
            } else if (this.thumbDenied) {
                parts.push('poster frame (throttled)');
                log.push({ step: 'poster frame', ok: false, detail: `throttled — Twitch CDN scrape cap (${THUMB_MAX_PER_MINUTE}/min, ${THUMB_MAX_PER_HOUR}/h) — retried on a later run` });
            } else {
                parts.push('poster frame (fetch failed)');
                log.push({ step: 'poster frame', ok: false, detail: 'thumbnail fetch failed' });
            }
        }
        let frames: Array<{ mime: string, base64: string }> = [];
        let source = '';
        // Frame sampling ALWAYS runs (3 frames at 25/50/75%, regardless of chat
        // traffic) unless the clip_frame_sampling toggle is off. The ONLY grab
        // path is browserless: Twitch's own player in a headless browser (the
        // download/CDN routes are dead — 404s and HTML masquerading as MP4s).
        const samplingOn = String((await this.stateRepo?.getBotSetting?.('clip_frame_sampling').catch(() => null))?.value || '1') === '1';
        if (samplingOn) {
            const grab = await this.browserlessFrames(row);
            if (grab.frames.length) {
                frames = grab.frames;
                source = 'browserless';
                log.push({ step: 'browserless frames', ok: true, detail: `${grab.frames.length} frame(s) at 25/50/75%${grab.tier ? ` (${grab.tier})` : ''}` });
            } else {
                log.push({ step: 'browserless frames', ok: false, detail: grab.note || 'no frames' });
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

        return { summary: parts.length ? parts.join(' + ') : '(no images)', summaryOk: frames.length > 0, images: images.slice(0, 4), frames: frames.slice(0, 3), log };
    }

    /** Persist a successful grab's sampled frames to disk so the clips card and
     *  the MM card can reuse them without re-running browserless. Frames land
     *  under data/clip-frames/<clipId>/ (gitignored). Best-effort: any write
     *  error is logged (debug) and never fails the caller. */
    private saveClipFrames(clipId: string, frameImages: Array<{ mime: string, base64: string }>): string[] {
        const id = String(clipId || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
        if (!id || !frameImages?.length) return [];
        const dir = path.join(process.cwd(), 'data', 'clip-frames', id);
        const saved: string[] = [];
        try {
            fs.mkdirSync(dir, { recursive: true });
            frameImages.slice(0, 3).forEach((f, i) => {
                if (!f || !String(f.base64 || '').length) return;
                const ext = String(f.mime || '').includes('jpeg') ? 'jpg' : 'png';
                const name = `frame-${i + 1}.${ext}`;
                fs.writeFileSync(path.join(dir, name), Buffer.from(String(f.base64), 'base64'));
                saved.push(name);
            });
        } catch (err: any) {
            Logger.debug('ChatIntelligence', `saveClipFrames(${clipId}) failed | Context: ${err?.message || err}`);
        }
        return saved;
    }

    /** Read back the frames saved for one clip (the clips card's 📸 Saved
     *  frames lazy-loader). Empty when nothing was grabbed yet. */
    getSavedClipFrames(clipId: string): Array<{ mime: string, base64: string, bytes: number, label: string }> {
        const id = String(clipId || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
        const dir = path.join(process.cwd(), 'data', 'clip-frames', id);
        let names: string[];
        try { names = fs.readdirSync(dir).filter((n) => /^frame-\d+\.(png|jpg)$/i.test(n)).sort(); } catch { return []; }
        const out: Array<{ mime: string, base64: string, bytes: number, label: string }> = [];
        for (const name of names) {
            try {
                const buf = fs.readFileSync(path.join(dir, name));
                const isJpg = /\.jpg$/i.test(name);
                out.push({ mime: isJpg ? 'image/jpeg' : 'image/png', base64: buf.toString('base64'), bytes: buf.length, label: name });
            } catch { /* skip corrupt/unreadable file */ }
        }
        return out;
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

    /** Mute + click-play a Twitch clip page and wait until the player is actually
     *  decoding (readyState >=2 OR duration known AND advancing), up to 25s. The
     *  one proven play sequence — shared by the frame grab and the video-download
     *  discover step, so the download never re-derives player interaction. */
    private async playClipPage(page: any): Promise<boolean> {
        await page.evaluate(() => {
            const v = document.querySelector('video') as HTMLVideoElement | null;
            if (v) { v.muted = true; v.playsInline = true; }
        }).catch(() => { /* best effort */ });
        await page.mouse.move(640, 360).catch(() => { });
        await page.mouse.click(640, 360).catch(() => { });
        await new Promise((r) => setTimeout(r, 1800));
        await page.mouse.click(640, 360).catch(() => { });
        await page.evaluate(() => {
            const v = document.querySelector('video') as HTMLVideoElement | null;
            if (v) { try { v.play(); } catch { /* best effort */ } }
        }).catch(() => { /* best effort */ });
        return new Promise<boolean>((resolve) => {
            const started = Date.now();
            const tick = async () => {
                const st = await page.evaluate(() => {
                    const v = document.querySelector('video') as HTMLVideoElement | null;
                    return v ? { rs: v.readyState, paused: v.paused, t: v.currentTime, d: v.duration } : null;
                }).catch(() => null);
                if (st && (st.rs >= 2 || (st.d && isFinite(st.d) && !st.paused && st.t > 0))) resolve(true);
                else if (Date.now() - started > 25000) resolve(false);
                else setTimeout(tick, 400);
            };
            tick();
        });
    }

    /**
     * Detect the Twitch mature-content gate ("Just one second… / Start
     * watching / This content may not be appropriate…"). The gate is a DOM
     * overlay layered over a real <video> element — the underlay passes the
     * readiness poll, so we must detect and dismiss it THIS way, not by
     * waiting for playback. Best-effort: any probe failure reads as absent
     * (dismiss then decides from the visible button).
     */
    private async detectContentGate(page: any): Promise<boolean> {
        try {
            const btn = await page.locator('button:has-text("Start watching")').count().catch(() => 0);
            if (Number(btn) > 0) return true;
            const heading = await page.getByText('This content may not be appropriate', { exact: false }).count().catch(() => 0);
            if (Number(heading) > 0) return true;
            const heading2 = await page.getByText('Just one second', { exact: false }).count().catch(() => 0);
            return Number(heading2) > 0;
        } catch { return false; }
    }

    /**
     * Dismiss the mature-content gate the way a human would: tick any consent
     * checkbox first (it unlocks the button), click **Start watching**, settle,
     * verify the gate is gone (retry once). Return { present, dismissed } —
     * present=false (no gate) is already "dismissed"; when present stays true
     * the caller must refuse to capture (nothing will be saved).
     */
    private async dismissContentGate(page: any, clipId: string): Promise<{ present: boolean, dismissed: boolean }> {
        const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
        if (!(await this.detectContentGate(page))) return { present: false, dismissed: true };
        Logger.info('ChatIntelligence', `Mature-content gate on clip ${clipId} — clicking Start watching`);
        const clickStartWatching = async () => {
            try {
                const btn = page.locator('button:has-text("Start watching")').first();
                if (await btn.count().catch(() => 0)) await btn.click({ force: true }).catch(() => { });
                else {
                    const byText = page.getByText('Start watching', { exact: false }).first();
                    if (await byText.count().catch(() => 0)) await byText.click({ force: true }).catch(() => { });
                }
            } catch { /* best-effort */ }
        };
        const tickConsent = async () => {
            try {
                const cb = page.locator('input[type="checkbox"]').first();
                if (await cb.count().catch(() => 0)) {
                    await cb.check({ force: true }).catch(() => cb.click({ force: true }).catch(() => { }));
                }
            } catch { /* best-effort */ }
        };
        await tickConsent();
        await settle(400);
        await clickStartWatching();
        await settle(1800);
        if (await this.detectContentGate(page)) {
            await tickConsent();
            await clickStartWatching();
            await settle(1800);
        }
        const still = await this.detectContentGate(page);
        if (still) Logger.warn('ChatIntelligence', `Mature-content gate on clip ${clipId} could NOT be dismissed — refusing to capture`);
        return { present: true, dismissed: !still };
    }

    /** Hide the player chrome (pause/timestamp/1080P/gear/fullscreen, progress
     *  bar) before a screenshot by parking the mouse OUTSIDE the player and
     *  letting Twitch's idle auto-hide take over (~2s). A pure mouse move never
     *  pauses the video and never hits page links (deliberately no click). */
    private async hidePlayerChrome(page: any): Promise<void> {
        try {
            // Neutral corner (1272,24 on the 1280×720 viewport) — far from the
            // player, so a paused/scrubbed player can't keep its controls up
            // just because the pointer sat "just above the video".
            await page.mouse.move(1272, 24).catch(() => { });
            // Belt-and-braces: the CSS mask deterministically removes the
            // chrome regardless of the player's idle/pause state.
            await this.maskPlayerChrome(page);
            await new Promise((r) => setTimeout(r, 2200));
        } catch { /* best-effort */ }
    }

    /** Force-hide Twitch's player chrome (control bar, seek/progress bar, big
     *  play button, volume/settings/fullscreen) with an idempotent CSS mask so
     *  it physically can't render in a frame screenshot — Twitch pins the
     *  controls when the player is paused, which a mouse-park alone can't
     *  defeat. Returns how many chrome elements the mask targeted (diag). */
    private async maskPlayerChrome(page: any): Promise<number> {
        try {
            const before = await page.evaluate(() => {
                const rules = [
                    '[data-a-target="player-controls"]',
                    '[data-a-target="player-seek"]',
                    '[data-a-target="player-play-pause-button"]',
                    '[data-a-target="player-volume-button"]',
                    '[data-a-target="player-settings-button"]',
                    '[data-a-target="player-fullscreen-button"]',
                    '[data-a-target="player-chrome"]',
                    '[class*="player-controls" i]',
                    '[class*="control-bar" i]',
                ].join(', ');
                const count = document.querySelectorAll(rules).length;
                const css = `${rules} { display: none !important; }`;
                let style = document.getElementById('washodo-frame-mask') as HTMLStyleElement | null;
                if (!style) {
                    style = document.createElement('style');
                    style.id = 'washodo-frame-mask';
                    style.setAttribute('type', 'text/css');
                    document.head.appendChild(style);
                }
                style.textContent = css;
                return count;
            }).catch(() => 0);
            if (before > 0) Logger.debug('ChatIntelligence', `Frame mask targeted ${before} Twitch chrome element(s).`);
            return Number(before) || 0;
        } catch { return 0; }
    }

    /**
     * Browserless frame grab via REAL Playwright over CDP (the mechanism the
     * visual loop + the clip probe proved): connect, open the clip page, click
     * the player with the mouse, mute+autoplay, let the video decode, then
     * capture frames at 25/50/75% — element screenshots first, a viewport
     * crop fallback, then a CDP screencast "recording" (real composited
     * pixels; no canvas, so no cross-origin taint). Returns [] + a note
     * (with diagnostics) when the page can't deliver frames.
     */
    private async browserlessFrames(row: Record<string, any>): Promise<{ frames: Array<{ mime: string, base64: string }>, note: string, tier?: string }> {
        const ws = this.browserlessWs();
        if (!ws) return { frames: [], note: 'not configured (BROWSERLESS_URL/TOKEN)' };
        const clipUrl = (row.url && String(row.url).trim()) ? String(row.url).trim() : `https://clips.twitch.tv/${encodeURIComponent(String(row.clip_id || ''))}`;
        const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
        let browser: any = null;
        try {
            const { chromium } = await import('playwright');
            browser = await chromium.connectOverCDP(ws);
            const context = await browser.newContext({ userAgent: UA, viewport: { width: 1280, height: 720 } });
            const page = await context.newPage();
            const cdp = await context.newCDPSession(page).catch(() => null);
            if (cdp) {
                await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false }).catch(() => { /* optional */ });
            }
            await page.goto(clipUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
            await page.waitForSelector('video', { timeout: 20000 }).catch(() => { /* poll below handles it */ });

            // The mature-content gate ("Start watching") overlays a real <video>
            // element — the underlay passes the readiness poll, so without this
            // we'd screenshot the gate 3× (identical files) and save them as
            // "frames". Dismiss it FIRST; refuse the grab if it won't go away.
            const gate = await this.dismissContentGate(page, String(row.clip_id || '').slice(0, 40));
            if (gate.present && !gate.dismissed) {
                return { frames: [], note: 'gated: mature-content warning could not be dismissed (frames withheld — the saved-frames panel keeps its previous real grab, if any)' };
            }

            // Press play (mute + real mouse clicks + play() + readiness poll) —
            // shared with the video-download discover step.
            let ready = await this.playClipPage(page);
            // A gate can re-render after the first play attempt; dismiss + replay
            // once before declaring failure.
            if (!ready) {
                const gate2 = await this.dismissContentGate(page, String(row.clip_id || '').slice(0, 40));
                if (gate2.present && !gate2.dismissed) {
                    return { frames: [], note: 'gated: mature-content warning re-appeared and could not be dismissed (frames withheld)' };
                }
                if (gate2.dismissed) ready = await this.playClipPage(page);
            }
            if (!ready) {
                const diag = await page.evaluate(() => {
                    const v = document.querySelector('video') as HTMLVideoElement | null;
                    return {
                        title: String(document.title || '').slice(0, 80),
                        webdriver: !!navigator.webdriver,
                        readyState: v ? v.readyState : null,
                        paused: v ? v.paused : null,
                        video: v && v.videoWidth ? `${v.videoWidth}x${v.videoHeight}` : '0x0',
                        src: v ? String(v.currentSrc || '').slice(0, 120) : 'none',
                    };
                }).catch(() => ({}));
                return { frames: [], note: `video never became ready | ${JSON.stringify(diag).slice(0, 220)}` };
            }

            // Capture at 25/50/75%: two screenshot tiers, then a CDP screencast
            // "recording" fallback — everything inside playwright/browserless.
            const shoots = await this.seekAndShotTiers(page);
            let frames = shoots.frames;
            let tier = shoots.tier;
            let recNote = '';
            if (frames.length < 3) {
                const rec = await this.captureScreencast(page, cdp);
                recNote = rec.note;
                if (rec.frames.length) { frames = rec.frames; tier = rec.tier; }
            }
            // Belt-and-braces: three byte-identical files at 25/50/75% means the
            // page never moved — a gate / dead player / error page slipped
            // through detection. Never persist or ship those as "frames".
            const firstFrame = frames[0];
            if (frames.length >= 2 && firstFrame && frames.every((f) => f && f.base64 === firstFrame.base64)) {
                Logger.warn('ChatIntelligence', `Frame grab on clip ${row.clip_id || ''} yielded ${frames.length} byte-identical frame(s) — treating as blocked (gate/dead player) and withholding`);
                return { frames: [], tier: '', note: `gated: all ${frames.length} sampled frames are byte-identical (page didn't play — gate or dead player)` };
            }
            return {
                frames,
                tier,
                note: frames.length ? '' : `no frames extracted (playback ok, capture empty${shoots.note ? ` — ${shoots.note}` : ''}${recNote ? ` · ${recNote}` : ''})`,
            };
        } catch (err: any) {
            return { frames: [], note: `request failed: ${String(err?.message || err).slice(0, 120)}` };
        } finally {
            if (browser) browser.close().catch(() => { /* best-effort */ });
        }
    }

    /** Tier A+B: seek to 25/50/75% and screenshot the video element (then, if
     *  that fails, the same pixels via a viewport-crop). Real compositor
     *  pixels — no canvas, so no cross-origin taint. Player chrome is hidden
     *  before each shot by parking the mouse away (Twitch idle auto-hide). */
    private async seekAndShotTiers(page: any): Promise<{ frames: Array<{ mime: string, base64: string }>, tier: string, note: string }> {
        const FRACS = [0.25, 0.5, 0.75];
        const video = page.locator('video');
        let tier = 'screenshots';
        const out: Array<{ mime: string, base64: string }> = [];
        for (const frac of FRACS) {
            await page.evaluate((f: number) => {
                const v = document.querySelector('video') as any;
                if (!v) return;
                const dur = (v.duration && isFinite(v.duration)) ? v.duration : 30;
                v.muted = true;
                v.currentTime = Math.max(0, Math.min(dur, dur * f));
                // A seek can pause the player — Twitch pins the control bar
                // while paused, so resume playback right after seeking.
                try { const p = v.play(); if (p && p.catch) p.catch(() => { /* autoplay best-effort */ }); } catch { /* best effort */ }
            }, frac).catch(() => { /* keep going */ });
            await new Promise((r) => setTimeout(r, 900)); // let the seeked frame decode
            await this.hidePlayerChrome(page); // hide controls (mouse park + CSS mask) before the shot
            let buf: Buffer | null = null;
            try {
                const b = await video.screenshot();
                if (b && b.length) buf = Buffer.from(b);
            } catch { /* fall through */ }
            if (!buf) {
                tier = 'viewport crop';
                try {
                    const box = await video.boundingBox();
                    if (box && box.width > 20) {
                        const b = await page.screenshot({ clip: { x: box.x, y: box.y, width: box.width, height: box.height } });
                        if (b && b.length) buf = Buffer.from(b);
                    }
                } catch { /* tier C covers it */ }
            }
            if (buf && buf.length > 1000) out.push({ mime: 'image/png', base64: buf.toString('base64') });
        }
        return { frames: out, tier: out.length ? tier : '', note: out.length < FRACS.length ? `${out.length}/${FRACS.length} element screenshots` : '' };
    }

    /** Tier C: CDP screencast "recording" — stream composited JPEG frames from
     *  the live page while driving 25/50/75, and keep the frame captured at
     *  each seek hold. Same session, no browserless extension needed. Player
     *  chrome is hidden up front so the recorded frames are clean. */
    private async captureScreencast(page: any, cdp: any): Promise<{ frames: Array<{ mime: string, base64: string }>, tier: string, note: string }> {
        if (!cdp) return { frames: [], tier: '', note: 'no CDP session' };
        await this.hidePlayerChrome(page); // hide controls before recording
        const FRACS = [0.25, 0.5, 0.75];
        const cap: string[] = [];
        const endIndexes: number[] = [];
        const onFrame = (msg: any) => {
            if (msg && msg.data) cap.push(String(msg.data));
            if (msg && msg.sessionId) cdp.send('Page.screencastFrameAck', { sessionId: msg.sessionId }).catch(() => { /* keep streaming */ });
        };
        cdp.on('Page.screencastFrame', onFrame);
        let started: boolean;
        try {
            await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 1280, maxHeight: 720, everyNthFrame: 1 });
            started = true;
        } catch {
            return { frames: [], tier: '', note: 'startScreencast failed' };
        }
        try {
            for (const frac of FRACS) {
                await page.evaluate((f: number) => {
                    const v = document.querySelector('video') as any;
                    if (!v) return;
                    const dur = (v.duration && isFinite(v.duration)) ? v.duration : 30;
                    v.muted = true;
                    v.currentTime = Math.max(0, Math.min(dur, dur * f));
                    // Resume playback after the seek so the player isn't left in
                    // the paused state that pins its control bar.
                    try { const p = v.play(); if (p && p.catch) p.catch(() => { /* autoplay best-effort */ }); } catch { /* best effort */ }
                }, frac).catch(() => { });
                await this.maskPlayerChrome(page).catch(() => 0); // keep the chrome off across seeks
                await new Promise((r) => setTimeout(r, 1500));
                endIndexes.push(cap.length);
            }
            await new Promise((r) => setTimeout(r, 400));
            const out: Array<{ mime: string, base64: string }> = [];
            for (const end of endIndexes) {
                const jpeg = cap[end - 1];
                if (jpeg) out.push({ mime: 'image/jpeg', base64: jpeg });
            }
            return { frames: out, tier: out.length ? 'screencast recording' : '', note: out.length ? '' : `screencast captured ${cap.length} frame(s) but none matched a seek hold` };
        } finally {
            if (started) cdp.send('Page.stopScreencast').catch(() => { /* best-effort */ });
            cdp.removeListener('Page.screencastFrame', onFrame);
        }
    }
}

export { DEFAULT_CATEGORIES };
