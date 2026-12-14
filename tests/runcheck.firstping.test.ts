import { WashodoWardApp } from '../src/index';

// `src/index` pulls in push.service → the `web-push` package, which ships ESM
// and cannot be require()'d by this CJS jest setup. The push fan-out is not
// under test here, so replace it with a stub (jest hoists this above imports).
jest.mock('web-push', () => ({
    setVapidDetails: jest.fn(),
    generateVAPIDKeys: jest.fn(),
    sendNotification: jest.fn(),
    getVapidHeaders: jest.fn(),
    encrypt: jest.fn(),
}));


// WashodoWardApp.runCheck drives the whole status cycle. Every dependency is
// stubbed so the tests focus on the go-live decision that regressed: a fresh
// go-live (or a streamer whose batch-flush never recorded) must get a proper
// "is now LIVE!" ping, while the grouped "still live" recap stays a recurring
// REMINDER — it must never be a streamer's first ping.

const STREAM = {
    user_login: 'omegamixed',
    displayName: 'omegamixed',
    title: 'Secwet early morning osu training session',
    thumbnail_url: '',
    profile_image_url: '',
    user_id: '123',
    started_at: new Date().toISOString(),
    game_name: 'osu!',
    viewer_count: 3,
    id: 'stream-123',
};

interface Harness {
    app: any;
    repo: any;
    twitch: any;
    stateManager: any;
    mm: any;
    dc: any;
    chat: any;
    batch: any;
}

function build(opts: {
    previouslyLive?: boolean;
    notified?: string[];
    batchEnabled?: boolean;
    pending?: boolean;
    category?: string | null;
    streamStartedAt?: string;
} = {}): Harness {
    const {
        previouslyLive = false,
        notified = [],
        batchEnabled = true,
        pending = false,
        category = null,
        streamStartedAt = new Date().toISOString(),
    } = opts;

    const repo = {
        getStreamers: jest.fn().mockResolvedValue([{ username: 'omegamixed', platform: 'twitch', category, notify_enabled: 1 }]),
        getAnnouncements: jest.fn().mockResolvedValue([]),
        // Only an explicit '0' disables batching; null = default (enabled).
        // NOTE: getBotSetting returns row-shaped { value } objects.
        getBotSetting: jest.fn(async (key: string) => (key === 'live_batch_enabled' && !batchEnabled ? { value: '0' } : null)),
        getNotifiedUsernames: jest.fn(async () => notified.map((u: string) => u.toLowerCase())),
    };
    const twitch = { getStreamStatus: jest.fn().mockResolvedValue([{ ...STREAM, started_at: streamStartedAt }]) };
    const stateManager = {
        isLive: jest.fn().mockResolvedValue(previouslyLive),
        setLive: jest.fn().mockResolvedValue(undefined),
        setLastNotificationTime: jest.fn().mockResolvedValue(undefined),
    };
    const mm = { notify: jest.fn().mockResolvedValue(undefined), remindStillLive: jest.fn().mockResolvedValue(undefined), remind247: jest.fn().mockResolvedValue(undefined) };
    const dc = { notify: jest.fn().mockResolvedValue(undefined), remindStillLive: jest.fn().mockResolvedValue(undefined), remind247: jest.fn().mockResolvedValue(undefined) };
    const chat = { sendMessage: jest.fn().mockResolvedValue(true) };
    const batch = {
        isPending: jest.fn(() => pending),
        enqueue: jest.fn().mockResolvedValue(undefined),
    };
    const app = new WashodoWardApp() as any;
    return { app, repo, twitch, stateManager, mm, dc, chat, batch };
}

async function run(h: Harness) {
    await h.app.runCheck(h.twitch, h.mm, h.dc, h.chat, h.stateManager, h.repo, undefined, undefined, undefined, h.batch);
}

describe('runCheck — first ping vs "still live" recap', () => {
    it('batching off + fresh go-live → instant "now LIVE!" pings, no recap, no enqueue', async () => {
        const h = build({ batchEnabled: false });
        await run(h);

        expect(h.mm.notify).toHaveBeenCalledWith(expect.objectContaining({ user_login: 'omegamixed' }), false, '', 'TWITCH_LIVE', null, 0);
        expect(h.dc.notify).toHaveBeenCalledWith(expect.objectContaining({ user_login: 'omegamixed' }), false, '', 'TWITCH_LIVE', null, 0);
        expect(h.batch.enqueue).not.toHaveBeenCalled();
        expect(h.mm.remindStillLive).not.toHaveBeenCalled();
        expect(h.dc.remindStillLive).not.toHaveBeenCalled();
        expect(h.chat.sendMessage).toHaveBeenCalled(); // one hello, never "still live"
    });

    it('batching off + already live + already notified → only the grouped recap (a reminder)', async () => {
        const h = build({ previouslyLive: true, notified: ['omegamixed'], batchEnabled: false });
        await run(h);

        expect(h.mm.notify).not.toHaveBeenCalled();
        expect(h.dc.notify).not.toHaveBeenCalled();
        expect(h.mm.remindStillLive).toHaveBeenCalledTimes(1);
        expect(h.dc.remindStillLive).toHaveBeenCalledTimes(1);
        const candidates = h.mm.remindStillLive.mock.calls[0][0];
        expect(candidates).toEqual([expect.objectContaining({ user_login: 'omegamixed' })]);
        expect(h.chat.sendMessage).not.toHaveBeenCalled(); // hello only on go-live
    });

    it('batching on + pending flush → no pings, no recap (the roundup is the ping)', async () => {
        const h = build({ previouslyLive: false, pending: true });
        await run(h);

        expect(h.batch.enqueue).toHaveBeenCalled();
        expect(h.mm.notify).not.toHaveBeenCalled();
        expect(h.dc.notify).not.toHaveBeenCalled();
        expect(h.mm.remindStillLive).not.toHaveBeenCalled();
        expect(h.dc.remindStillLive).not.toHaveBeenCalled();
    });

    it('batching on + unrecorded streamer (flush missed its record) → instant ping, never a recap', async () => {
        const h = build({ previouslyLive: true, notified: [], batchEnabled: true, pending: false });
        await run(h);

        expect(h.mm.notify).toHaveBeenCalledWith(expect.objectContaining({ user_login: 'omegamixed' }), false, '', 'TWITCH_LIVE', null, 0);
        expect(h.dc.notify).toHaveBeenCalledWith(expect.objectContaining({ user_login: 'omegamixed' }), false, '', 'TWITCH_LIVE', null, 0);
        expect(h.mm.remindStillLive).not.toHaveBeenCalled();
        expect(h.dc.remindStillLive).not.toHaveBeenCalled();
    });

    it('recorded streamer with a stale record rides the recap, never an instant ping', async () => {
        const h = build({ previouslyLive: true, notified: ['omegamixed'], batchEnabled: true, pending: false });
        await run(h);

        expect(h.mm.notify).not.toHaveBeenCalled();
        expect(h.dc.notify).not.toHaveBeenCalled();
        expect(h.mm.remindStillLive).toHaveBeenCalledTimes(1);
        expect(h.dc.remindStillLive).toHaveBeenCalledTimes(1);
        // The recurrence due-check itself lives in the notifiers (covered by
        // discord.routing.test.ts); this only pins the routing decision.
        const candidates = h.dc.remindStillLive.mock.calls[0][0];
        expect(candidates).toEqual([expect.objectContaining({ user_login: 'omegamixed' })]);
    });

    it('still-live recap is dispatched on the digest window, not every 5-min tick', async () => {
        const h = build({ previouslyLive: true, notified: ['omegamixed'], batchEnabled: false });
        await run(h);
        expect(h.mm.remindStillLive).toHaveBeenCalledTimes(1);

        // A second check inside the default 30-min window must NOT re-dispatch
        // (lastStillLiveFlushAt persists on the app instance) — this is what
        // stops the "★ 1 every tick" drip from the plan.
        await run(h);
        expect(h.mm.remindStillLive).toHaveBeenCalledTimes(1);
        expect(h.dc.remindStillLive).toHaveBeenCalledTimes(1);
    });
});

describe('runCheck — 24/7 (always-on) routing to the daily recap', () => {
    it('a live 24/7 streamer goes to remind247 (the daily recap), not the recurring recap or solo pings', async () => {
        // Live for hours (outside the first-ping grace), no records — the old
        // cross-platform first-ping OR would starve it from every recap.
        const h = build({
            previouslyLive: true,
            notified: [],
            category: '247',
            streamStartedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
        });
        await run(h);

        expect(h.mm.notify).not.toHaveBeenCalled();
        expect(h.dc.notify).not.toHaveBeenCalled();
        expect(h.mm.remindStillLive).not.toHaveBeenCalled();
        expect(h.dc.remindStillLive).not.toHaveBeenCalled();
        // The daily recap gets EVERY live 24/7 streamer regardless of records.
        expect(h.mm.remind247).toHaveBeenCalledTimes(1);
        expect(h.dc.remind247).toHaveBeenCalledTimes(1);
        expect(h.dc.remind247.mock.calls[0][0]).toEqual([expect.objectContaining({ user_login: 'omegamixed' })]);
    });

    it('a non-24/7 live streamer never routes to remind247', async () => {
        const h = build({ previouslyLive: true, notified: ['omegamixed'], category: 'member' });
        await run(h);

        expect(h.mm.remind247).not.toHaveBeenCalled();
        expect(h.dc.remind247).not.toHaveBeenCalled();
        expect(h.mm.remindStillLive).toHaveBeenCalledTimes(1);
        expect(h.dc.remindStillLive).toHaveBeenCalledTimes(1);
    });

    it('a fresh 24/7 go-live still gets a solo "now LIVE!" ping AND joins the daily recap', async () => {
        const h = build({ previouslyLive: false, notified: [], category: '247', batchEnabled: false });
        await run(h);

        expect(h.mm.notify).toHaveBeenCalledTimes(1);
        expect(h.dc.notify).toHaveBeenCalledTimes(1);
        expect(h.dc.remind247).toHaveBeenCalledTimes(1);
    });
});
