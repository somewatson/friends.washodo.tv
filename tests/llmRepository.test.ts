import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { LlmRepository, clipTagDisplay, clipTagKey } from '../src/repositories/llmRepository';
import { StreamerStateRepository } from '../src/streamerStateRepository';

const created: string[] = [];
let seq = 0;

afterAll(() => {
    process.env.DATABASE_PATH = './data/streamers.db';
    for (const f of created) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
});

async function freshRepos(): Promise<{ llm: LlmRepository, state: StreamerStateRepository }> {
    const p = path.join(os.tmpdir(), `llm-repo-test-${Date.now()}-${seq++}.db`);
    created.push(p);
    process.env.DATABASE_PATH = p;
    const llm = new LlmRepository();
    const state = new StreamerStateRepository();
    await llm.init();
    await state.init();
    return { llm, state };
}

describe('llm_endpoints', () => {
    it('round-trips endpoint engine, defaulting to llama.cpp', async () => {
        const { llm } = await freshRepos();
        llm.saveEndpoint({ name: 'primary', base_url: 'http://a/v1', model: 'qwen' });
        expect(llm.getEndpoint('primary')!.engine).toBe('llama.cpp');
        llm.saveEndpoint({ name: 'verifier', base_url: 'http://b:8000/v1', model: 'deepseek', engine: 'vllm' });
        expect(llm.getEndpoint('verifier')!.engine).toBe('vllm');
        llm.saveEndpoint({ name: 'verifier', base_url: 'http://b:8000/v1', model: 'deepseek', engine: 'nonsense' });
        expect(llm.getEndpoint('verifier')!.engine).toBe('llama.cpp'); // validated fallback
    });

    it('round-trips, honours enabled gate and removes', async () => {
        const { llm } = await freshRepos();
        llm.saveEndpoint({ name: 'primary', base_url: 'http://host/v1', model: 'qwen', api_key_env: 'LLM_API_KEY', supports_images: true });
        const row = llm.getEnabledEndpoint('primary')!;
        expect(row.model).toBe('qwen');
        expect(Number(row.supports_images)).toBe(1);
        expect(Number(row.enabled)).toBe(1);

        llm.setEndpointEnabled('primary', false);
        expect(llm.getEnabledEndpoint('primary')).toBeNull();
        expect(llm.getEndpoint('primary')).not.toBeNull();

        llm.removeEndpoint('primary');
        expect(llm.getEndpoint('primary')).toBeNull();
        expect(llm.getEndpoints()).toHaveLength(0);
    });

    it('upsert keeps settings when fields are omitted', async () => {
        const { llm } = await freshRepos();
        llm.saveEndpoint({ name: 'primary', base_url: 'http://a/v1' });
        llm.saveEndpoint({ name: 'primary', base_url: 'http://b/v1', temperature: 0.5 });
        const row = llm.getEndpoint('primary')!;
        expect(row.base_url).toBe('http://b/v1');
        expect(row.temperature).toBe(0.5);
        expect(Number(row.max_concurrency)).toBe(1); // default survived
    });
});

describe('chat_flags + recaps', () => {
    it('inserts, filters by verdict/channel, counts and sets verdicts', async () => {
        const { llm } = await freshRepos();
        llm.insertFlag({ channel: 'alice', msg_id: 'm1', username: 'bob', category: 'harassment', ruleViolation: true, evidence: 'you stink', message: 'you stink', confidence: 0.95 });
        llm.insertFlag({ channel: 'dave', username: 'carol', category: 'off_topic', ruleViolation: false, confidence: 0.4 });

        expect(llm.countFlags()).toBe(2);
        expect(llm.countFlags('pending')).toBe(2);

        const first = llm.listFlags({ limit: 10, verdict: 'pending' })[0]!;
        llm.setFlagVerdict(first.id, 'verified');
        expect(llm.countFlags('verified')).toBe(1);
        expect(llm.listFlags({ limit: 10, verdict: 'pending' })).toHaveLength(1);

        const review = llm.listFlags({ limit: 10, channel: 'dave' })[0]!;
        llm.setFlagVerdict(review.id, 'review', { endpoint: 'verifier', category: 'harassment', rule_violation: true, confidence: 0.8, reason: 'agreeing', created_at: 'now' });
        const withOpinion = llm.getFlag(review.id)!;
        expect(withOpinion.verdict).toBe('review');
        expect(JSON.parse(withOpinion.second_opinion!).category).toBe('harassment');
    });

    it('listFlags: kind (flags vs notable), whitelisted sorts, search, flagChannels', async () => {
        const { llm } = await freshRepos();
        llm.insertFlag({ channel: 'alice', msg_id: 'm1', username: 'bob', category: 'harassment', ruleViolation: true, evidence: 'you stink', message: 'you stink', confidence: 0.95 });
        llm.insertFlag({ channel: 'dave', username: 'carol', category: 'off_topic', ruleViolation: false, confidence: 0.4, reason: 'funny bit' });
        llm.insertFlag({ channel: 'dave', username: 'bob', category: 'self_promotion', ruleViolation: true, message: 'check my link', confidence: 0.7 });

        // Kind split drives the two moderation sections.
        expect(llm.listFlags({ kind: 'flags' })).toHaveLength(2);
        expect(llm.listFlags({ kind: 'notable' })).toHaveLength(1);

        // Whitelisted sort by confidence (highest first).
        const byConf = llm.listFlags({ kind: 'flags', sort: 'confidence' });
        expect(Number(byConf[0]!.confidence)).toBe(0.95);
        expect(Number(byConf[1]!.confidence)).toBe(0.7);

        // Search hits username / message / category.
        expect(llm.listFlags({ search: 'carol' })).toHaveLength(1);
        expect(llm.listFlags({ search: 'check my link' })).toHaveLength(1);
        expect(llm.listFlags({ search: 'self_promotion' })).toHaveLength(1);
        expect(llm.listFlags({ search: 'nope' })).toHaveLength(0);

        expect(llm.flagChannels()).toEqual(['alice', 'dave']);
    });

    it('chatContextAround returns ±radius neighbours around a flagged msg_id', async () => {
        const { llm, state } = await freshRepos();
        const base = Date.UTC(2026, 5, 1, 12, 0, 0);
        for (let i = 0; i < 7; i++) {
            state.insertChatMessage({ msg_id: `m${i}`, channel: 'alice', user_id: 'u1', username: 'bob', message: `line ${i}`, tmi_sent_ts: base + i * 60000 });
        }
        const ctx = llm.chatContextAround('alice', 'm3', 2);
        expect(ctx.map((m) => m.msg_id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
        // Unknown / aged-out message → empty, no throw.
        expect(llm.chatContextAround('alice', 'gone', 2)).toHaveLength(0);
        expect(llm.chatContextAround('alice', null, 2)).toHaveLength(0);
        expect(llm.chatContextAround('nobody', 'm1', 2)).toHaveLength(0);
    });

    it('stores and reads the latest recap per channel', async () => {
        const { llm } = await freshRepos();
        llm.insertRecap({ channel: 'alice', windowStart: 'a', windowEnd: 'b', summary: 'chat talked about RPGs', highlights: ['big moment'], model: 'qwen' });
        const recap = llm.getLatestRecap('alice')!;
        expect(recap.summary).toBe('chat talked about RPGs');
        expect(JSON.parse(recap.highlights!)).toEqual(['big moment']);
        expect(llm.getLatestRecap('nobody')).toBeNull();
        expect(llm.listRecaps({ limit: 10 })).toHaveLength(1);
    });
});

describe('clip_entries + chat reads', () => {
    it('upserts deduped clips and lists them newest-first', async () => {
        const { llm } = await freshRepos();
        llm.upsertClip({ clip_id: 'c1', channel: 'alice', title: 'Banger', views: 99, clippedAt: '2026-01-01T00:00:00Z' });
        llm.upsertClip({ clip_id: 'c1', channel: 'alice', title: 'Banger', views: 120, caption: 'wow' });
        llm.upsertClip({ clip_id: 'c2', channel: 'alice', title: 'Second', views: 2, clippedAt: '2026-01-02T00:00:00Z' });
        expect(llm.clipExists('c1')).toBe(true);
        expect(llm.getClip('c1')).not.toBeNull();
        expect(llm.getClip('nope')).toBeNull();
        const list = llm.listClips({ limit: 10 });
        expect(list).toHaveLength(2);
        expect(list[0]!.clip_id).toBe('c2'); // newest clipped_at first
        // view count + caption updated by the second upsert
        const c1 = list.find((c) => c.clip_id === 'c1');
        expect(c1!.views).toBe(120);
        expect(c1!.caption).toBe('wow');
    });

    it('sorts by views and comments, and withCounts adds comment counts', async () => {
        const { llm } = await freshRepos();
        llm.upsertClip({ clip_id: 'a', channel: 'alice', title: 'A', views: 5, clippedAt: '2026-01-01T00:00:00Z' });
        llm.upsertClip({ clip_id: 'b', channel: 'alice', title: 'B', views: 50, clippedAt: '2026-01-02T00:00:00Z' });
        llm.upsertClip({ clip_id: 'c', channel: 'bob', title: 'C', views: 1, clippedAt: '2026-01-03T00:00:00Z' });
        llm.addClipComment('b', 1, 'nice');
        llm.addClipComment('b', 1, 'again');
        llm.addClipComment('c', 1, 'ok'); // a has no comments

        expect(llm.listClips({ limit: 10, sort: 'views' }).map((r) => r.clip_id)).toEqual(['b', 'a', 'c']);
        expect(llm.listClips({ limit: 10, sort: 'comments' }).map((r) => r.clip_id)).toEqual(['b', 'c', 'a']);

        const withCounts = llm.listClips({ limit: 10, sort: 'comments', withCounts: true });
        expect(Number(withCounts.find((r) => r.clip_id === 'b')!.comment_count)).toBe(2);
        expect(Number(withCounts.find((r) => r.clip_id === 'c')!.comment_count)).toBe(1);
        expect(Number(withCounts.find((r) => r.clip_id === 'a')!.comment_count)).toBe(0);
        // Without withCounts no comment_count column is added.
        expect('comment_count' in llm.listClips({ limit: 1 })[0]).toBe(false);
    });

    it('visibility toggle gates the public filter; distinctTags + tag search work', async () => {
        const { llm } = await freshRepos();
        llm.upsertClip({ clip_id: 'a', channel: 'alice', title: 'A', views: 1, clippedAt: '2026-01-01T00:00:00Z', tags: ['funny', 'highlight'] });
        llm.upsertClip({ clip_id: 'b', channel: 'bob', title: 'B', views: 2, clippedAt: '2026-01-02T00:00:00Z', tags: ['funny'] });
        expect(llm.distinctTags().sort()).toEqual(['funny', 'highlight']);

        // Visible by default; hiding removes from the public list only.
        expect(llm.listClips({ limit: 10, visibleOnly: true }).map((r) => r.clip_id).sort()).toEqual(['a', 'b']);
        expect(llm.setClipPublicVisible('a', false)).toBe(true);
        expect(llm.listClips({ limit: 10, visibleOnly: true }).map((r) => r.clip_id)).toEqual(['b']);
        expect(llm.setClipPublicVisible('nope', false)).toBe(false);

        // Tag filter is an exact match; q search also hits tags.
        expect(llm.listClips({ limit: 10, tag: 'highlight' }).map((r) => r.clip_id)).toEqual(['a']);
        expect(llm.listClips({ limit: 10, tag: 'missing' })).toHaveLength(0);
        expect(llm.listClips({ limit: 10, q: 'funny' }).map((r) => r.clip_id).sort()).toEqual(['a', 'b']);
    });

    it('manual edits snapshot before/after and support one-click revert', async () => {
        const { llm } = await freshRepos();
        llm.upsertClip({ clip_id: 'a', channel: 'alice', title: 'Original', caption: 'first caption', clippedAt: '2026-01-01T00:00:00Z' });

        // Edit 1: title + tags (tags normalized: lowercase, trimmed, deduped).
        const v1 = llm.updateClipEditable('a', { title: 'Edited', tags: ['funny', ' highlight', 'FUNNY'] });
        expect(v1!.title).toBe('Edited');
        expect(JSON.parse(v1!.tags)).toEqual(['funny', 'highlight']);
        // Any manual edit marks the clip "hand reviewed" (the public badge).
        expect(Number(v1!.hand_reviewed)).toBe(1);
        llm.addClipEdit({
            clipId: 'a', editor: 'warden',
            before: { title: 'Original', caption: 'first caption', description: null, tags: null },
            after: { title: 'Edited', caption: 'first caption', description: null, tags: v1!.tags },
        });

        const edits = llm.listClipEdits('a');
        expect(edits).toHaveLength(1);
        const editId = Number(edits[0]!.id);
        const edit = llm.getClipEdit(editId);
        expect(edit!.title_before).toBe('Original');
        expect(edit!.clip_id).toBe('a');

        // Edit 2: new title + cleared caption ('' → null).
        const v2 = llm.updateClipEditable('a', { title: 'Edited again', caption: '' });
        expect(v2!.title).toBe('Edited again');
        expect(v2!.caption).toBeNull();
        llm.addClipEdit({
            clipId: 'a', editor: 'warden',
            before: { title: 'Edited', caption: 'first caption', description: null, tags: v1!.tags },
            after: { title: 'Edited again', caption: null, description: null, tags: v1!.tags },
        });
        expect(llm.listClipEdits('a')).toHaveLength(2);

        // Revert to the first edit's before-state (what the route does).
        const reverted = llm.updateClipEditable('a', {
            title: edit!.title_before, caption: edit!.caption_before, description: edit!.description_before,
            tags: edit!.tags_before ? JSON.parse(String(edit!.tags_before)) : null,
        });
        expect(reverted!.title).toBe('Original');
        expect(reverted!.caption).toBe('first caption');

        // Unknown clips → null (route 400s); undefined fields keep stored values.
        expect(llm.updateClipEditable('nope', { title: 'x' })).toBeNull();
        const kept = llm.updateClipEditable('a', { title: 'Only title' });
        expect(kept!.caption).toBe('first caption');

        // Sticky: an automatic caption-only re-caption must NOT un-mark a clip
        // the crew already reviewed (upsertClip never touches hand_reviewed).
        llm.upsertClip({ clip_id: 'a', channel: 'alice', caption: 'auto v2', captionRetries: 1 });
        expect(Number(llm.getClip('a')!.hand_reviewed)).toBe(1);
    });

    it('stores the full caption telemetry (prompt/output/model/stats/retries)', async () => {
        const { llm } = await freshRepos();
        llm.upsertClip({
            clip_id: 'c1', channel: 'alice', title: 'GTA VI', thumbnail: 'https://cdn.example/t1.jpg', views: 99, clippedAt: '2026-01-01T00:00:00Z',
            caption: 'the moment', description: 'chat blew up when the crew met up', captionPrompt: 'system…\nuser…', captionOutput: '{"caption":"the moment"}',
            captionModel: 'qwen4-35b-a3b', captionImages: 'poster frame + 2 sampled frames (35%, 70%)', captionTokensIn: 120, captionTokensOut: 9,
            captionPromptPerS: 1500, captionPredictedPerS: 37, captionMs: 370, captionRetries: 1,
        });
        const row = llm.getClip('c1')!;
        expect(row.caption_prompt).toContain('system');
        expect(row.caption_model).toBe('qwen4-35b-a3b');
        expect(Number(row.caption_retries)).toBe(1);
        expect(Number(row.caption_tokens_in)).toBe(120);
        expect(row.description).toBe('chat blew up when the crew met up');
        expect(row.caption_images).toBe('poster frame + 2 sampled frames (35%, 70%)');
        // A caption-only re-caption must NOT wipe the metadata (the bug that
        // made cards lose their thumbnail/title); description stays too.
        llm.upsertClip({ clip_id: 'c1', channel: 'alice', caption: 'v2', captionRetries: 2, captionMs: 400 });
        const again = llm.getClip('c1')!;
        expect(again.caption).toBe('v2');
        expect(Number(again.caption_retries)).toBe(2);
        expect(Number(again.caption_ms)).toBe(400);
        expect(again.title).toBe('GTA VI');
        expect(again.thumbnail).toBe('https://cdn.example/t1.jpg');
        expect(Number(again.views)).toBe(99);
        expect(again.description).toBe('chat blew up when the crew met up');
        // And an explicit metadata update still wins (COALESCE with real values).
        llm.upsertClip({ clip_id: 'c1', channel: 'alice', title: 'GTA VI v2', views: 120 });
        const healed = llm.getClip('c1')!;
        expect(healed.title).toBe('GTA VI v2');
        expect(Number(healed.views)).toBe(120);
    });

    it('reads messages between two timestamps and dedupes pending flags', async () => {
        const { llm, state } = await freshRepos();
        const base = Date.UTC(2026, 5, 1, 12, 0, 0);
        for (let i = 0; i < 4; i++) {
            state.insertChatMessage({ msg_id: `m${i}`, channel: 'alice', user_id: 'u1', username: 'bob', message: `hi ${i}`, tmi_sent_ts: base + i * 60000 });
        }
        const from = new Date(base).toISOString();
        const to = new Date(base + 2 * 60000).toISOString();
        const inWindow = llm.listMessagesBetween('alice', from, to, 10);
        expect(inWindow).toHaveLength(3); // m0..m2 (m3 is at the boundary +1m beyond)
        expect(String(inWindow[0]!.msg_id)).toBe('m2'); // newest-first

        expect(llm.flagExists('alice', 'm1', 'harassment')).toBe(false);
        llm.insertFlag({ channel: 'alice', msg_id: 'm1', category: 'harassment', ruleViolation: true, confidence: 0.9 });
        expect(llm.flagExists('alice', 'm1', 'harassment')).toBe(true);
        expect(llm.flagExists('alice', 'm1', 'on_topic')).toBe(false); // different category
    });

    it('excludeDeleted drops mod-removed rows from the window query only when asked', async () => {
        const { llm, state } = await freshRepos();
        const base = Date.UTC(2026, 5, 1, 12, 0, 0);
        for (let i = 0; i < 3; i++) {
            state.insertChatMessage({ msg_id: `d${i}`, channel: 'alice', user_id: 'u1', username: 'bob', message: `still ${i}`, tmi_sent_ts: base + i * 60000 });
        }
        const from = new Date(base).toISOString();
        const to = new Date(base + 3 * 60000).toISOString();
        // Default: mod-deleted rows still appear (analysis/caption reads).
        await state.markChatMessageDeleted('d1', 'alice');
        expect(llm.listMessagesBetween('alice', from, to, 10)).toHaveLength(3);
        // excludeDeleted (public clip/moment panels): the retired message drops.
        const live = llm.listMessagesBetween('alice', from, to, 10, { excludeDeleted: true });
        expect(live).toHaveLength(2);
        expect(live.some((m: any) => m.msg_id === 'd1')).toBe(false);
    });

    it('reads captured chat by window and counts bursts', async () => {
        const { llm, state } = await freshRepos();
        const base = Date.UTC(2026, 5, 1, 12, 0, 0);
        for (let i = 0; i < 5; i++) {
            state.insertChatMessage({
                msg_id: `w${i}`, channel: 'alice', user_id: 'u1', username: 'bob', message: `hello ${i}`,
                tmi_sent_ts: base + i * 60000,
            });
        }
        const since = new Date(base + 2 * 60000).toISOString();
        expect(llm.listMessagesSince('alice', since).length).toBeGreaterThanOrEqual(3);
        expect(llm.countMessagesBetween('alice', new Date(base).toISOString(), new Date(base + 2 * 60000).toISOString())).toBe(3);
        expect(llm.listMessagesSince('nobody', null)).toHaveLength(0);
    });

    it('logs LLM request telemetry incl. the error text', async () => {
        const { llm } = await freshRepos();
        llm.logLlmRequest({ endpoint: 'primary', channel: 'alice', status: 'ok', promptTokens: 10, completionTokens: 2, durationMs: 50 });
        llm.logLlmRequest({ endpoint: 'primary', channel: 'bob', status: 'error', error: 'ECONNREFUSED from 192.168.1.71:8090', durationMs: 8 });
        const rows = llm.listLlmRequests({ limit: 10, endpoint: 'primary' });
        expect(rows).toHaveLength(2);
        expect(rows[0]!.status).toBe('error');
        expect(rows[0]!.error).toContain('ECONNREFUSED');
        expect(rows[1]!.status).toBe('ok');
    });

    it('logs and lists endpoint health checks newest-first (health + prompt-test kinds)', async () => {
        const { llm } = await freshRepos();
        llm.logHealthCheck({ endpoint: 'primary', ok: true, detail: 'ok', ms: 12, kind: 'health' });
        llm.logHealthCheck({ endpoint: 'primary', ok: false, detail: 'ECONNREFUSED', ms: 3, kind: 'health' });
        llm.logHealthCheck({
            endpoint: 'primary', ok: true, detail: 'completion ok', ms: 90, kind: 'completion',
            prompt: 'You are a self-test.\n\nSay hello in the note field.',
            output: '{"note":"hi"}',
        });
        llm.logHealthCheck({ endpoint: 'verifier', ok: true, detail: 'ok', ms: 40 });
        const all = llm.listHealthChecks({ limit: 10 });
        expect(all).toHaveLength(4);
        expect(all[0]!.detail).toBe('ok'); // newest first (verifier, kind defaults health)
        expect(all[0]!.kind).toBe('health');
        const withKind = llm.listHealthChecks({ limit: 10, endpoint: 'primary' });
        expect(withKind).toHaveLength(3);
        const probe = withKind.find((h) => h.detail === 'completion ok')!;
        expect(probe.kind).toBe('completion');
        expect(probe.prompt).toContain('self-test');
        expect(probe.output).toContain('{"note":"hi"}');
    });
});

describe('clean window + spam batching', () => {
    it('excludes deleted, moderator, and exempt-bot messages from the analysis window', async () => {
        const { llm, state } = await freshRepos();
        const base = Date.UTC(2026, 5, 1, 12, 0, 0);
        state.insertChatMessage({ msg_id: 'keep1', channel: 'alice', user_id: 'u1', username: 'bob', message: 'hi', tmi_sent_ts: base });
        state.insertChatMessage({ msg_id: 'mod1', channel: 'alice', user_id: 'u2', username: 'erin', message: 'mod note', tmi_sent_ts: base + 60000, moderator: true });
        state.insertChatMessage({ msg_id: 'bot1', channel: 'alice', user_id: 'u3', username: 'Nightbot', message: '!uptime response', tmi_sent_ts: base + 120000 });
        state.insertChatMessage({ msg_id: 'del1', channel: 'alice', user_id: 'u4', username: 'spammer', message: 'win a gift', tmi_sent_ts: base + 180000 });
        await state.markChatMessageDeleted('del1', 'alice');

        const clean = llm.listMessagesSince('alice', null, 50, { excludedUsernames: ['nightbot'] });
        expect(clean.map((m) => m.msg_id)).toEqual(['keep1']);

        // Turning the exclusions off reveals everything again (raw read).
        const raw = llm.listMessagesSince('alice', null, 50, {
            excludeDeleted: false, excludeMods: false, excludedUsernames: [],
        });
        expect(raw).toHaveLength(4);
        expect(state.isMessageDeleted('del1')).toBe(true);
        expect(state.isMessageDeleted('keep1')).toBe(false);
    });

    it('retires a whole user when a ban/timeout purges their chat', async () => {
        const { llm, state } = await freshRepos();
        const base = Date.UTC(2026, 5, 1, 12, 0, 0);
        for (let i = 0; i < 3; i++) {
            state.insertChatMessage({ msg_id: `s${i}`, channel: 'alice', user_id: '999', username: 'spammer', message: `spam ${i}`, tmi_sent_ts: base + i * 60000 });
        }
        state.insertChatMessage({ msg_id: 's-k', channel: 'alice', user_id: '1', username: 'bob', message: 'hi', tmi_sent_ts: base + 999 * 60000 });
        const n = await state.markUserMessagesDeleted('alice', '999', 'spammer');
        expect(n).toBe(3);
        expect(llm.listMessagesSince('alice', null, 50)).toHaveLength(1); // only bob survives
    });

    it('selects, counts, and batch-marks pending spam flags (dedupe via batched)', async () => {
        const { llm } = await freshRepos();
        llm.insertFlag({ channel: 'alice', msg_id: 'm1', username: 'x', category: 'spam_or_scam', ruleViolation: true, confidence: 0.9 });
        llm.insertFlag({ channel: 'alice', msg_id: 'm2', username: 'y', category: 'spam_or_scam', ruleViolation: true, confidence: 0.7 });
        llm.insertFlag({ channel: 'alice', msg_id: 'm3', username: 'z', category: 'harassment', ruleViolation: true, confidence: 0.8 });
        llm.insertFlag({ channel: 'bob', msg_id: 'm4', username: 'w', category: 'spam_or_scam', ruleViolation: true, confidence: 0.95 });

        expect(llm.countPendingBatchFlags('alice', ['spam_or_scam'])).toBe(2);
        const pending = llm.listPendingBatchFlags({ limit: 10, categories: ['spam_or_scam'] });
        expect(pending).toHaveLength(3); // alice×2 + bob×1 (harassment excluded)

        const aliceIds = pending.filter((f) => f.channel === 'alice').map((f) => Number(f.id));
        llm.markFlagsBatched(aliceIds, { server_url: 'http://mm', channel_id: 'c', post_id: 'p' });
        const again = llm.listPendingBatchFlags({ limit: 10, categories: ['spam_or_scam'] });
        expect(again).toHaveLength(1); // alice fully batched → only bob remains
        expect(again[0]!.channel).toBe('bob');
        expect(llm.countPendingBatchFlags('alice', ['spam_or_scam'])).toBe(0);
        const flagged = llm.getFlag(aliceIds[0])!;
        expect(Number(flagged.batched)).toBe(1);
        expect(String(flagged.mm_post)).toContain('"post_id":"p"');
    });
});

describe('similar-tag merging', () => {
    it('folds plurals, roman numerals and case into one merge key', () => {
        expect(clipTagKey('reaction')).toBe(clipTagKey('reactions'));
        expect(clipTagKey('GTA VI')).toBe(clipTagKey('GTA6'));
        expect(clipTagKey('GTA VI')).toBe('gta6');
        expect(clipTagDisplay('GTA VI')).toBe('gta 6');
        expect(clipTagDisplay('Reactions!')).toBe('reaction');
        expect(clipTagDisplay('parties')).toBe('party');
        expect(clipTagDisplay('Classroom')).toBe('classroom'); // 'ss' survives
        expect(clipTagDisplay('')).toBe('');
    });

    it('merges similar tags across writes, dedupes within a clip, lists canonically', async () => {
        const { llm } = await freshRepos();
        llm.upsertClip({ clip_id: 'a', channel: 'alice', title: 'A', tags: ['Reaction', 'GTA VI', 'funny'] });
        llm.upsertClip({ clip_id: 'b', channel: 'bob', title: 'B', tags: ['reactions', 'GTA6'] });
        llm.upsertClip({ clip_id: 'c', channel: 'alice', title: 'C', tags: ['REACTION', 'FUNNY'] });

        expect(JSON.parse(llm.getClip('a')!.tags)).toEqual(['reaction', 'gta 6', 'funny']);
        expect(JSON.parse(llm.getClip('b')!.tags)).toEqual(['reaction', 'gta 6']);
        expect(JSON.parse(llm.getClip('c')!.tags)).toEqual(['reaction', 'funny']);
        expect(llm.distinctTags()).toEqual(['funny', 'gta 6', 'reaction']);
    });

    it('merge-aware tag filter matches every spelling of a key', async () => {
        const { llm } = await freshRepos();
        llm.upsertClip({ clip_id: 'a', channel: 'alice', title: 'A', tags: ['gta 6'] });
        llm.upsertClip({ clip_id: 'b', channel: 'bob', title: 'B', tags: ['reaction'] });
        expect(llm.listClips({ limit: 10, tag: 'GTA6' }).map((r) => r.clip_id)).toEqual(['a']);
        expect(llm.listClips({ limit: 10, tag: 'gta vi' }).map((r) => r.clip_id)).toEqual(['a']);
        expect(llm.listClips({ limit: 10, tag: 'reactions' }).map((r) => r.clip_id)).toEqual(['b']);
    });

    it('syncTagRegistry backfills pre-existing legacy rows and is idempotent', async () => {
        const { llm } = await freshRepos();
        const db = new DatabaseSync(String(process.env.DATABASE_PATH));
        // Legacy data uses both spellings of each pair (like a live DB would).
        db.prepare("INSERT INTO clip_entries (clip_id, channel, tags, created_at) VALUES (?, ?, ?, ?)")
            .run('old1', 'alice', JSON.stringify(['reactions', 'gta vi']), new Date().toISOString());
        db.prepare("INSERT INTO clip_entries (clip_id, channel, tags, created_at) VALUES (?, ?, ?, ?)")
            .run('old2', 'bob', JSON.stringify(['GTA6']), new Date().toISOString());
        db.close();

        const first = llm.syncTagRegistry();
        expect(first.updated).toBe(2);
        expect(JSON.parse(llm.getClip('old1')!.tags)).toEqual(['reaction', 'gta 6']);
        expect(JSON.parse(llm.getClip('old2')!.tags)).toEqual(['gta 6']);
        expect(llm.distinctTags()).toEqual(['gta 6', 'reaction']);
        expect(llm.syncTagRegistry().updated).toBe(0); // idempotent
    });
});
