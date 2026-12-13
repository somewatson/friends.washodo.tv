import { ChatIntelligenceService } from '../src/services/chat.intelligence';
import { buildSystemPrompt, isFlagWorthy } from '../src/utils/chatAnalysis';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('clip crawl + frame-grab jobs', () => {
    function makeStateRepo(settings: Record<string, string> = {}) {
        const store = new Map<string, string>(Object.entries(settings));
        return {
            getStreamers: jest.fn(async () => [
                { username: 'alice', platform: 'twitch', is_active: 1, show_on_page: 1 },
                { username: 'youtuber', platform: 'youtube', is_active: 1, show_on_page: 1 }, // must be filtered out
            ]),
            getBotSetting: jest.fn(async (key: string) => (store.has(key) ? { value: store.get(key) } : null)),
            setBotSetting: jest.fn(async (key: string, value: string) => { store.set(key, value); return true; }),
        } as any;
    }

    function makeRepo(upsert = jest.fn()) {
        return {
            clipExists: jest.fn(() => false),
            upsertClip: upsert,
            getClip: jest.fn((id: string) => ({
                clip_id: id, channel: '', title: null, url: '', thumbnail: null, creator: null,
                clipped_at: '2026-01-01T00:00:00.000Z',
            })),
            listClips: jest.fn(() => []),
        } as any;
    }

    function makeTwitch(clips: (bid: any, opts: any) => any[]) {
        return {
            getUsers: jest.fn(async () => [{ login: 'alice', id: '1' }]),
            getClips: jest.fn(async (bid: any, opts: any) => clips(bid, opts)),
        } as any;
    }

    it('runClipCrawl: in-window miss falls back to the MOST RECENT clip', async () => {
        const optsLog: any[] = [];
        const twitch = makeTwitch((_bid, opts) => {
            optsLog.push(opts);
            if (opts.startedAt) return [];
            // Deliberately NOT chronological in the response: the newest clip is
            // second in the list — the fallback must pick it by created_at.
            return [
                { id: 'c-old', title: 'Old gem', url: 'https://clips.twitch.tv/old', thumbnail_url: null, creator_name: 'alice', view_count: 5, created_at: '2025-01-01T00:00:00.000Z' },
                { id: 'c-new', title: 'New moment', url: 'https://clips.twitch.tv/new', thumbnail_url: null, creator_name: 'alice', view_count: 9, created_at: '2026-11-20T00:00:00.000Z' },
            ];
        });
        const upsert = jest.fn();
        const state = makeStateRepo();
        const svc = new ChatIntelligenceService(state, makeRepo(upsert), {} as any, {} as any, twitch);
        const progress: any[] = [];
        const out = await svc.runClipCrawl({ hours: 48, perChannel: 10, captions: false, onProgress: (p) => progress.push(p) });

        expect(twitch.getClips).toHaveBeenCalledTimes(2); // windowed then fallback
        expect(optsLog[1].startedAt).toBeUndefined();
        // The fallback pulls a real batch so it can sort for the newest.
        expect(optsLog[1].first).toBe(50);
        expect(out.fallbackLatest).toBe(1);
        expect(out.entries).toBe(1);
        expect(out.channels).toBe(1); // the youtube row is not eligible
        expect(upsert.mock.calls[0][0].clip_id).toBe('c-new');
        expect(upsert.mock.calls[0][0].channel).toBe('alice');
        // An explicit window is persisted so the cron uses the same one.
        expect(state.setBotSetting).toHaveBeenCalledWith('clip_crawl_window_hours', '48');
        expect(progress.some((p) => p.channelIndex === 1)).toBe(true);
    });

    it('runClipCrawl: stored clip_crawl_window_hours drives started_at', async () => {
        const twitch = makeTwitch((_bid, opts) => (opts.startedAt ? [] : []));
        const state = makeStateRepo({ clip_crawl_window_hours: '720' }); // 30 days
        const svc = new ChatIntelligenceService(state, makeRepo(), {} as any, {} as any, twitch);
        await svc.runClipCrawl({ perChannel: 5, captions: false });

        const windowed = (twitch.getClips as jest.Mock).mock.calls[0][1];
        const since = new Date(windowed.startedAt).getTime();
        expect(Date.now() - since).toBeGreaterThan(719 * 3600 * 1000);
        expect(Date.now() - since).toBeLessThan(721 * 3600 * 1000);
    });

    it('startClipCrawlJob: returns a jobId that polls to done with a detail line', async () => {
        const twitch = makeTwitch(() => []);
        const svc = new ChatIntelligenceService(makeStateRepo(), makeRepo(), {} as any, {} as any, twitch);
        const { ok, jobId } = await svc.startClipCrawlJob({ captions: false });
        expect(ok).toBe(true);
        expect(jobId).toMatch(/^cc_/);

        let job: any = null;
        for (let i = 0; i < 50 && (!job || job.status === 'running'); i += 1) {
            job = svc.getJob(jobId);
            await sleep(10);
        }
        expect(job).not.toBeNull();
        expect(job!.status).toBe('done');
        expect(job!.detail).toContain('channel(s)');
        // The job shows up in the surfaced crawl queue, newest first.
        const listed = svc.recentCrawls();
        expect(listed.length).toBeGreaterThan(0);
        expect(listed[0].runId).toBe(jobId);
        expect(listed[0].source).toBe('manual');
    });

    it('startFramesJob: logs every attempted path + outcome, persists nothing', async () => {
        const prevUrl = process.env.BROWSERLESS_URL;
        const prevTok = process.env.BROWSERLESS_TOKEN;
        delete process.env.BROWSERLESS_URL;
        delete process.env.BROWSERLESS_TOKEN;
        try {
            const svc = new ChatIntelligenceService(makeStateRepo(), makeRepo(), {} as any, {} as any, {});
            const { ok, jobId } = await svc.startFramesJob('c1');
            expect(ok).toBe(true);
            expect(jobId).toMatch(/^fr_/);

            let job: any = null;
            for (let i = 0; i < 50 && (!job || job.status === 'running'); i += 1) {
                job = svc.getJob(jobId);
                await sleep(10);
            }
            expect(job).not.toBeNull();
            expect(job!.status).toBe('done');
            expect(job!.summary).toContain('frame sampling failed');

            const steps = (job!.log || []).map((l: any) => l.step);
            expect(steps).toContain('browserless frames');
            expect(steps).not.toContain('direct download + ffmpeg'); // download path dropped
            const bl = (job!.log || []).find((l: any) => l.step === 'browserless frames');
            expect(bl && bl.ok).toBe(false);
            expect(bl && bl.detail).toContain('not configured');
        } finally {
            if (prevUrl !== undefined) process.env.BROWSERLESS_URL = prevUrl; else delete process.env.BROWSERLESS_URL;
            if (prevTok !== undefined) process.env.BROWSERLESS_TOKEN = prevTok; else delete process.env.BROWSERLESS_TOKEN;
        }
    });

    it('refreshEditorStatus: marks editor channels from the clips:edit probe', async () => {
        const state = makeStateRepo({
            twitch_clips_token: JSON.stringify({ access_token: 'at', refresh_token: 'rt', expires_at: Date.now() + 3600000, scopes: ['clips:edit'], login: 'wardo' }),
        });
        // Both probed channels must be eligible (tracked + active + shown).
        state.getStreamers = jest.fn(async () => [
            { username: 'alice', platform: 'twitch', is_active: 1, show_on_page: 1 },
            { username: 'bob', platform: 'twitch', is_active: 1, show_on_page: 1 },
        ]);
        const twitch = {
            setClipsCredential: jest.fn(),
            clearClipsCredential: jest.fn(),
            validateClipsToken: jest.fn(async () => ({ ok: true, login: 'wardo', scopes: ['clips:edit'] })),
            getUsers: jest.fn(async () => [{ login: 'alice', id: '1' }, { login: 'bob', id: '2' }]),
            getClipDownload: jest.fn(async (bid: string) => (bid === '1' ? 'https://signed.url/x.mp4' : null)),
        } as any;
        const repo = makeRepo();
        repo.listClips = jest.fn(() => [
            { clip_id: 'a1', channel: 'alice', clipped_at: '2026-01-02T00:00:00.000Z' },
            { clip_id: 'b1', channel: 'bob', clipped_at: '2026-01-03T00:00:00.000Z' },
        ]);
        const svc = new ChatIntelligenceService(state, repo, {} as any, {} as any, twitch);

        const out = await svc.refreshEditorStatus();
        expect(out.connected).toBe(true);
        expect(out.missingScope).toBe(false);
        expect(out.editor).toEqual(['alice']);
        expect(out.notEditor).toEqual(['bob']);
        // The probe used each channel's newest local clip id.
        expect(twitch.getClipDownload).toHaveBeenCalledWith('1', 'a1');
        expect(twitch.getClipDownload).toHaveBeenCalledWith('2', 'b1');
    });

    it('updateFlagVerdict: persists verdict+reason and replies into the flag thread', async () => {
        const flags: any[] = [{ id: 7, channel: 'alice', rule_violation: 1, verdict: 'pending', mm_post: JSON.stringify({ server_url: 'https://a.example', channel_id: 'on', post_id: 'p7' }) }];
        const repo = makeRepo();
        repo.getFlag = jest.fn((id: number) => flags.find((f) => f.id === id) || null);
        repo.setFlagReview = jest.fn();
        const notifier = { postThreadReply: jest.fn(async () => true) } as any;
        const svc = new ChatIntelligenceService(makeStateRepo(), repo, {} as any, notifier, {} as any);

        const out = await svc.updateFlagVerdict(7, 'verified', 'he meant it as a joke', 'bob');
        expect(out.ok).toBe(true);
        expect(repo.setFlagReview).toHaveBeenCalledWith(7, 'verified', 'he meant it as a joke', 'bob');
        expect(notifier.postThreadReply).toHaveBeenCalledWith(
            { server_url: 'https://a.example', channel_id: 'on', post_id: 'p7' },
            expect.stringContaining('marked **verified**'),
        );

        // An unknown verdict is rejected before touching the DB.
        const bad = await svc.updateFlagVerdict(7, 'nope', null, 'bob');
        expect(bad.ok).toBe(false);
    });

    it('updateFlagVerdict: a NOTABLE chat gets positive "Notable" wording', async () => {
        const flags: any[] = [{ id: 9, channel: 'alice', rule_violation: 0, verdict: 'pending', mm_post: JSON.stringify({ server_url: 'https://a.example', channel_id: 'on', post_id: 'p9' }) }];
        const repo = makeRepo();
        repo.getFlag = jest.fn((id: number) => flags.find((f) => f.id === id) || null);
        repo.setFlagReview = jest.fn();
        const notifier = { postThreadReply: jest.fn(async () => true) } as any;
        const svc = new ChatIntelligenceService(makeStateRepo(), repo, {} as any, notifier, {} as any);

        const out = await svc.updateFlagVerdict(9, 'verified', null, 'bob');
        expect(out.ok).toBe(true);
        expect(notifier.postThreadReply).toHaveBeenCalledWith(
            { server_url: 'https://a.example', channel_id: 'on', post_id: 'p9' },
            expect.stringContaining('✨ Notable #9 marked **verified**'),
        );
    });

    it('recap prompt never highlights a small/single-viewer chat', () => {
        const p = buildSystemPrompt('alice', {
            rules_text: 'rules',
            categories: JSON.stringify(['on_topic']),
            emote_glossary: null,
        });
        expect(p).toContain('Never comment on viewer count');
        expect(p).toContain('talking WITH the streamer');
        expect(p).toContain('Never describe anyone as chatting alone');
    });

    it('recap prompt bans flagging questions, and isFlagWorthy enforces it', () => {
        const p = buildSystemPrompt('alice', {
            rules_text: 'rules',
            categories: JSON.stringify(['on_topic', 'question_to_streamer']),
            emote_glossary: null,
        });
        expect(p).toContain('NEVER flag question_to_streamer');

        // Questions dropped by default; other categories stay flag-worthy.
        expect(isFlagWorthy('question_to_streamer', ['question_to_streamer'])).toBe(false);
        expect(isFlagWorthy('harassment', ['question_to_streamer'])).toBe(true);
        expect(isFlagWorthy('self_promotion')).toBe(true); // default no non-flag list
        // An empty/custom override can re-enable questions later if a crew wants them.
        expect(isFlagWorthy('question_to_streamer', [])).toBe(true);
    });

    it('getSavedClipVideo: missing clip probes cleanly (exists:false)', () => {
        // Pure fs probe — a clip we never downloaded must never throw or fake a file.
        const svc = new ChatIntelligenceService(makeStateRepo(), makeRepo(), {} as any, {} as any, {});
        const v = svc.getSavedClipVideo('never-downloaded-abc');
        expect(v.exists).toBe(false);
        expect(v.bytes).toBe(0);
        expect(v.name).toBe('never-downloaded-abc.mp4');
    });

    it('startVideoDownloadJob: no browserless → job errors with a discover note', async () => {
        const prevUrl = process.env.BROWSERLESS_URL;
        const prevTok = process.env.BROWSERLESS_TOKEN;
        delete process.env.BROWSERLESS_URL;
        delete process.env.BROWSERLESS_TOKEN;
        try {
            const svc = new ChatIntelligenceService(makeStateRepo(), makeRepo(), {} as any, {} as any, {});
            const out = await svc.startVideoDownloadJob('a1');
            expect(out.ok).toBe(true);
            expect(out.jobId).toMatch(/^dl_/);

            let job: any = null;
            for (let i = 0; i < 50 && (!job || job.status === 'running'); i += 1) {
                job = svc.getJob(out.jobId);
                await sleep(10);
            }
            expect(job).not.toBeNull();
            expect(job!.status).toBe('error');
            expect(job!.stage).toBe('discover');
            expect(String(job!.error || '')).toContain('not configured');
            const step = (job!.log || []).find((l: any) => l.step === 'discover');
            expect(step && step.ok).toBe(false);
        } finally {
            if (prevUrl !== undefined) process.env.BROWSERLESS_URL = prevUrl; else delete process.env.BROWSERLESS_URL;
            if (prevTok !== undefined) process.env.BROWSERLESS_TOKEN = prevTok; else delete process.env.BROWSERLESS_TOKEN;
        }
    });
});
