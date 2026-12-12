/**
 * Pure helpers for the chat-intelligence pipeline — window building, prompt
 * assembly, response validation and deterministic counting. Everything here is
 * side-effect free so it unit-tests without a DB or a network call.
 *
 * Guardrails implemented here (from the LLM design doc):
 *  - messages are numbered `[id] username: text`; the bot must reference ids;
 *  - every called-out id and every "evidence" quote is verified against the
 *    actual window in code; anything that fails is dropped;
 *  - counting/totals/trends are computed here (or in SQL), never in the model.
 */

import { DEFAULT_CATEGORIES } from '../repositories/llmRepository';

export interface WindowMessage {
    msg_id?: string | null;
    user_id?: string | null;
    username?: string | null;
    display_name?: string | null;
    message?: string | null;
    emotes?: string | null;
    tmi_sent_ts?: number | null;
    created_at?: string | null;
}

export interface FlaggedMessage {
    id: number;
    category: string;
    rule_violation: boolean;
    reason: string;
    evidence: string;
    confidence: number;
}

export interface AnalysisResult {
    summary: string;
    highlights: string[];
    flags: FlaggedMessage[];
}

/** Structured-output JSON schema for llama.cpp's response_format. */
export function analysisJsonSchema(): Record<string, any> {
    return {
        name: 'chat_analysis',
        schema: {
            type: 'object',
            properties: {
                summary: { type: 'string' },
                highlights: {
                    type: 'array',
                    items: { type: 'string' },
                },
                flags: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            id: { type: 'integer' },
                            category: { type: 'string' },
                            rule_violation: { type: 'boolean' },
                            reason: { type: 'string' },
                            evidence: { type: 'string' },
                            confidence: { type: 'number' },
                        },
                        required: ['id', 'category', 'rule_violation', 'reason', 'evidence', 'confidence'],
                    },
                },
            },
            required: ['summary', 'highlights', 'flags'],
        },
    };
}

export function parseCategoryList(raw: string | null | undefined): string[] {
    if (!raw) return [...DEFAULT_CATEGORIES];
    try {
        const arr = JSON.parse(raw);
        return Array.isArray(arr) && arr.length ? arr.map((c: any) => String(c)).filter(Boolean) : [...DEFAULT_CATEGORIES];
    } catch {
        return [...DEFAULT_CATEGORIES];
    }
}

export function parseGlossary(raw: string | null | undefined): Record<string, string> {
    if (!raw) return {};
    try {
        const obj = JSON.parse(raw);
        return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj as Record<string, string> : {};
    } catch {
        return {};
    }
}

/**
 * The per-channel system prompt. MUST stay byte-identical between requests for
 * the same channel so llama.cpp can reuse its cached prefix — build it once per
 * channel per run and reuse, never inline different copies.
 */
export function buildSystemPrompt(channel: string, cfg: {
    rules_text?: string | null;
    emote_glossary?: string | null;
    categories?: string | null;
}): string {
    const categories = parseCategoryList(cfg.categories);
    const glossary = parseGlossary(cfg.emote_glossary);
    const glossLines = Object.entries(glossary)
        .map(([emote, meaning]) => `- ${emote}: ${meaning}`)
        .join('\n');
    const rules = String(cfg.rules_text || '').trim();

    const parts = [
        `You analyze Twitch chat in the channel #${channel} for a community that runs 24/7 VOD streams.`,
        'The chat window is provided as numbered lines: [id] username: text.',
        `Classify notable messages into EXACTLY one of these categories: ${categories.join(', ')}.`,
        'Flag ONLY messages worth a human seeing (self-promotion, spam/scam, harassment — plus only clearly notable on_topic/off_topic moments). Do NOT flag mundane small talk.',
        'NEVER flag question_to_streamer — questions between a viewer and the streamer are welcome chat and are never a moderation flag.',
        'For every flagged message return: id (must match the window), category, rule_violation (false for question_to_streamer / on_topic / off_topic), reason, evidence (an EXACT verbatim quote from that message), and confidence (0..1).',
        'Use ONLY the text you are given. Quote evidence exactly — if you cannot quote it verbatim, lower your confidence and do not guess.',
        'Also return: a 2-3 sentence summary of what chat talked about in this window, and up to 3 short highlights (running jokes, topics, big moments).',
        'Do NOT count totals or trends — you only flag and summarize.',
        'Never comment on viewer count, chat volume, or how quiet/busy the channel is. A small or single-participant window is normal here — the chatter(s) are talking WITH the streamer. Never describe anyone as chatting alone, \u201cby themselves\u201d, or \u201cthe only active viewer\u201d.',
    ];
    if (rules) parts.push(`Channel rules:\n${rules}`);
    if (glossLines) parts.push(`Emote glossary:\n${glossLines}`);
    parts.push('Never invent messages, usernames, or quotes.');
    return parts.join('\n');
}

/** Determine if a category is (never) flag-worthy — the deterministic guard so
 *  "never flag" categories (e.g. question_to_streamer) can't reappear as cards
 *  even when the model or a custom category list emits them. */
export function isFlagWorthy(category: string, nonFlag: string[] = []): boolean {
    const c = String(category || '').trim().toLowerCase();
    if (!c) return false;
    return !(nonFlag || [])
        .map((x) => String(x).trim().toLowerCase())
        .includes(c);
}

/** Build the numbered window: lines + an id→message map for code-side validation. */
export function buildNumberedWindow(msgs: WindowMessage[]): { lines: string[]; byId: Map<number, WindowMessage> } {
    const lines: string[] = [];
    const byId = new Map<number, WindowMessage>();
    (msgs || []).forEach((m, i) => {
        const id = i + 1;
        byId.set(id, m);
        const name = String(m.display_name || m.username || 'unknown');
        const text = String(m.message || '').slice(0, 500);
        lines.push(`[${id}] ${name}: ${text}`);
    });
    return { lines, byId };
}

/** The numbered window goes in the user message (byte-stable ordering). */
export function buildUserPrompt(lines: string[]): string {
    return lines.join('\n') || '(empty window)';
}

/**
 * Parse + hard-validate an LLM analysis response. Drops any flag whose id is
 * not in the window or whose evidence is not a verbatim substring of the
 * message. Returns the valid flags + the list of rejected ones (for telemetry).
 */
export function validateAnalysisResponse(raw: unknown, byId: Map<number, WindowMessage>):
    { flags: FlaggedMessage[]; dropped: string[] } {
    const flags: FlaggedMessage[] = [];
    const dropped: string[] = [];
    const obj = raw && typeof raw === 'object' ? raw as Record<string, any> : null;
    const arr = obj && Array.isArray(obj.flags) ? obj.flags : [];
    for (const f of arr || []) {
        if (!f || typeof f !== 'object') { dropped.push('non-object entry'); continue; }
        const id = Number(f.id);
        const msg = byId.get(id);
        if (!Number.isInteger(id) || !msg) { dropped.push(`bad id ${String(f.id)}`); continue; }
        const evidence = String(f.evidence || '').trim();
        const text = String(msg.message || '');
        if (!evidence || !text.includes(evidence)) { dropped.push(`evidence mismatch id ${id}`); continue; }
        if (String(f.category || '').length > 40) { dropped.push(`bad category id ${id}`); continue; }
        const conf = Number(f.confidence);
        flags.push({
            id,
            category: String(f.category || 'off_topic').slice(0, 40),
            rule_violation: Boolean(f.rule_violation),
            reason: String(f.reason || '').slice(0, 300),
            evidence: evidence.slice(0, 300),
            confidence: Number.isFinite(conf) ? Math.min(1, Math.max(0, conf)) : 0.5,
        });
    }
    return { flags, dropped };
}

/** Deterministic per-window stats ("counting in code"). */
export function countWindowStats(msgs: WindowMessage[]): {
    uniqueChatters: number;
    totalMessages: number;
    topChatters: Array<{ username: string, count: number }>;
    topEmotes: Array<{ emote: string, count: number }>;
    peakHour: number | null;
} {
    const totalMessages = (msgs || []).length;
    const perUser = new Map<string, number>();
    const perEmote = new Map<string, number>();
    let peakHour: number | null = null;
    const hourCounts = new Map<number, number>();

    for (const m of msgs || []) {
        const user = String(m.user_id || m.username || 'unknown');
        perUser.set(user, (perUser.get(user) || 0) + 1);

        // emotes come from tmi as JSON { "<id>": ["0-4"] } — count by id; the
        // admin emote glossary can attach human names later.
        if (m.emotes) {
            try {
                const parsed = JSON.parse(m.emotes);
                if (parsed && typeof parsed === 'object') {
                    for (const id of Object.keys(parsed)) perEmote.set(id, (perEmote.get(id) || 0) + 1);
                }
            } catch { /* not emote JSON */ }
        }

        let ts = Number(m.tmi_sent_ts);
        if (!Number.isFinite(ts) || ts <= 0) ts = new Date(String(m.created_at || '')).getTime();
        if (Number.isFinite(ts) && ts > 0) {
            const hour = new Date(ts).getUTCHours();
            hourCounts.set(hour, (hourCounts.get(hour) || 0) + 1);
        }
    }

    const top = <T,>(map: Map<string, number>, n: number): T[] =>
        [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n)
            .map(([k, v]) => ({ key: k, count: v }) as unknown as T);

    let peak: number | null = null;
    let peakCount = -1;
    for (const [h, c] of hourCounts) { if (c > peakCount) { peakCount = c; peak = h; } }

    return {
        uniqueChatters: perUser.size,
        totalMessages,
        topChatters: top<{ username: string, count: number }>(perUser, 5).map((t: any) => ({ username: t.key, count: t.count })),
        topEmotes: top<{ emote: string, count: number }>(perEmote, 5).map((t: any) => ({ emote: t.key, count: t.count })),
        peakHour: peak,
    };
}

/** UTC calendar day (YYYY-MM-DD) for a timestamp. */
export function dayKey(ts: number): string {
    return new Date(ts).toISOString().slice(0, 10);
}
