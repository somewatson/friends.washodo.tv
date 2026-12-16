import { LiveBatchService, BatchGoLive, FlushReason } from '../src/services/live.batch.service';
import { LIVE_ALERTS_DEFAULTS } from '../src/utils/liveAlerts';

const MIN = 60 * 1000;

const ev = (username: string, category?: string): BatchGoLive => ({
    username, displayName: username, title: `${username} title`, broadcasterId: `id-${username}`,
    ...(category ? { category } : {}),
});

interface Harness {
    svc: LiveBatchService;
    flushes: Array<{ batch: BatchGoLive[]; reason: FlushReason }>;
    asks: any[];
    sessions: Array<{ session_id: string; participants: Array<{ broadcaster_id: string }> }>;
    /** The "database": last persisted batch state (restart safety). */
    stored: string | null;
}

function build(): Harness {
    const harness: Harness = { flushes: [], asks: [], sessions: [], stored: null };
    const { flushes, asks } = harness;
    harness.svc = new LiveBatchService({
        getTuning: async () => LIVE_ALERTS_DEFAULTS,
        getSharedChatSessions: jest.fn(async () => harness.sessions),
        askCrew: jest.fn(async (t: any) => { asks.push(t); return true; }),
        onFlush: jest.fn(async (batch, reason) => { flushes.push({ batch: [...batch], reason }); }),
        persistBatchState: jest.fn(async (json: string | null) => { harness.stored = json; }),
        loadBatchState: jest.fn(async () => harness.stored),
    });
    return harness;
}

beforeEach(() => {
    jest.useFakeTimers();
});
afterEach(() => {
    jest.useRealTimers();
});

describe('LiveBatchService — solo grace window', () => {
    it('flushes a lone streamer solo after the solo grace (3m) — never held the full window', async () => {
        const { svc, flushes } = build();
        await svc.enqueue(ev('alice'));
        await jest.advanceTimersByTimeAsync(2 * MIN);
        expect(flushes).toHaveLength(0); // still inside the 3-min grace
        await jest.advanceTimersByTimeAsync(2 * MIN); // 4 total → past the grace
        expect(flushes).toHaveLength(1);
        expect(flushes[0].reason).toBe('solo');
        expect(flushes[0].batch.map((b) => b.username)).toEqual(['alice']);
    });

    it('a collaborator joining within the solo grace upgrades the window to the full batch window', async () => {
        const { svc, flushes, asks } = build();
        await svc.enqueue(ev('alice'));
        await jest.advanceTimersByTimeAsync(2 * MIN); // still inside the grace
        await svc.enqueue(ev('bob')); // 2+ → full 15-min window + the crew question
        expect(asks).toHaveLength(1);
        await jest.advanceTimersByTimeAsync(13 * MIN); // 15 total from alice's open
        expect(flushes).toHaveLength(1);
        expect(flushes[0].reason).toBe('window');
        expect(flushes[0].batch.map((b) => b.username).sort()).toEqual(['alice', 'bob']);
    });

    it('a collaborator joining AFTER the solo flush makes their own batch (no zombie window)', async () => {
        const { svc, flushes, asks } = build();
        await svc.enqueue(ev('alice'));
        await jest.advanceTimersByTimeAsync(5 * MIN); // alice flushed solo at 3
        expect(flushes).toHaveLength(1);
        await svc.enqueue(ev('bob'));
        await jest.advanceTimersByTimeAsync(4 * MIN); // bob's own grace
        expect(flushes).toHaveLength(2);
        expect(flushes[1].reason).toBe('solo');
        expect(asks).toHaveLength(0); // never two at once → never asked the crew
    });

    it('combines 2+ streamers into one batch flush at the window and asks once', async () => {
        const { svc, flushes, asks } = build();
        await svc.enqueue(ev('alice'));
        await svc.enqueue(ev('bob'));
        await svc.enqueue(ev('dax'));
        expect(asks).toHaveLength(1); // one question no matter how many join

        await jest.advanceTimersByTimeAsync(16 * MIN); // past the 15-min upgraded window
        expect(flushes).toHaveLength(1);
        expect(flushes[0].reason).toBe('window');
        expect(flushes[0].batch.map((b) => b.username).sort()).toEqual(['alice', 'bob', 'dax']);

        await jest.advanceTimersByTimeAsync(30 * MIN);
        expect(flushes).toHaveLength(1); // never double-flushes
    });
});

describe('LiveBatchService — 24/7 + crew replies (unchanged semantics)', () => {
    it('never batches 24/7 (always-on) streamers — no crew question, not in the flush', async () => {
        const { svc, flushes, asks } = build();
        await svc.enqueue(ev('alwayson', '247')); // 24/7 VOD loop, e.g. wardbot
        await svc.enqueue(ev('alwayson', '247'));
        await svc.enqueue(ev('alice'));
        await svc.enqueue(ev('bob'));
        expect(asks).toHaveLength(1);
        expect(JSON.stringify(asks[0])).not.toContain('alwayson');

        await jest.advanceTimersByTimeAsync(16 * MIN);
        expect(flushes).toHaveLength(1);
        expect(flushes[0].batch.map((b) => b.username).sort()).toEqual(['alice', 'bob']);
    });

    it('a lone 24/7 streamer never opens a batch window', async () => {
        const { svc, flushes, asks } = build();
        await svc.enqueue(ev('alwayson', '247'));
        await jest.advanceTimersByTimeAsync(30 * MIN);
        expect(flushes).toHaveLength(0);
        expect(asks).toHaveLength(0);
    });

    it("'no' flushes the roundup immediately", async () => {
        const { svc, flushes } = build();
        await svc.enqueue(ev('alice'));
        await svc.enqueue(ev('bob'));
        await svc.crewReply('no');
        expect(flushes).toHaveLength(1);
        expect(flushes[0].reason).toBe('crew-no');
    });

    it("'yes' extends the window (+15m, capped at 60m)", async () => {
        const { svc, flushes } = build();
        await svc.enqueue(ev('alice'));
        await svc.enqueue(ev('bob'));
        await jest.advanceTimersByTimeAsync(12 * MIN);
        expect(flushes).toHaveLength(0);

        await svc.crewReply('yes');
        await jest.advanceTimersByTimeAsync(2 * MIN); // 14 total — past the original window, inside the extended one
        expect(flushes).toHaveLength(0);
        await jest.advanceTimersByTimeAsync(17 * MIN); // 31 total — past the 30-min extended end
        expect(flushes).toHaveLength(1);
        expect(flushes[0].reason).toBe('window');
    });

    it('asks the shared-chat-aware question when a collab session is detected', async () => {
        const h = build();
        h.sessions = [{
            session_id: 's1',
            participants: [{ broadcaster_id: 'id-alice' }, { broadcaster_id: 'id-bob' }],
        }];
        await h.svc.enqueue(ev('alice'));
        await h.svc.enqueue(ev('bob'));
        expect(h.asks.some((t) => JSON.stringify(t).includes('shared-chat collab'))).toBe(true);
        expect(h.asks.some((t) => JSON.stringify(t).includes('alice'))).toBe(true);
    });

    it('auto-extends when a new member joins the shared chat mid-window', async () => {
        const h = build();
        h.sessions = [{ session_id: 's1', participants: [{ broadcaster_id: 'id-alice' }] }];
        await h.svc.enqueue(ev('alice'));
        h.sessions = [{ session_id: 's1', participants: [{ broadcaster_id: 'id-alice' }, { broadcaster_id: 'id-bob' }] }];
        await h.svc.enqueue(ev('bob'));

        expect(h.asks.some((t) => JSON.stringify(t).includes('joined the shared chat'))).toBe(true);
        await jest.advanceTimersByTimeAsync(16 * MIN);
        expect(h.flushes).toHaveLength(0); // extended, not flushed at 15
        await jest.advanceTimersByTimeAsync(20 * MIN); // 36 total → past the 30-min extended end
        expect(h.flushes).toHaveLength(1);
    });

    it('ignores crew replies when no check is pending', async () => {
        const { svc, flushes } = build();
        await svc.crewReply('yes');
        await svc.crewReply('no');
        expect(flushes).toHaveLength(0);
    });
});

describe('LiveBatchService — restart safety (persisted batch)', () => {
    it('persists the open batch on enqueue/extension and clears it on flush', async () => {
        const h = build();
        await h.svc.enqueue(ev('alice'));
        expect(h.stored).not.toBeNull();
        expect(JSON.parse(h.stored!).queue).toHaveLength(1);
        await jest.advanceTimersByTimeAsync(10 * MIN); // solo grace passed → flush
        expect(h.flushes).toHaveLength(1);
        expect(h.stored).toBeNull(); // cleared before dispatch — no re-flush on a later crash
    });

    it('restore resumes an open batch whose window has NOT closed', async () => {
        const h = build();
        await h.svc.enqueue(ev('alice'));
        await h.svc.enqueue(ev('bob'));
        const saved = h.stored;

        // Simulate a restart: a fresh service reading the same persisted state.
        const h2 = build();
        h2.stored = saved;
        await h2.svc.restore();
        expect(h2.svc.isPending('alice')).toBe(true);

        await jest.advanceTimersByTimeAsync(16 * MIN);
        expect(h2.flushes).toHaveLength(1);
        expect(h2.flushes[0].reason).toBe('window');
        expect(h2.flushes[0].batch.map((b) => b.username).sort()).toEqual(['alice', 'bob']);
    });

    it('restore flushes a batch whose window already closed while we were down', async () => {
        const h = build();
        await h.svc.enqueue(ev('alice'));
        const saved = h.stored; // captured before the flush; the process "died" here
        jest.setSystemTime(Date.now() + 20 * MIN); // …and was down for 20 min
        const h2 = build();
        h2.stored = saved;
        await h2.svc.restore(); // window (3m) already passed → dispatch now
        expect(h2.flushes).toHaveLength(1);
        expect(h2.flushes[0].reason).toBe('solo');
        expect(h2.stored).toBeNull(); // cleared, so nothing double-flushes later
    });

    it('restore clears empty or corrupt persisted state without flushing', async () => {
        const h = build();
        h.stored = JSON.stringify({ queue: [], openedAt: 0, windowEnd: 0 });
        await h.svc.restore();
        expect(h.flushes).toHaveLength(0);
        expect(h.stored).toBeNull();

        h.stored = 'not json at all';
        await h.svc.restore();
        expect(h.flushes).toHaveLength(0);
        expect(h.stored).toBeNull();
    });
});
