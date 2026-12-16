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
// stubbed so the tests focus on the routing decision that regressed:
//  - a fresh go-live gets a proper "is now LIVE!" solo ping;
//  - every live non-24/7 streamer joins the CHANNEL-owned friends digest
//    (remindFriendsDigest) — inclusion is unconditional, no first-ping gate;
//  - 24/7 (always-on) streamers join ONLY the daily recap (remind247);
//  - the per-target cadence itself lives inside the notifiers.
// The old per-streamer-cooldown recap (remindStillLive) is no longer dispatched.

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
        // Per-target first pings: a streamer in `notified` has been announced on
        // our single active target 'chan-1' already; otherwise no target knows it.
        getAnnouncedTargets: jest.fn(async (_platform: string, username: string) =>
            notified.includes(String(username || '').toLowerCase()) ? ['chan-1'] : []),
    };
    const twitch = { getStreamStatus: jest.fn().mockResolvedValue([{ ...STREAM, started_at: streamStartedAt }]) };
    const stateManager = {
        isLive: jest.fn().mockResolvedValue(previouslyLive),
        setLive: jest.fn().mockResolvedValue(undefined),
        // Offline-blip debounce never fires in these tests (the stream is live).
        markOfflineObserved: jest.fn().mockResolvedValue(undefined),
        clearOfflineObserved: jest.fn().mockResolvedValue(undefined),
        confirmOffline: jest.fn().mockResolvedValue(false),
    };
    const mm = { notify: jest.fn().mockResolvedValue(undefined), remindStillLive: jest.fn().mockResolvedValue(undefined), remindFriendsDigest: jest.fn().mockResolvedValue(undefined), remind247: jest.fn().mockResolvedValue(undefined), getActiveLiveTargetIds: jest.fn().mockResolvedValue(['chan-1']) };
    const dc = { notify: jest.fn().mockResolvedValue(undefined), remindStillLive: jest.fn().mockResolvedValue(undefined), remindFriendsDigest: jest.fn().mockResolvedValue(undefined), remind247: jest.fn().mockResolvedValue(undefined), getActiveTwitchTargetIds: jest.fn().mockResolvedValue(['chan-1']) };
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

describe('runCheck — first ping vs the channel-owned friends digest', () => {
    it('batching off + fresh go-live → instant "now LIVE!" pings, plus a friends-digest listing, no enqueue', async () => {
        const h = build({ batchEnabled: false });
        await run(h);

        expect(h.mm.notify).toHaveBeenCalledWith(expect.objectContaining({ user_login: 'omegamixed' }), false, '', 'TWITCH_LIVE', null, 0, undefined);
        expect(h.dc.notify).toHaveBeenCalledWith(expect.objectContaining({ user_login: 'omegamixed' }), false, '', 'TWITCH_LIVE', null, 0, undefined);
        expect(h.batch.enqueue).not.toHaveBeenCalled();
        // Inclusion in the friends digest is unconditional (live + notify_enabled).
        expect(h.dc.remindFriendsDigest).toHaveBeenCalledTimes(1);
        expect(h.dc.remindFriendsDigest.mock.calls[0][0]).toEqual([expect.objectContaining({ user_login: 'omegamixed' })]);
        expect(h.mm.remindFriendsDigest).toHaveBeenCalledTimes(1);
        expect(h.dc.remind247).not.toHaveBeenCalled();
        expect(h.mm.remindStillLive).not.toHaveBeenCalled(); // old per-streamer recap is gone
        expect(h.chat.sendMessage).toHaveBeenCalled(); // one hello on go-live
    });

    it('batching off + already live + already notified → only the friends digest (a recurring digest), no solo pings', async () => {
        const h = build({ previouslyLive: true, notified: ['omegamixed'], batchEnabled: false });
        await run(h);

        expect(h.mm.notify).not.toHaveBeenCalled();
        expect(h.dc.notify).not.toHaveBeenCalled();
        expect(h.mm.remindFriendsDigest).toHaveBeenCalledTimes(1);
        expect(h.dc.remindFriendsDigest).toHaveBeenCalledTimes(1);
        const candidates = h.mm.remindFriendsDigest.mock.calls[0][0];
        expect(candidates).toEqual([expect.objectContaining({ user_login: 'omegamixed' })]);
        expect(h.chat.sendMessage).not.toHaveBeenCalled(); // hello only on go-live
    });

    it('a target added mid-stream still gets the "now LIVE!" (per-target first ping)', async () => {
        const h = build({ previouslyLive: true, notified: ['omegamixed'], batchEnabled: false });
        // Two active targets, but the streamer was only announced on chan-1 —
        // the platform-global "already known" gate must NOT starve chan-2.
        h.dc.getActiveTwitchTargetIds.mockResolvedValue(['chan-1', 'chan-2']);
        h.mm.getActiveLiveTargetIds.mockResolvedValue(['chan-1', 'chan-2']);
        h.repo.getAnnouncedTargets.mockResolvedValue(['chan-1']);
        await run(h);

        expect(h.dc.notify).toHaveBeenCalledWith(
            expect.objectContaining({ user_login: 'omegamixed' }), false, '', 'TWITCH_LIVE', null, 0, new Set(['chan-2']),
        );
        expect(h.mm.notify).toHaveBeenCalledWith(
            expect.objectContaining({ user_login: 'omegamixed' }), false, '', 'TWITCH_LIVE', null, 0, new Set(['chan-2']),
        );
        expect(h.dc.remindFriendsDigest).toHaveBeenCalledTimes(1);
    });

    it('batching on + pending flush → no pings and NOT in the digest that cycle (the roundup is the ping)', async () => {
        const h = build({ previouslyLive: false, pending: true });
        await run(h);

        expect(h.batch.enqueue).toHaveBeenCalled();
        expect(h.mm.notify).not.toHaveBeenCalled();
        expect(h.dc.notify).not.toHaveBeenCalled();
        expect(h.mm.remindFriendsDigest).not.toHaveBeenCalled();
        expect(h.dc.remindFriendsDigest).not.toHaveBeenCalled();
        expect(h.dc.remind247).not.toHaveBeenCalled();
    });

    it('batching on + unrecorded streamer within the first-ping grace → solo pings AND a digest listing', async () => {
        const h = build({ previouslyLive: true, notified: [], batchEnabled: true, pending: false });
        await run(h);

        // Still owed its first ping (fresh stream, no records) → solo ping on
        // the one target missing a record…
        expect(h.mm.notify).toHaveBeenCalledWith(expect.objectContaining({ user_login: 'omegamixed' }), false, '', 'TWITCH_LIVE', null, 0, new Set(['chan-1']));
        expect(h.dc.notify).toHaveBeenCalledWith(expect.objectContaining({ user_login: 'omegamixed' }), false, '', 'TWITCH_LIVE', null, 0, new Set(['chan-1']));
        // …but the digest lists it anyway (design A: ★ N = everyone live right now).
        expect(h.dc.remindFriendsDigest).toHaveBeenCalledTimes(1);
    });

    it('recorded streamer outside the first-ping grace → only the digest, never an instant ping', async () => {
        const h = build({
            previouslyLive: true,
            notified: ['omegamixed'],
            batchEnabled: true,
            pending: false,
            streamStartedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
        });
        await run(h);

        expect(h.mm.notify).not.toHaveBeenCalled();
        expect(h.dc.notify).not.toHaveBeenCalled();
        expect(h.mm.remindFriendsDigest).toHaveBeenCalledTimes(1);
        expect(h.dc.remindFriendsDigest).toHaveBeenCalledTimes(1);
        const candidates = h.dc.remindFriendsDigest.mock.calls[0][0];
        expect(candidates).toEqual([expect.objectContaining({ user_login: 'omegamixed' })]);
    });

    it('digest dispatch runs every cycle — the per-target cadence lives in the notifiers', async () => {
        const h = build({ previouslyLive: true, notified: ['omegamixed'], batchEnabled: false });
        await run(h);
        await run(h);
        // Both cycles pass the full live list; the notifier owns the window check
        // (covered in discord.routing.test.ts) and skips targets not yet due.
        expect(h.mm.remindFriendsDigest).toHaveBeenCalledTimes(2);
        expect(h.dc.remindFriendsDigest).toHaveBeenCalledTimes(2);
    });
});

describe('runCheck — 24/7 (always-on) routing to the daily recap', () => {
    it('a live 24/7 streamer goes to remind247 (the daily recap), never the friends digest or solo pings', async () => {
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
        expect(h.dc.remindFriendsDigest).not.toHaveBeenCalled();
        expect(h.mm.remindStillLive).not.toHaveBeenCalled();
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
        expect(h.mm.remindFriendsDigest).toHaveBeenCalledTimes(1);
        expect(h.dc.remindFriendsDigest).toHaveBeenCalledTimes(1);
    });

    it('a fresh 24/7 go-live still gets a solo "now LIVE!" ping AND joins the daily recap', async () => {
        const h = build({ previouslyLive: false, notified: [], category: '247', batchEnabled: false });
        await run(h);

        expect(h.mm.notify).toHaveBeenCalledTimes(1);
        expect(h.dc.notify).toHaveBeenCalledTimes(1);
        expect(h.dc.remind247).toHaveBeenCalledTimes(1);
        expect(h.dc.remindFriendsDigest).not.toHaveBeenCalled();
    });
});

describe('runCheck — offline-blip debounce', () => {
    it('a stream observed offline is NOT ended immediately — the live-state flip waits for the confirm window', async () => {
        const h = build({ previouslyLive: true, notified: ['omegamixed'], batchEnabled: false });
        // Simulate the debounce: the first observation arms it; the second
        // observation (past the confirm window) applies the transition.
        let calls = 0;
        h.stateManager.confirmOffline = jest.fn(async () => ++calls >= 2);
        h.twitch.getStreamStatus.mockResolvedValue([]); // now reporting offline

        await run(h); // observation 1 — arm only
        expect(h.stateManager.setLive).not.toHaveBeenCalledWith('omegamixed', false); // not ended yet

        await run(h); // observation 2 — confirmed
        expect(h.stateManager.setLive).toHaveBeenCalledWith('omegamixed', false);
    });

    it('a blip that resolves before the confirm window never ends the stream (no false goodbye, no duplicate go-live)', async () => {
        const h = build({ previouslyLive: true, notified: ['omegamixed'], batchEnabled: false });

        h.twitch.getStreamStatus.mockResolvedValue([]); // crashed for a cycle…
        await run(h);
        // …then the same stream is back — previouslyLive must still be true, so
        // it is NOT a fresh go-live (no duplicate "now LIVE!", no offline event).
        h.twitch.getStreamStatus.mockResolvedValue([{ ...STREAM }]);
        await run(h);

        expect(h.stateManager.setLive).not.toHaveBeenCalledWith('omegamixed', false);
        expect(h.mm.notify).not.toHaveBeenCalled();
        expect(h.dc.notify).not.toHaveBeenCalled();
        expect(h.chat.sendMessage).not.toHaveBeenCalled(); // hello only on a NEW go-live
    });
});
