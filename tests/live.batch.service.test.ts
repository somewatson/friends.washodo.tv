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
}

function build(): Harness {
    const harness: Harness = { flushes: [], asks: [], sessions: [] };
    const { flushes, asks } = harness;
    harness.svc = new LiveBatchService({
        getTuning: async () => LIVE_ALERTS_DEFAULTS,
        getSharedChatSessions: jest.fn(async () => harness.sessions),
        askCrew: jest.fn(async (t: any) => { asks.push(t); return true; }),
        onFlush: jest.fn(async (batch, reason) => { flushes.push({ batch: [...batch], reason }); }),
    });
    return harness;
}

beforeEach(() => {
    jest.useFakeTimers();
});
afterEach(() => {
    jest.useRealTimers();
});

describe('LiveBatchService', () => {
    it('holds a lone streamer for the whole window, then flushes solo', async () => {
        const { svc, flushes } = build();
        await svc.enqueue(ev('alice'));
        // No early solo ping while the window is still open.
        await jest.advanceTimersByTimeAsync(4 * MIN);
        expect(flushes).toHaveLength(0);
        await jest.advanceTimersByTimeAsync(12 * MIN); // 16 total → past the 15-min window
        expect(flushes).toHaveLength(1);
        expect(flushes[0].reason).toBe('solo');
        expect(flushes[0].batch.map((b) => b.username)).toEqual(['alice']);
    });

    it('a collaborator detected on a later check tick still joins the window', async () => {
        const { svc, flushes, asks } = build();
        await svc.enqueue(ev('alice'));
        await jest.advanceTimersByTimeAsync(4 * MIN); // next check cycle, still inside the window
        await svc.enqueue(ev('bob'));
        expect(asks).toHaveLength(1);
        await jest.advanceTimersByTimeAsync(12 * MIN); // 16 total → window closes
        expect(flushes).toHaveLength(1);
        expect(flushes[0].reason).toBe('window');
        expect(flushes[0].batch.map((b) => b.username).sort()).toEqual(['alice', 'bob']);
    });

    it('combines 2+ streamers into one batch flush at the window and asks once', async () => {
        const { svc, flushes, asks } = build();
        await svc.enqueue(ev('alice'));
        await svc.enqueue(ev('bob'));
        await svc.enqueue(ev('dax'));
        expect(asks).toHaveLength(1); // one question no matter how many join

        await jest.advanceTimersByTimeAsync(16 * MIN);
        expect(flushes).toHaveLength(1);
        expect(flushes[0].reason).toBe('window');
        expect(flushes[0].batch.map((b) => b.username).sort()).toEqual(['alice', 'bob', 'dax']);

        await jest.advanceTimersByTimeAsync(30 * MIN);
        expect(flushes).toHaveLength(1); // never double-flushes
    });

    it('never batches 24/7 (always-on) streamers — no crew question, not in the flush', async () => {
        const { svc, flushes, asks } = build();
        await svc.enqueue(ev('alwayson', '247')); // 24/7 VOD loop, e.g. wardbot
        await svc.enqueue(ev('alice'));
        await svc.enqueue(ev('bob'));
        // The question fires (threshold reached by the real go-lives only) and
        // only lists them — the 24/7 channel is invisible to the crew.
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
        // Still inside the original 15-min window.
        await jest.advanceTimersByTimeAsync(12 * MIN);
        expect(flushes).toHaveLength(0);

        await svc.crewReply('yes');
        // 14 min total — past the original window, inside the extended one.
        await jest.advanceTimersByTimeAsync(2 * MIN);
        expect(flushes).toHaveLength(0);
        // 31 min total — past the 30-min extended end.
        await jest.advanceTimersByTimeAsync(17 * MIN);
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
        // Bob joins the same session afterward.
        h.sessions = [{ session_id: 's1', participants: [{ broadcaster_id: 'id-alice' }, { broadcaster_id: 'id-bob' }] }];
        await h.svc.enqueue(ev('bob'));

        expect(h.asks.some((t) => JSON.stringify(t).includes('joined the shared chat'))).toBe(true);
        // Window was extended: no flush at 16 min (original end was 15), flush later.
        await jest.advanceTimersByTimeAsync(16 * MIN);
        expect(h.flushes).toHaveLength(0);
        await jest.advanceTimersByTimeAsync(20 * MIN);
        expect(h.flushes).toHaveLength(1);
    });

    it('ignores crew replies when no check is pending', async () => {
        const { svc, flushes } = build();
        await svc.crewReply('yes');
        await svc.crewReply('no');
        expect(flushes).toHaveLength(0);
    });
});
