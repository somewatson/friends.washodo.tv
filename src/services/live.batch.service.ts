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
}

export const CREW_WINDOW_CAP_MIN = 60;
export const CREW_EXTEND_MIN = 15;

const L = (mins: number) => mins * 60 * 1000;

/**
 * Batches Twitch go-lives into a single roundup per platform, with a
 * human-in-the-loop "collab check" on Mattermost and Twitch shared-chat
 * detection as free collab evidence:
 *  - 2+ helps in the window → crew is asked once (different wording when a
 *    shared-chat session is involved); yes → +15 min (cap 60), no → flush now;
 *  - a lone streamer flushes after the solo grace;
 *  - a NEW member joining a tracked shared-chat session mid-window auto-extends.
 */
export class LiveBatchService {
    private queue: BatchGoLive[] = [];
    private openedAt = 0;
    private windowEnd = 0;
    private askedAt = 0;
    private sharedChatDetected = false;
    private sessionMembers = new Map<string, Set<string>>();
    private soloTimer: NodeJS.Timeout | null = null;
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
            this.windowEnd = this.openedAt + L(tuning.batchWindowMin);
            this.batchTimer = setTimeout(() => void this.flush('window'), this.windowEnd - Date.now());
            this.soloTimer = setTimeout(() => void this.maybeFlushSolo(), L(tuning.soloGraceMin));
            Logger.info('LIVE_BATCH', `Opened batch window (${tuning.batchWindowMin}m) for ${ev.displayName}.`);
        }

        // Shared-chat evidence first (it shapes the crew question + auto-extends).
        await this.sweepSharedChat(tuning);

        // Collab threshold → ask the crew once.
        if (this.queue.length >= tuning.batchThreshold) {
            if (this.soloTimer) { clearTimeout(this.soloTimer); this.soloTimer = null; }
            await this.maybeAskCrew(tuning);
        }
    }

    /** Mattermost crew answer: 'no' → flush now; anything else → extend the window. */
    async crewReply(kind: 'yes' | 'no'): Promise<void> {
        if (this.queue.length === 0 || this.askedAt === 0) return;
        if (kind === 'no') {
            await this.flush('crew-no');
            return;
        }
        await this.extend(CREW_EXTEND_MIN);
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
    }

    private async maybeFlushSolo(): Promise<void> {
        this.soloTimer = null;
        if (this.queue.length === 1) await this.flush('solo');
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
    }

    private async flush(reason: FlushReason): Promise<void> {
        if (this.queue.length === 0) return;
        if (this.soloTimer) { clearTimeout(this.soloTimer); this.soloTimer = null; }
        if (this.batchTimer) { clearTimeout(this.batchTimer); this.batchTimer = null; }
        const batch = [...this.queue];
        this.resetState();
        Logger.info('LIVE_BATCH', `Flushing batch (${batch.length}, reason=${reason}).`);
        await this.deps.onFlush(batch, reason);
    }

    private resetState(): void {
        this.queue = [];
        this.openedAt = 0;
        this.windowEnd = 0;
        this.askedAt = 0;
        this.sharedChatDetected = false;
        this.sessionMembers.clear();
        if (this.soloTimer) clearTimeout(this.soloTimer);
        if (this.batchTimer) clearTimeout(this.batchTimer);
        this.soloTimer = null;
        this.batchTimer = null;
    }
}
