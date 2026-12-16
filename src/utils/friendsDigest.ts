// Change-driven friends digest — pure, shared by the Discord + Mattermost
// notifiers (and unit-tested without a DB).
//
// The digest no longer runs on a free wall-clock timer that repeats identical
// content. Each target persists a SNAPSHOT of what it last sent (recap_state
// last_snapshot). On every cycle the notifier compares the current live set
// against that snapshot:
//   - not in snapshot          → kind 'new'      (the "🔥 NOW LIVE" section)
//   - title/game differ        → kind 'changed'  (the "🔄 CHANGED" section)
//   - identical                → kind 'same'     (the "⏳ STILL LIVE" section)
// `hasNews` (any new/changed) is the trigger: with news the digest may send
// once the TARGET's floor elapsed; with no news it may only send once the
// heartbeat elapsed (the once-a-day catch-up). Identical repeats are
// structurally impossible. A quiet-window downgrade (NEW → SAME) keeps a
// streamer whose go-live this target just announced out of the news section.

export interface DigestStreamer {
    /** Twitch login — the snapshot key (compared lowercased). */
    username: string;
    /** Display name for the message; falls back to username. */
    user_name?: string;
    title?: string;
    game?: string;
    /** ISO timestamp of when the stream started (for the duration suffix). */
    startedAt?: string;
    /** Twitch URL used in the line; derived from username when missing. */
    url?: string;
}

export type DigestKind = 'new' | 'changed' | 'same';

export interface ClassifiedStreamer {
    streamer: DigestStreamer;
    kind: DigestKind;
    /** Title the target last saw (for the "(was …)" note on changes). */
    prevTitle?: string | undefined;
}

export type FriendsSnapshot = Record<string, { title?: string; game?: string; startedAt?: string }>;

/** The serializable snapshot payload for one send (keys lowercased). */
export function buildSnapshot(streamers: DigestStreamer[]): FriendsSnapshot {
    const out: FriendsSnapshot = {};
    for (const s of streamers || []) {
        const key = String(s.username || '').toLowerCase();
        if (!key) continue;
        out[key] = {
            title: String(s.title ?? ''),
            game: String(s.game ?? ''),
            startedAt: String(s.startedAt ?? ''),
        };
    }
    return out;
}

/** Parse a stored snapshot string; anything unreadable → empty (all news). */
export function parseSnapshot(raw: string | null | undefined): FriendsSnapshot {
    if (!raw) return {};
    try {
        const v = JSON.parse(raw);
        return v && typeof v === 'object' ? v : {};
    } catch {
        return {};
    }
}

/** Classify the current live set against what the target last saw. */
export function classifyCandidates(streamers: DigestStreamer[], snapshot: FriendsSnapshot = {}): ClassifiedStreamer[] {
    return (streamers || []).map((s) => {
        const key = String(s.username || '').toLowerCase();
        const prev = key ? snapshot[key] : undefined;
        if (!prev) return { streamer: s, kind: 'new' as const };
        const titleChanged = String(s.title ?? '') !== String(prev.title ?? '');
        const gameChanged = String(s.game ?? '') !== String(prev.game ?? '');
        return titleChanged || gameChanged
            ? { streamer: s, kind: 'changed' as const, prevTitle: prev.title }
            : { streamer: s, kind: 'same' as const };
    });
}

/**
 * Quiet-window downgrade: a streamer whose go-live THIS target announced
 * within the quiet window is demoted from 'new' to 'same' — the roundup/solo
 * ping already told the target, so the digest must not repeat them as news.
 * Only affects 'new' (a mid-stream title change is still news on its own).
 */
export function applyQuietWindow(classified: ClassifiedStreamer[], quietUsernames: Iterable<string>): ClassifiedStreamer[] {
    const quiet = new Set(Array.from(quietUsernames || [], (u: string) => String(u).toLowerCase()));
    if (quiet.size === 0) return classified;
    return (classified || []).map((c) =>
        c.kind === 'new' && quiet.has(String(c.streamer.username || '').toLowerCase())
            ? { ...c, kind: 'same' as const }
            : c,
    );
}

/** "2h 5m" / "45m" / "" — empty when the stream start is unknown/unparsable. */
export function formatDuration(startedAt: unknown, now = Date.now()): string {
    const ts = startedAt ? new Date(String(startedAt)).getTime() : NaN;
    if (!Number.isFinite(ts) || ts <= 0) return '';
    const mins = Math.max(0, Math.floor((now - ts) / 60000));
    if (mins < 1) return 'live for <1m';
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return h > 0 ? `live for ${h}h ${m}m` : `live for ${m}m`;
}

const MAX_DESCRIPTION = 3800;

export interface RenderedDigest {
    /** True when any streamer is new or changed — the change-driven trigger. */
    hasNews: boolean;
    /** Sectioned message body (NOW LIVE → CHANGED → STILL LIVE), ≤3800 chars. */
    description: string;
}

/** Render the sectioned message. Empty sections are dropped. */
export function renderFriendsDigest(classified: ClassifiedStreamer[], now = Date.now(), scheduleText = ''): RenderedDigest {
    const news: string[] = [];
    const changed: string[] = [];
    const same: string[] = [];
    for (const c of classified || []) {
        const s = c.streamer;
        const name = String(s.user_name || s.username || '');
        const title = String(s.title || '');
        const url = s.url || `https://twitch.tv/${String(s.username || '')}`;
        const dur = formatDuration(s.startedAt, now);
        const marker = c.kind === 'new' ? '★' : '●';
        let line = `${marker} **${name}** — ${title ? `"${title}"` : 'Live now'} — ${url}${dur ? ` ⋮ ${dur}` : ''}`;
        if (c.kind === 'changed' && c.prevTitle && String(c.prevTitle) !== title) {
            line += ` (was "${c.prevTitle}")`;
        }
        if (c.kind === 'new') news.push(line);
        else if (c.kind === 'changed') changed.push(line);
        else same.push(line);
    }

    const parts: string[] = [];
    if (news.length) parts.push(`🔥 NOW LIVE\n${news.join('\n')}`);
    if (changed.length) parts.push(`🔄 CHANGED\n${changed.join('\n')}`);
    if (same.length) parts.push(`⏳ STILL LIVE\n${same.join('\n')}`);

    let description = parts.join('\n\n').slice(0, MAX_DESCRIPTION);
    const footer = String(scheduleText || '').trim();
    if (footer) {
        const extra = `\n\n${footer.slice(0, 500)}`;
        description = `${description.slice(0, Math.max(0, MAX_DESCRIPTION - extra.length))}${extra}`;
    }
    return { hasNews: news.length > 0 || changed.length > 0, description };
}
