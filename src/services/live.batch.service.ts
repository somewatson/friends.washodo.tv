import { Logger } from './logger.service';
import { LiveAlertsTuning } from '../utils/liveAlerts';
import { ALWAYS_ON_CATEGORY } from '../utils/notification';
import { buildCrewCheckContent, CrewCheckContent } from '../utils/crewCheck';

export interface BatchGoLive {
    username: string;
    broadcasterId?: string;
    displayName: string;
    title: string;
    thumbnailUrl?: string;
    /** Stable Twitch profile picture (for the crew-check card thumb). */
    profileImageUrl?: string;
    category?: string | null;
}

export type FlushReason = 'solo' | 'window' | 'crew-no';

export interface LiveBatchDeps {
    getTuning(): Promise<LiveAlertsTuning>;
    getSharedChatSessions(broadcasterIds: string[]): Promise<Array<{ session_id: string; participants?: Array<{ broadcaster_id?: string }> }>>;
    /** Post the collab-check question to the crew channel; false when unavailable. */
    askCrew(content: CrewCheckContent): Promise<boolean>;
    /** The batch is over — dispatch the roundup (or the solo ping). */
    onFlush(batch: BatchGoLive[], reason: FlushReason): Promise<void>;
    /** Persist the open batch (JSON) or null to clear — survives restarts. */
    persistBatchState(json: string | null): Promise<void>;
    /** Load a batch persisted by an earlier process, if any. */
    loadBatchState(): Promise<string | null>;
}

export const CREW_WINDOW_CAP_MIN = 60;
export const CREW_EXTEND_MIN = 15;

const L = (mins: number) => mins * 60 * 1000;

/**
 * Batches Twitch go-lives into a single roundup per platform, with a
 * human-in-the-loop "collab check" on Mattermost and Twitch shared-chat
 * detection as free collab evidence:
 *  - a LONE streamer is held only the SOLO GRACE (soloGraceMin, default 3m) —
 *    enough to catch a collaborator going live right behind them, without
 *    making viewers wait the whole window — and flushed solo when it closes;
 *  - the moment a 2nd streamer joins, the window upgrades to the full batch
 *    window (batchWindowMin) from the first go-live, so the roundup still
 *    catches later joins;
 *  - 2+ helps in the window → crew is asked once (different wording when a
 *    shared-chat session is involved); yes → +15 min (cap 60), no → flush now;
 *  - a NEW member joining a tracked shared-chat session mid-window auto-extends;
 *  - the open batch (queue + window) is PERSISTED on every change and restored
 *    at boot, so a restart neither drops a pending roundup nor double-flushes
 *    one whose window already closed.
 */
export class LiveBatchService {
    private queue: BatchGoLive[] = [];
    private openedAt = 0;
    private windowEnd = 0;
    private askedAt = 0;
    private sharedChatDetected = false;
    private sessionMembers = new Map<string, Set<string>>();
    private batchTimer: NodeJS.Timeout | null = null;

    constructor(private deps: LiveBatchDeps) {}

    /** True while a collab check is outstanding (the Mattermost receiver checks this). */
    get hasPendingCheck(): boolean {
        return this.queue.length > 0 && this.askedAt > 0;
    }

    /** True while the streamer is awaiting a batch flush (suppress solo pings then). */
    isPending(username: string): boolean {
        return this.queue.some((q) => q.username === String(username || '').toLowerCase());
    }

    async enqueue(ev: BatchGoLive): Promise<void> {
        // 24/7 (always-on) channels never join the batch: an always-live VOD
        // loop doesn't "go live", so it must neither trigger the "more coming?"
        // crew question nor inflate a roundup. The grouped "still live" recap
        // still covers them, gated by the 24/7 cooldown (once per day).
        const category = String(ev?.category || '').toLowerCase();
        if (category === ALWAYS_ON_CATEGORY) {
            Logger.debug('LIVE_BATCH', `Skipping batch enqueue for ${ev?.username || '?'} — 24/7 streamer.`);
            return;
        }

        const starting = this.queue.length === 0;
        if (starting) this.resetState();
        this.queue.push(ev);

        const tuning = await this.deps.getTuning();
        if (starting) {
            this.openedAt = Date.now();
            // Solo grace first: a lone streamer is released quickly so viewers
            // aren't left waiting the whole collab window for the ping.
            this.windowEnd = this.openedAt + L(tuning.soloGraceMin ?? 3);
            this.batchTimer = setTimeout(() => void this.flush('window'), this.windowEnd - Date.now());
            Logger.info('LIVE_BATCH', `Opened solo-grace window (${tuning.soloGraceMin ?? 3}m) for ${ev.displayName}.`);
        } else if (this.queue.length === 2) {
            // A real batch formed — upgrade to the full collab window (from the
            // first go-live) so collaborators joining a bit later still land in
            // the roundup instead of a second ping.
            const fullEnd = this.openedAt + L(tuning.batchWindowMin);
            if (fullEnd > this.windowEnd) {
                this.windowEnd = fullEnd;
                if (this.batchTimer) clearTimeout(this.batchTimer);
                this.batchTimer = setTimeout(() => void this.flush('window'), Math.max(1000, this.windowEnd - Date.now()));
                Logger.info('LIVE_BATCH', `Batch formed — window upgraded to ${tuning.batchWindowMin}m from the first go-live.`);
            }
        }

        // Shared-chat evidence first (it shapes the crew question + auto-extends).
        await this.sweepSharedChat(tuning);

        // Collab threshold → ask the crew once.
        if (this.queue.length >= tuning.batchThreshold) {
            await this.maybeAskCrew(tuning);
        }

        await this.persist();
    }

    /** Mattermost crew answer: 'no' → flush now; anything else → extend the window. */
    async crewReply(kind: 'yes' | 'no'): Promise<void> {
        if (this.queue.length === 0 || this.askedAt === 0) return;
        if (kind === 'no') {
            await this.flush('crew-no');
            return;
        }
        await this.extend(CREW_EXTEND_MIN);
        await this.persist();
    }

    async extend(minutes: number): Promise<void> {
        if (this.queue.length === 0) return;
        const now = Date.now();
        const cap = this.openedAt + L(CREW_WINDOW_CAP_MIN);
        const next = Math.min(cap, this.windowEnd + L(minutes));
        if (next > this.windowEnd) {
            this.windowEnd = next;
            if (this.batchTimer) clearTimeout(this.batchTimer);
            this.batchTimer = setTimeout(() => void this.flush('window'), Math.max(1000, next - now));
            Logger.info('LIVE_BATCH', `Window extended to ${Math.round((next - this.openedAt) / 60000)}m (cap ${CREW_WINDOW_CAP_MIN}m).`);
        }
        await this.persist();
    }

    /**
     * Resume a batch persisted by an earlier process (restart safety). If the
     * window already closed while we were down, the roundup is dispatched now
     * (never double-flushed — the persisted state is cleared before dispatch).
     */
    async restore(): Promise<void> {
        let raw: string | null;
        try { raw = await this.deps.loadBatchState(); } catch { return; }
        if (!raw) return;
        try {
            const state = JSON.parse(raw);
            const queue: BatchGoLive[] = Array.isArray(state?.queue) ? state.queue : [];
            if (!queue.length) {
                await this.deps.persistBatchState(null).catch(() => { /* non-critical */ });
                return;
            }
            this.queue = queue;
            this.openedAt = Number(state?.openedAt) || Date.now();
            this.windowEnd = Number(state?.windowEnd) || this.openedAt;
            this.askedAt = Number(state?.askedAt) || 0;
            this.sharedChatDetected = !!state?.sharedChatDetected;
            this.sessionMembers = new Map();
            for (const [sid, members] of Object.entries((state?.sessionMembers as Record<string, string[]>) || {})) {
                this.sessionMembers.set(String(sid), new Set(members || []));
            }
            if (Date.now() >= this.windowEnd) {
                Logger.info('LIVE_BATCH', `Restored batch (${queue.length}) — window already closed, flushing now.`);
                await this.flush('window');
            } else {
                const until = this.windowEnd - Date.now();
                this.batchTimer = setTimeout(() => void this.flush('window'), until);
                Logger.info('LIVE_BATCH', `Restored an open batch (${queue.length}) — flush due in ${Math.max(1, Math.round(until / 60000))}m.`);
            }
        } catch (err: any) {
            Logger.warn('LIVE_BATCH', `Restore failed — clearing stale state | Context: ${err?.message || err}`);
            await this.deps.persistBatchState(null).catch(() => { /* non-critical */ });
        }
    }

    private async maybeAskCrew(tuning: LiveAlertsTuning): Promise<void> {
        if (this.askedAt > 0) return;
        const content = buildCrewCheckContent(
            this.queue.map((q) => ({ displayName: q.displayName, profileImageUrl: q.profileImageUrl })),
            { sharedChat: this.sharedChatDetected },
        );
        this.askedAt = Date.now();
        const ok = await this.deps.askCrew(content);
        if (!ok) Logger.info('LIVE_BATCH', 'Crew check skipped (no Mattermost crew channel available).');
    }

    /** Track shared-chat sessions; auto-extend when a member joins mid-window. */
    private async sweepSharedChat(tuning: LiveAlertsTuning): Promise<void> {
        const ids = this.queue.map((q) => q.broadcasterId).filter(Boolean) as string[];
        if (!ids.length) return;
        let sessions: Array<{ session_id: string; participants?: Array<{ broadcaster_id?: string }> }>;
        try {
            sessions = await this.deps.getSharedChatSessions(ids);
        } catch (err: any) {
            Logger.debug('LIVE_BATCH', `Shared-chat lookup failed | Context: ${err?.message || err}`);
            return;
        }
        const live = new Set(ids);
        let sawTeammates = false;
        for (const s of sessions || []) {
            const sid = String(s?.session_id || '');
            if (!sid) continue;
            const members = new Set(
                (s.participants || [])
                    .map((p) => String(p?.broadcaster_id || ''))
                    .filter((bid) => bid && live.has(bid)),
            );
            const prev = this.sessionMembers.get(sid) || new Set<string>();
            sawTeammates = sawTeammates || members.size >= tuning.batchThreshold;
            if (prev.size > 0 && members.size > prev.size) {
                await this.extend(CREW_EXTEND_MIN);
                const names = this.queue.filter((q) => q.broadcasterId && members.has(q.broadcasterId)).map((q) => q.displayName).join(', ');
                await this.deps.askCrew({ message: `➕ ${names} — a new member joined the shared chat, so I'm extending the window a little.` });
                Logger.info('LIVE_BATCH', `Auto-extended: new shared-chat member joined (${names}).`);
            }
            this.sessionMembers.set(sid, members);
        }
        this.sharedChatDetected = sawTeammates;
        await this.persist();
    }

    /** Persist the open batch (queue + window + crew bookkeeping). */
    private async persist(): Promise<void> {
        try {
            if (!this.queue.length) {
                await this.deps.persistBatchState(null);
                return;
            }
            const sessionMembers: Record<string, string[]> = {};
            for (const [sid, members] of this.sessionMembers) sessionMembers[sid] = [...members];
            await this.deps.persistBatchState(JSON.stringify({
                queue: this.queue,
                openedAt: this.openedAt,
                windowEnd: this.windowEnd,
                askedAt: this.askedAt,
                sharedChatDetected: this.sharedChatDetected,
                sessionMembers,
            }));
        } catch (err: any) {
            Logger.debug('LIVE_BATCH', `Persist failed | Context: ${err?.message || err}`);
        }
    }

    private async flush(reason: FlushReason): Promise<void> {
        if (this.queue.length === 0) return;
        if (this.batchTimer) { clearTimeout(this.batchTimer); this.batchTimer = null; }
        const batch = [...this.queue];
        this.resetState();
        // Clear the persisted batch BEFORE dispatching: if the process dies
        // mid-send, a restart won't re-flush the same roundup (no duplicates).
        await this.persist();
        // A lone streamer is held only the solo grace; if nobody joined by the
        // time it closes, that's a solo flush (kept distinct in the logs).
        const finalReason: FlushReason = reason === 'window' && batch.length === 1 ? 'solo' : reason;
        Logger.info('LIVE_BATCH', `Flushing batch (${batch.length}, reason=${finalReason}).`);
        await this.deps.onFlush(batch, finalReason);
    }

    private resetState(): void {
        this.queue = [];
        this.openedAt = 0;
        this.windowEnd = 0;
        this.askedAt = 0;
        this.sharedChatDetected = false;
        this.sessionMembers.clear();
        if (this.batchTimer) clearTimeout(this.batchTimer);
        this.batchTimer = null;
    }
}
