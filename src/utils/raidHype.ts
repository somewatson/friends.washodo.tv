/**
 * Raid-hype window helpers — tell "shortly after a Twitch raid" apart from
 * genuine spam. The chat-runner records every raid notice (tmi 'raided' =
 * USERNOTICE msg-id=raid) into chat_raid_events; the moderation analysis drops
 * SPAM-category flags whose message lands inside this window after a raid —
 * raiders' POG-flurry is hype, not spam. Everything non-spam still flags
 * normally.
 */

export interface RaidEventLike {
    tmi_sent_ts?: number | null;
    occurred_at?: string | null;
    username?: string | null;
    viewer_count?: number | null;
}

/** Best-effort epoch-ms timestamp for a raid event (tmi_sent_ts wins). */
export function raidTimestampMs(raid: RaidEventLike | null | undefined): number {
    if (!raid) return NaN;
    const t = Number(raid.tmi_sent_ts);
    if (Number.isFinite(t) && t > 0) return t;
    if (raid.occurred_at) {
        const d = new Date(String(raid.occurred_at)).getTime();
        if (Number.isFinite(d)) return d;
    }
    return NaN;
}

/** Human label for the raid (used in the drop reason/log lines). */
export function raidLabel(raid: RaidEventLike | null | undefined): string {
    if (!raid) return 'raid';
    const who = String(raid.username || '').trim() || '?';
    const viewers = Number(raid.viewer_count);
    return `raid by @${who}${Number.isFinite(viewers) && viewers > 0 ? ` (${viewers} viewers)` : ''}`;
}

/** When `msgTsMs` falls inside `windowMinutes` after any raid in `raids`,
 *  return that raid's label (the suppression reason); else null. Linear scan —
 *  the lists are tiny (a handful of raids per channel per window). */
export function raidHypeReason(
    raids: Array<RaidEventLike | null | undefined> | null | undefined,
    msgTsMs: number,
    windowMinutes: number,
): string | null {
    if (!raids || !raids.length || windowMinutes <= 0 || !Number.isFinite(msgTsMs)) return null;
    const w = Number(windowMinutes) * 60000;
    for (const r of raids) {
        const rt = raidTimestampMs(r);
        if (!Number.isFinite(rt)) continue;
        if (msgTsMs >= rt && msgTsMs - rt <= w) return raidLabel(r);
    }
    return null;
}
