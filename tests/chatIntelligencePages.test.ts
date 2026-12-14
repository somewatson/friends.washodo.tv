import * as ejs from 'ejs';
import * as path from 'path';

const viewsDir = path.join(__dirname, '../views');

function render(view: string, locals: any): Promise<string> {
    return ejs.renderFile(path.join(viewsDir, view), locals);
}

describe('chat-intelligence admin pages', () => {
    const base = { env: 'development', active: 'llm', pageTitle: 'Chat Intelligence | Washodo Ward' };

    it('renders admin/llm with endpoints + configs + requests', async () => {
        const html = await render('admin/llm.ejs', {
            ...base,
            configured: false,
            llmApiKeySet: false,
            endpointSuggestions: {
                primary: {
                    max_output_tokens: { value: 2048, note: 'analysis caps replies at 256' },
                    temperature: { value: 0.2, note: 'keeps classification factual' },
                    timeout_seconds: { value: 600, note: 'covers cold loads and busy windows' },
                },
                verifier: {
                    max_output_tokens: { value: 2048, note: 'short structured second opinions' },
                    temperature: { value: 0.2, note: 'deterministic judging' },
                    timeout_seconds: { value: 600, note: 'generous cap is free' },
                },
            },
            endpoints: [
                { name: 'primary', base_url: 'http://host/v1', model: 'qwen', api_key_env: 'LLM_API_KEY', max_output_tokens: 2048, temperature: 0.2, supports_images: 1, enabled: 1 },
            ],
            analysisSettings: {
                windowMinutes: 60,
                maxMessages: 150,
                categories: JSON.stringify(['on_topic', 'question_to_streamer']),
                emoteGlossary: '{"Pog":"hype moment"}',
                rulesText: 'Default crew rules',
            },
            healthLog: [
                { id: 1, endpoint: 'primary', ok: 1, detail: 'ok', ms: 12, kind: 'health', created_at: '2026-01-01T00:00:00.000Z' },
                { id: 2, endpoint: 'primary', ok: 1, detail: 'completion ok — 4 tok out', ms: 1403, kind: 'completion', prompt: 'You are a self-test.\n\nSay hello in the note field.', output: '{"note":"hi"}', created_at: '2026-01-01T00:00:10.000Z' },
                { id: 3, endpoint: 'primary', ok: 1, detail: 'qwen4-35b-a3b', ms: 4, kind: 'models', created_at: '2026-01-01T00:00:20.000Z' },
                { id: 4, endpoint: 'verifier', ok: 0, detail: 'ECONNREFUSED', ms: 3, kind: 'health', created_at: '2026-01-01T00:01:00.000Z' },
            ],
            latestChecks: { primary: { endpoint: 'primary', ok: 1, detail: 'ok', ms: 12 }, verifier: { endpoint: 'verifier', ok: 0, detail: 'ECONNREFUSED', ms: 3 } },
            chatbot: { connected: false, reason: 'Token refresh failed — anonymous' },
            runner: { connected: true, channelCount: 5 },
            errorsCount: 1,
            crawlWindowHours: 96,
            requests: [{ id: 1, endpoint: 'primary', channel: 'alice', prompt_tokens: 10, completion_tokens: 2, prompt_per_second: 1500, predicted_per_second: 48, duration_ms: 90, status: 'ok', error: null, created_at: '2026-01-01T00:00:00.000Z' }],
        });
        expect(html).toContain('Chat LLM');
        expect(html).toContain('primary');
        // Crawl clips button is the async-job variant with a window input.
        expect(html).toContain('data-crawl-clips="1"');
        expect(html).toContain('id="crawl-hours" value="96"');
        expect(html).toContain('id="crawl-progress" hidden');
        // Chatbot status banner + error-channel test button render.
        expect(html).toContain('Chatbot status');
        expect(html).toContain('Send test alert');
        expect(html).toContain('24/7 first-timer welcomes');
        // One global analysis-settings card (no per-channel table).
        expect(html).toContain('Analysis settings');
        expect(html).not.toContain('Per-channel analysis config');
        // Inline last-test pill + the persistent health/prompt-test log render.
        expect(html).toContain('endpoint-row');
        expect(html).toContain('Health &amp; test log');
        expect(html).toContain('ECONNREFUSED');
        // Prompt test capture + model list are inspectable in the log.
        expect(html).toContain('Inspect prompt &amp; output');
        expect(html).toContain('You are a self-test.');
        expect(html).toContain('qwen4-35b-a3b');
        // The Models button exists.
        expect(html).toContain('Models');
        // Role-aware hint spans + the updater script render without error.
        expect(html).toContain('data-hint-for="max_output_tokens"');
        expect(html).toContain('llm-endpoint-name');
        expect(html).toContain('Suggested (');
    });

    it('renders admin/llm in the fully-empty (never configured) state', async () => {
        const html = await render('admin/llm.ejs', {
            ...base, configured: false, llmApiKeySet: false, endpoints: [], requests: [], healthLog: [],
            analysisSettings: { windowMinutes: 60, maxMessages: 150, categories: '[]', emoteGlossary: '', rulesText: '' },
        });
        expect(html).toContain('LLM not configured');
        expect(html).toContain('No endpoints yet');
    });

    it('renders admin/recaps', async () => {
        const html = await render('admin/recaps.ejs', {
            env: 'development', active: 'recaps', pageTitle: 'Chat Recaps | Washodo Ward',
            recaps: [
                { channel: 'alice', summary: 'chat talked about RPGs', highlights: JSON.stringify(['big moment']), created_at: '2026-01-01T00:00:00.000Z', model: 'qwen' },
            ],
        });
        expect(html).toContain('chat talked about RPGs');
        expect(html).toContain('big moment');
    });

    it('renders admin/recaps empty', async () => {
        const html = await render('admin/recaps.ejs', { env: 'development', active: 'recaps', pageTitle: 'x', recaps: [] });
        expect(html).toContain('No recaps yet');
    });

    it('renders admin/moderation: separate Flags + Noteworthy sections with per-section filters', async () => {
        const filters = { verdict: 'pending', sort: 'newest', channel: '', search: '' };
        const html = await render('admin/moderation.ejs', {
            env: 'development', active: 'moderation', pageTitle: 'Moderation Queue | Washodo Ward',
            f: { ...filters }, n: { ...filters }, channels: ['alice'],
            flags: [
                { id: 1, channel: 'alice', username: 'bob', category: 'harassment', rule_violation: 1, evidence: 'bad line', message: 'bad line', reason: 'harassment', confidence: 0.95, verdict: 'pending', second_opinion: JSON.stringify({ endpoint: 'verifier', category: 'harassment', rule_violation: true, confidence: 0.8, reason: 'agree' }) },
            ],
            notables: [
                { id: 2, channel: 'dave', username: 'carol', category: 'off_topic', rule_violation: 0, message: 'funny bit', confidence: 0.4, verdict: 'pending' },
            ],
        });
        expect(html).toContain('🚩 Flags');
        expect(html).toContain('✨ Noteworthy Chats');
        expect(html).toContain('#1');
        expect(html).toContain('Verifier');
        expect(html).toContain('✨ #2');
        // Deep links to the per-flag detail view render on each row.
        expect(html).toContain('/warden/moderation/flag/1');
        expect(html).toContain('/warden/moderation/flag/2');
    });

    it('renders admin/flag-detail incl. chat context + verdict form + 404 state', async () => {
        const html = await render('admin/flag-detail.ejs', {
            env: 'development', active: 'moderation', pageTitle: 'Flag #3 | Washodo Ward', notable: false,
            flag: { id: 3, channel: 'alice', username: 'bob', category: 'harassment', rule_violation: 1, evidence: 'bad line', message: 'bad line', reason: 'harassment', confidence: 0.95, verdict: 'pending', msg_id: 'm3', created_at: '2026-01-01T00:00:00.000Z' },
            context: [
                { msg_id: 'm2', username: 'bob', channel: 'alice', message: 'before', tmi_sent_ts: 1735689600000 },
                { msg_id: 'm3', username: 'bob', channel: 'alice', message: 'the flagged line', tmi_sent_ts: 1735689660000 },
            ],
        });
        expect(html).toContain('🛡️ Flag #3');
        expect(html).toContain('this message');
        expect(html).toContain('the flagged line');
        expect(html).toContain('Update verdict');
        expect(html).toContain('/api/admin/llm/flags/3/verdict');

        const missing = await render('admin/flag-detail.ejs', { env: 'development', active: 'moderation', pageTitle: 'x', flag: null, context: [] });
        expect(missing).toContain('not found');
    });

    it('renders admin/clips with captions + tags + telemetry + chat/buttons', async () => {
        const html = await render('admin/clips.ejs', {
            env: 'development', active: 'clips', pageTitle: 'Clip Captions | Washodo Ward',
            clips: [
                { clip_id: 'c1', channel: 'alice', title: 'Banger', thumbnail: 'https://example.test/t.png', caption: 'hype moment',
                  description: 'the chat exploded when things went wild in game',
                  tags: JSON.stringify(['pog']), views: 120, creator: 'carol', clipped_at: '2026-01-01T00:00:00.000Z', spike_hour: 4,
                  caption_prompt: 'system\nuser', caption_output: '{"caption":"hype moment"}', caption_model: 'qwen4-35b-a3b', caption_images: 'poster frame + 2 sampled frames (35%, 70%)',
                  caption_tokens_in: 120, caption_tokens_out: 9, caption_prompt_per_s: 1500, caption_predicted_per_s: 37, caption_ms: 370,
                  caption_retries: 1 },
            ],
            clipsCount: 1,
            ffmpegOk: true,
            browserlessUrlSet: true,
            browserlessTokenSet: true,
            editors: {
                connected: true, login: 'wardo', missingScope: false, scopes: ['clips:edit'],
                editor: ['alice'], notEditor: ['bob'], unchecked: [], checkedAt: 1735689600000,
            },
            crawls: [
                { runId: 'cc_1', status: 'running', source: 'manual', hours: 48, totalChannels: 3, channelIndex: 2, currentChannel: 'alice', entries: 4, captions: 2, fallbackLatest: 0, errors: [], startedAt: 1735689600000, updatedAt: 1735689600000 },
                { runId: 'cc_0', status: 'done', source: 'cron', hours: 48, totalChannels: 3, channelIndex: 3, currentChannel: '', entries: 12, captions: 5, fallbackLatest: 1, errors: [], startedAt: 1735603200000, updatedAt: 1735603200000, detail: '12 new clip(s), 5 captioned (3 channel(s))' },
            ],
            clipsConnectUrl: 'https://id.twitch.tv/oauth2/authorize?client_id=x&scope=clips%3Aedit',
        });
        expect(html).toContain('hype moment');
        expect(html).toContain('the chat exploded when things went wild in game');
        expect(html).toContain('spike ~4:00');
        expect(html).toContain('poster frame + 2 sampled frames (35%, 70%)');
        expect(html).toContain('clips channel: 1 assigned');
        expect(html).toContain('ffmpeg ✔');
        expect(html).toContain('browserless URL ✔');
        expect(html).toContain('browserless token ✔');
        expect(html).toContain('Test browserless');
        expect(html).toContain('Send test post');
        expect(html).toContain('↻ re-caption #1');
        expect(html).toContain('Chat around the clip');
        expect(html).toContain('Inspect prompt &amp; output');
        expect(html).toContain('Re-caption');
        // The bulk button now routes to the "Caption missing" selection page
        // (with a count when known) instead of POSTing directly.
        expect(html).toContain('/warden/clips/caption-missing');
        expect(html).toContain('Caption missing');
        // The standalone frame-grab step + its log UI render on each card.
        expect(html).toContain('data-frames="c1"');
        expect(html).toContain('🖼 Grab frames');
        // The crawl queue card surfaces running + recent crawls.
        expect(html).toContain('Clip crawl queue');
        expect(html).toContain('cc_1');
        expect(html).toContain('1 via latest-clip fallback');
        // The official-download / editor card renders the probe result.
        expect(html).toContain('Clip-download access');
        expect(html).toContain('alice · ✏️ editor access');
        expect(html).toContain('bob · not an editor');
        expect(html).toContain('scopes: <code>clips:edit</code>');
    });

    it('renders admin/recaps with its re-run button', async () => {
        const html = await render('admin/recaps.ejs', {
            env: 'development', active: 'recaps', pageTitle: 'Chat Recaps | Washodo Ward',
            recaps: [{ channel: 'alice', summary: 'chat talked about RPGs', highlights: JSON.stringify(['big moment']), created_at: '2026-01-01T00:00:00.000Z', model: 'qwen' }],
        });
        expect(html).toContain('Re-run recap + rescan');
    });

    it('renders the caption-missing page: only uncaptioned clips + queue button', async () => {
        const clips = [
            { clipId: 'c1', title: 'Needs a caption', channel: 'alice', creator: 'carol', thumbnail: 'https://example.test/t.png', url: 'https://clips.twitch.tv/c1', views: 12, clippedAt: '2026-01-01T00:00:00.000Z' },
        ];
        const html = await render('admin/clips-caption-missing.ejs', {
            env: 'development', active: 'clips', pageTitle: 'Caption Missing Clips | Washodo Ward',
            backUrl: '/warden/clips',
            clips,
            clipsJson: JSON.stringify(clips).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026'),
            recent: [
                { runId: 'mc_1', status: 'done', requested: 2, done: 2, updated: 1, failed: 0, skipped: 1, startedAt: 1735689600000, currentClip: '' },
            ],
        });
        expect(html).toContain('Caption missing clips');
        expect(html).toContain('Needs a caption');
        expect(html).toContain('/api/admin/llm/clips/caption-missing/run');
        expect(html).toContain('Caption selected (');
        expect(html).toContain('Recent caption-missing runs');
        expect(html).toContain('Requested');
    });
});
