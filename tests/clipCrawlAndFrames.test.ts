import { ChatIntelligenceService } from '../src/services/chat.intelligence';
import { buildSystemPrompt, isFlagWorthy } from '../src/utils/chatAnalysis';

// Gate dismissal + chrome-hide tests deliberately use REAL settles (400–1800ms)
// so the fake page behaves like the live kind; give them room.
jest.setTimeout(60000);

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
            getClipTranscript: jest.fn(() => null),
            saveClipTranscript: jest.fn(),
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

    it('startVideoDownloadJob: no verified Copyparty → refused before any browser work', async () => {
        const prevUrl = process.env.BROWSERLESS_URL;
        const prevTok = process.env.BROWSERLESS_TOKEN;
        const prevPw = process.env.COPYPARTY_PASSWORD;
        delete process.env.BROWSERLESS_URL;
        delete process.env.BROWSERLESS_TOKEN;
        delete process.env.COPYPARTY_PASSWORD;
        try {
            const svc = new ChatIntelligenceService(makeStateRepo(), makeRepo(), {} as any, {} as any, {});
            // Downloads are gated on a configured + verified Copyparty; without it the
            // job is refused right away (no job, no browserless session).
            const out = await svc.startVideoDownloadJob('a1');
            expect(out.ok).toBe(false);
            expect(out.jobId).toBe('');
            expect(String(out.error || '')).toMatch(/[Cc]opyparty/);
        } finally {
            if (prevUrl !== undefined) process.env.BROWSERLESS_URL = prevUrl; else delete process.env.BROWSERLESS_URL;
            if (prevTok !== undefined) process.env.BROWSERLESS_TOKEN = prevTok; else delete process.env.BROWSERLESS_TOKEN;
            if (prevPw !== undefined) process.env.COPYPARTY_PASSWORD = prevPw; else delete process.env.COPYPARTY_PASSWORD;
        }
    });

    // --- Mature-content gate detection + dismissal (fake Playwright page) -----
    // The gate ("Just one second… / Start watching") overlays a real <video>,
    // so the frame grab must detect + click it before capturing, and REFUSE to
    // save frames when it can't be dismissed. These call the PRIVATE helpers
    // directly with a mocked page object that mimics the Playwright locator API
    // subset browserlessFrames uses (count/click/check/first + getByText/mouse).

    type FakeGate = {
        button: boolean;      // a "Start watching" button is rendered
        heading: boolean;     // "This content may not be appropriate" heading rendered
        title: boolean;       // "Just one second" heading rendered
        consent: boolean;     // a consent checkbox is rendered
        clickWorks: boolean;  // clicking the button removes the gate
        clicks: string[];
        checks: string[];
        moved: Array<{ x: number; y: number }>;
    };

    function fakeGatePage(g: Partial<FakeGate>): { page: any; state: FakeGate } {
        const state: FakeGate = {
            button: g.button ?? false,
            heading: g.heading ?? false,
            title: g.title ?? false,
            consent: g.consent ?? false,
            clickWorks: g.clickWorks ?? true,
            clicks: [],
            checks: [],
            moved: [],
        };
        const countFor = (sel: string): number => {
            if (sel.includes('Start watching')) return state.button ? 1 : 0;
            if (sel.includes('checkbox')) return state.consent ? 1 : 0;
            return 0;
        };
        const locator = (sel: string) => ({
            count: async () => countFor(sel),
            first: () => ({
                count: async () => countFor(sel),
                click: async () => {
                    state.clicks.push(sel);
                    if (sel.includes('Start watching') && state.clickWorks) {
                        state.button = false;           // gate dismissed
                        if (state.heading) state.heading = false;
                        if (state.title) state.title = false;
                    }
                },
                check: async () => {
                    state.checks.push(sel);
                },
            }),
            click: async () => { state.clicks.push(sel); },
            check: async () => { state.checks.push(sel); },
        });
        const page = {
            locator: (sel: string) => locator(sel),
            getByText: (text: string) => ({
                count: async () => {
                    if (String(text).includes('content may not be appropriate')) return state.heading ? 1 : 0;
                    if (String(text).includes('Just one second')) return state.title ? 1 : 0;
                    if (String(text).includes('Start watching')) return state.button ? 1 : 0;
                    return 0;
                },
                first: () => ({
                    count: async () => (String(text).includes('Start watching') ? (state.button ? 1 : 0) : 0),
                    click: async () => {
                        state.clicks.push(text);
                        if (String(text).includes('Start watching') && state.clickWorks) state.button = false;
                    },
                }),
            }),
            mouse: {
                move: async (x: number, y: number) => { state.moved.push({ x, y }); },
            },
            evaluate: async () => null,
        };
        return { page, state };
    }

    it('detectContentGate: true only when a gate marker renders', async () => {
        const svc = new ChatIntelligenceService(makeStateRepo(), makeRepo(), {} as any, {} as any, {});
        const noGate = fakeGatePage({});
        expect(await (svc as any).detectContentGate(noGate.page)).toBe(false);
        const withButton = fakeGatePage({ button: true });
        expect(await (svc as any).detectContentGate(withButton.page)).toBe(true);
        const withHeading = fakeGatePage({ heading: true });
        expect(await (svc as any).detectContentGate(withHeading.page)).toBe(true);
        const withTitle = fakeGatePage({ title: true });
        expect(await (svc as any).detectContentGate(withTitle.page)).toBe(true);
    });

    it('dismissContentGate: no gate → present=false, dismissed=true, no clicks', async () => {
        const svc = new ChatIntelligenceService(makeStateRepo(), makeRepo(), {} as any, {} as any, {});
        const { page, state } = fakeGatePage({});
        const out = await (svc as any).dismissContentGate(page, 'c1');
        expect(out).toEqual({ present: false, dismissed: true });
        expect(state.clicks).toHaveLength(0);
        expect(state.checks).toHaveLength(0);
    });

    it('dismissContentGate: gate present + clickable → ticks consent, clicks Start watching, dismissed', async () => {
        const svc = new ChatIntelligenceService(makeStateRepo(), makeRepo(), {} as any, {} as any, {});
        const { page, state } = fakeGatePage({ button: true, heading: true, consent: true, clickWorks: true });
        const out = await (svc as any).dismissContentGate(page, 'c1');
        expect(out.present).toBe(true);
        expect(out.dismissed).toBe(true);
        expect(state.clicks.length).toBeGreaterThanOrEqual(1);
        expect(state.clicks.join(' ')).toContain('Start watching');
        expect(state.checks.length).toBeGreaterThanOrEqual(1); // consent checkbox ticked
        // After dismissal, re-detection must be false (the button/heading are gone).
        expect(await (svc as any).detectContentGate(page)).toBe(false);
    });

    it('dismissContentGate: gate that will not dismiss → present=true, dismissed=false', async () => {
        const svc = new ChatIntelligenceService(makeStateRepo(), makeRepo(), {} as any, {} as any, {});
        const { page, state } = fakeGatePage({ button: true, clickWorks: false });
        const out = await (svc as any).dismissContentGate(page, 'c1');
        expect(out.present).toBe(true);
        expect(out.dismissed).toBe(false);
        expect(state.clicks.length).toBeGreaterThanOrEqual(1);
        expect(state.clickWorks).toBe(false); // gate still up
    });

    it('hidePlayerChrome: parks the mouse in a neutral corner + CSS mask, then yields', async () => {
        const svc = new ChatIntelligenceService(makeStateRepo(), makeRepo(), {} as any, {} as any, {});
        const { page, state } = fakeGatePage({});
        page.locator = (sel: string) => {
            if (sel === 'video') return { boundingBox: async () => ({ x: 100, y: 120, width: 800, height: 450 }) };
            return { count: async () => 0, first: () => ({ count: async () => 0, click: async () => {}, check: async () => {} }), click: async () => {}, check: async () => {} };
        };
        await (svc as any).hidePlayerChrome(page); // ~2s real sleep inside
        expect(state.moved.length).toBeGreaterThanOrEqual(1);
        expect(state.moved[0]).toEqual({ x: 1272, y: 24 }); // neutral corner, far from the player
        // A page with no video box behaves the same — the mouse park no longer
        // depends on the player's bounding box.
        const bare = fakeGatePage({});
        bare.page.locator = (sel: string) => (sel === 'video' ? { boundingBox: async () => null } : { count: async () => 0, first: () => ({ count: async () => 0, click: async () => {}, check: async () => {} }), click: async () => {}, check: async () => {} });
        await (svc as any).hidePlayerChrome(bare.page);
        expect(bare.state.moved[0]).toEqual({ x: 1272, y: 24 });
    });
});
