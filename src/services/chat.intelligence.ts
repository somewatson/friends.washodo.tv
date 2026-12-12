import { Logger } from './logger.service';
import { LlmRepository, DEFAULT_CATEGORIES, DEFAULT_CHANNEL_RULES } from '../repositories/llmRepository';
import { LlmClient } from './llm.client';
import { MattermostNotifier } from './mattermost.notifier';
import { getEnvPrefix } from '../utils/env';
import { mmAttachments, mmColor } from '../utils/mattermostAttachments';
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
        const perChannelFlags = new Map<string, number>();
        let recapsAdded = 0;
        let flagsAdded = 0;
        let droppedFlags = 0;
        // One shared analysis config (bot_settings) — seeded on first use so
        // nobody writes rules; nothing is per-channel anymore.
        const settings = await this.analysisSettings();

        for (const s of channels) {
            const channel = String(s.username || '').toLowerCase().replace(/^#/, '').trim();
            if (!channel) continue;
            try {
                // Window: the newest N messages within window_minutes.
                const cutoffIso = new Date(Date.now() - settings.windowMinutes * 60000).toISOString();
                const rows = this.llmRepo.listMessagesSince(channel, cutoffIso, settings.maxMessages);
                if (!rows.length || rows.length < MIN_WINDOW_MESSAGES) continue;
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
                try {
                    result = await this.llm.complete(primary, {
                        systemPrompt,
                        userContent: userPrompt,
                        jsonSchema: analysisJsonSchema(),
                        maxTokens: 256,
                    });
                } catch (err: any) {
                    this.llmRepo.logLlmRequest({
                        endpoint: primaryKey, channel, windowStart, windowEnd,
                        status: 'error', error: err?.message || String(err), durationMs: Date.now() - started,
                    });
                    Logger.warn('ChatIntelligence', `Analysis failed in #${channel} | Context: ${err?.message || err}`);
                    continue;
                }
                this.llmRepo.logLlmRequest({
                    endpoint: String(primary.name || 'primary'), channel, windowStart, windowEnd,
                    promptTokens: result.promptTokens, completionTokens: result.completionTokens,
                    promptPerSecond: result.promptPerSecond, predictedPerSecond: result.predictedPerSecond,
                    durationMs: result.durationMs, status: 'ok',
                });

                // Parse + validate; counting stays here (never in the model).
                const summary = String(result.data?.summary || '').trim();
                const highlights = Array.isArray(result.data?.highlights)
                    ? result.data.highlights.map((h: any) => String(h).slice(0, 200)).filter(Boolean).slice(0, 3)
                    : [];
                const { flags, dropped } = validateAnalysisResponse(result.data, byId);
                droppedFlags += dropped.length;

                if (summary) {
                    this.llmRepo.insertRecap({ channel, windowStart, windowEnd, summary, highlights, model: String(primary.model || '') });
                    recapsAdded += 1;
                }
                for (const f of flags) {
                    const msg = byId.get(f.id);
                    this.llmRepo.insertFlag({
                        channel,
                        msg_id: msg?.msg_id || null,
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
            } catch (err: any) {
                Logger.warn('ChatIntelligence', `Analysis loop failed in #${channel} | Context: ${err?.message || err}`);
            }
        }

        const alertsSent = perChannelFlags.size && this.llm.isConfigured()
            ? await this.alertModeration(perChannelFlags)
            : 0;
        return { disabled: false, channelsAnalyzed: channels.length, recapsAdded, flagsAdded, droppedFlags, alertsSent };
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

    /** Crawl recent clips for eligible channels; optional LLM caption pass. */
    async runClipCrawl(opts: { hours?: number, perChannel?: number, captions?: boolean } = {}): Promise<{ entries: number, captions: number }> {
        const hours = Number(opts.hours) || 48;
        const perChannel = Math.min(20, Math.max(1, Number(opts.perChannel) || 10));
        const flags = Number(opts.captions) === 1 || opts.captions === true;
        const channels = await this.eligibleChannels();
        const usernames = channels.map((s: any) => String(s.username || '').toLowerCase().replace(/^#/, ''));
        const users = await this.twitch?.getUsers?.(usernames).catch(() => []) || [];
        const idByLogin = new Map<string, string>();
        for (const u of users || []) idByLogin.set(String(u.login || '').toLowerCase(), String(u.id || ''));

        let entries = 0;
        let captions = 0;
        const startedAt = new Date(Date.now() - hours * 3600 * 1000).toISOString();
        for (const s of channels) {
            const channel = String(s.username || '').toLowerCase().replace(/^#/, '');
            const broadcasterId = idByLogin.get(channel);
            if (!broadcasterId) continue;
            try {
                const clips = await this.twitch?.getClips?.(broadcasterId, { first: perChannel, startedAt }).catch(() => []) || [];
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
                        const caption = await this.captionClip(this.llm.endpoint('primary')!, clipId, channel, String(c.title || ''), String(c.created_at || ''));
                        if (caption) captions += 1;
                    }
                }
            } catch (err: any) {
                Logger.debug('ChatIntelligence', `Clip crawl failed for #${channel} | Context: ${err?.message || err}`);
            }
        }
        return { entries, captions };
    }

    /** One tiny LLM call per clip: a one-line caption + tags (kept short; output is slow). */
    private async captionClip(primary: any, clipId: string, channel: string, title: string, clippedAt: string): Promise<boolean> {
        const started = Date.now();
        try {
            // Chat-spike check: how hot was chat in the 10 min before the clip?
            const fromIso = new Date(new Date(clippedAt).getTime() - 10 * 60000).toISOString();
            const spike = this.llmRepo.countMessagesBetween(channel, fromIso, clippedAt);
            const spikeHour = spike >= 10 ? new Date(clippedAt).getUTCHours() : null;

            const schema = {
                name: 'clip_caption',
                schema: {
                    type: 'object',
                    properties: {
                        caption: { type: 'string' },
                        tags: { type: 'array', items: { type: 'string' } },
                    },
                    required: ['caption', 'tags'],
                },
            };
            const result = await this.llm.complete(primary, {
                systemPrompt: 'You write a one-line fun caption for a Twitch clip from a cozy anime/gaming community channel. Keep it under 140 chars. Return caption + 1-3 hashtag-free tag words.',
                userContent: `Channel: #${channel}\nClip title: ${title || '(untitled)'}\nChat activity 10 min before clip: ${spike} message(s)`,
                jsonSchema: schema,
                maxTokens: 96,
            });
            this.llmRepo.logLlmRequest({
                endpoint: String(primary.name || 'primary'), channel,
                promptTokens: result.promptTokens, completionTokens: result.completionTokens,
                durationMs: result.durationMs, status: 'ok',
            });
            const caption = String(result.data?.caption || '').trim();
            this.llmRepo.upsertClip({
                clip_id: clipId, channel,
                caption: caption || null,
                tags: Array.isArray(result.data?.tags) ? result.data.tags.map((t: any) => String(t)).filter(Boolean).slice(0, 5) : null,
                spikeHour,
            });
            return Boolean(caption);
        } catch (err: any) {
            this.llmRepo.logLlmRequest({
                endpoint: String(primary.name || 'primary'), channel,
                status: 'error', error: err?.message || String(err), durationMs: Date.now() - started,
            });
            Logger.debug('ChatIntelligence', `Clip caption failed (${clipId}) | Context: ${err?.message || err}`);
            return false;
        }
    }
}

export { DEFAULT_CATEGORIES };
