import {
    buildSystemPrompt,
    buildNumberedWindow,
    buildUserPrompt,
    analysisJsonSchema,
    validateAnalysisResponse,
    countWindowStats,
    dayKey,
    parseCategoryList,
} from '../src/utils/chatAnalysis';
import { DEFAULT_CATEGORIES } from '../src/repositories/llmRepository';

describe('chatAnalysis prompt building', () => {
    it('builds a byte-identical system prompt per channel', () => {
        const cfg = { rules_text: 'no links', emote_glossary: JSON.stringify({ Pog: 'hype' }), categories: null };
        const a = buildSystemPrompt('alice', cfg);
        const b = buildSystemPrompt('alice', cfg);
        expect(a).toBe(b);
        expect(a).toContain('#alice');
        expect(a).toContain('no links');
        expect(a).toContain('Pog: hype');
        DEFAULT_CATEGORIES.forEach((c) => expect(a).toContain(c));
    });

    it('numbers messages 1..n in window order', () => {
        const { lines, byId } = buildNumberedWindow([
            { username: 'bob', message: 'hi' },
            { username: 'carol', display_name: 'Carol', message: 'hello everyone' },
        ]);
        expect(lines[0]).toBe('[1] bob: hi');
        expect(lines[1]).toBe('[2] Carol: hello everyone');
        expect(byId.get(1)?.message).toBe('hi');
        expect(byId.get(2)?.username).toBe('carol');
        expect(buildUserPrompt(lines)).toContain('[2] Carol');
    });
});

describe('chatAnalysis response validation', () => {
    it('accepts flags whose id + evidence match the window exactly', () => {
        const { byId } = buildNumberedWindow([{ username: 'bob', message: 'follow my channel pls' }]);
        const { flags, dropped } = validateAnalysisResponse({
            summary: 'ok',
            highlights: [],
            flags: [{ id: 1, category: 'self_promotion', rule_violation: true, reason: 'spam', evidence: 'follow my channel pls', confidence: 0.9 }],
        }, byId);
        expect(flags).toHaveLength(1);
        expect(flags[0]!.category).toBe('self_promotion');
        expect(dropped).toHaveLength(0);
    });

    it('drops bad ids and non-verbatim evidence (hallucination guard)', () => {
        const { byId } = buildNumberedWindow([{ username: 'bob', message: 'hello chat' }]);
        const { flags, dropped } = validateAnalysisResponse({
            summary: 'x',
            highlights: [],
            flags: [
                { id: 99, category: 'harassment', rule_violation: true, reason: 'bad id', evidence: 'hello chat', confidence: 0.9 },
                { id: 1, category: 'on_topic', rule_violation: false, reason: 'invented', evidence: 'this sentence never existed', confidence: 0.9 },
            ],
        }, byId);
        expect(flags).toHaveLength(0);
        expect(dropped).toHaveLength(2);
    });

    it('clamps confidence to 0..1', () => {
        const { byId } = buildNumberedWindow([{ username: 'bob', message: 'hey' }]);
        const { flags } = validateAnalysisResponse({
            summary: 'x', highlights: [],
            flags: [{ id: 1, category: 'harassment', rule_violation: false, reason: 'r', evidence: 'hey', confidence: 7 }],
        }, byId);
        expect(flags[0]!.confidence).toBe(1);
    });

    it('drops flags whose category is implausibly long (garbage guard)', () => {
        const { byId } = buildNumberedWindow([{ username: 'bob', message: 'hey' }]);
        const { flags, dropped } = validateAnalysisResponse({
            summary: 'x', highlights: [],
            flags: [{ id: 1, category: 'x'.repeat(90), rule_violation: false, reason: 'r', evidence: 'hey', confidence: 0.5 }],
        }, byId);
        expect(flags).toHaveLength(0);
        expect(dropped).toHaveLength(1);
    });

    it('the analysis JSON schema declares the required fields', () => {
        const schema = analysisJsonSchema();
        expect(schema.name).toBe('chat_analysis');
        expect(schema.schema.required).toContain('flags');
    });
});

describe('chatAnalysis deterministic counting', () => {
    it('computes unique chatters, volume, top emotes and peak hour in code', () => {
        const msgs = [
            { user_id: 'u1', username: 'bob', message: 'a', emotes: JSON.stringify({ 25: ['0-0'] }), tmi_sent_ts: Date.UTC(2026, 0, 1, 4, 0, 0) },
            { user_id: 'u1', username: 'bob', message: 'b', emotes: JSON.stringify({ 25: ['0-0'], 26: ['0-0'] }), tmi_sent_ts: Date.UTC(2026, 0, 1, 4, 5, 0) },
            { user_id: 'u2', username: 'carol', message: 'c', emotes: null, tmi_sent_ts: Date.UTC(2026, 0, 1, 4, 10, 0) },
        ];
        const s = countWindowStats(msgs);
        expect(s.totalMessages).toBe(3);
        expect(s.uniqueChatters).toBe(2);
        expect(s.topChatters[0]).toMatchObject({ username: 'u1', count: 2 });
        expect(s.topEmotes[0]).toMatchObject({ emote: '25', count: 2 });
        expect(s.peakHour).toBe(4);
    });

    it('dayKey is the UTC calendar day', () => {
        expect(dayKey(Date.UTC(2026, 0, 5, 23, 59))).toBe('2026-01-05');
        expect(parseCategoryList('["a","b"]')).toEqual(['a', 'b']);
        expect(parseCategoryList('not json')).toEqual(DEFAULT_CATEGORIES);
    });
});
