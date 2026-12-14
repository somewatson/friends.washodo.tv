/**
 * Live-alert volume tuning — ALL knobs are DB-driven (bot_settings), effective
 * the next check cycle. The old env vars (RECURRING_NOTIFICATION_MINUTES,
 * ALWAYS_ON_NOTIFY_MINUTES) are gone.
 */

export interface LiveAlertsTuning {
    batchingEnabled: boolean;
    batchWindowMin: number;
    batchThreshold: number;
    recurringMinutes: number;
    alwaysOnMinutes: number;
    /** Per-TARGET cadence for the "friends" recap digest (channel owns the schedule). */
    friendsDigestMinutes: number;
    /** Mattermost chat id for the collab check; '' = fall back to the first target. */
    crewChannel: string;
}

export const LIVE_ALERTS_DEFAULTS: LiveAlertsTuning = {
    batchingEnabled: true,
    batchWindowMin: 15,
    batchThreshold: 2,
    recurringMinutes: 240,
    alwaysOnMinutes: 1440,
    friendsDigestMinutes: 240,
    crewChannel: '',
};

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo));

export const LIVE_TUNING_KEYS: Record<keyof LiveAlertsTuning, string> = {
    batchingEnabled: 'live_batch_enabled',
    batchWindowMin: 'live_batch_window_min',
    batchThreshold: 'live_batch_threshold',
    recurringMinutes: 'recurring_notification_minutes',
    alwaysOnMinutes: 'always_on_notify_minutes',
    friendsDigestMinutes: 'friends_digest_minutes',
    crewChannel: 'live_batch_crew_channel',
};

export async function loadLiveAlertsTuning(stateRepo: any): Promise<LiveAlertsTuning> {
    const get = async (key: string): Promise<string | null> => {
        try {
            const row = await stateRepo?.getBotSetting?.(key);
            return row ? String(row.value ?? '') : null;
        } catch {
            return null;
        }
    };
    const num = (raw: string | null, fallback: number, lo: number, hi: number) => {
        const n = Number(raw);
        return raw !== null && Number.isFinite(n) ? clamp(Math.round(n), lo, hi) : fallback;
    };

    const [enabled, windowMin, threshold, recurring, alwaysOn, friends, crew] = await Promise.all([
        get(LIVE_TUNING_KEYS.batchingEnabled),
        get(LIVE_TUNING_KEYS.batchWindowMin),
        get(LIVE_TUNING_KEYS.batchThreshold),
        get(LIVE_TUNING_KEYS.recurringMinutes),
        get(LIVE_TUNING_KEYS.alwaysOnMinutes),
        get(LIVE_TUNING_KEYS.friendsDigestMinutes),
        get(LIVE_TUNING_KEYS.crewChannel),
    ]);

    return {
        batchingEnabled: enabled !== null ? String(enabled).trim() !== '0' : LIVE_ALERTS_DEFAULTS.batchingEnabled,
        batchWindowMin: num(windowMin, LIVE_ALERTS_DEFAULTS.batchWindowMin, 1, 120),
        batchThreshold: num(threshold, LIVE_ALERTS_DEFAULTS.batchThreshold, 2, 20),
        recurringMinutes: num(recurring, LIVE_ALERTS_DEFAULTS.recurringMinutes, 15, 1440),
        alwaysOnMinutes: num(alwaysOn, LIVE_ALERTS_DEFAULTS.alwaysOnMinutes, 30, 10080),
        friendsDigestMinutes: num(friends, LIVE_ALERTS_DEFAULTS.friendsDigestMinutes, 15, 1440),
        crewChannel: String(crew || '').trim(),
    };
}

export async function saveLiveAlertsTuning(stateRepo: any, input: Partial<LiveAlertsTuning>): Promise<void> {
    const set = (key: string, value: string) => stateRepo?.setBotSetting?.(key, value);
    const tasks: Array<Promise<unknown>> = [];
    if (input.batchingEnabled !== undefined) tasks.push(set(LIVE_TUNING_KEYS.batchingEnabled, input.batchingEnabled ? '1' : '0'));
    if (input.batchWindowMin !== undefined) tasks.push(set(LIVE_TUNING_KEYS.batchWindowMin, String(clamp(Math.round(input.batchWindowMin), 1, 120))));
    if (input.batchThreshold !== undefined) tasks.push(set(LIVE_TUNING_KEYS.batchThreshold, String(clamp(Math.round(input.batchThreshold), 2, 20))));
    if (input.recurringMinutes !== undefined) tasks.push(set(LIVE_TUNING_KEYS.recurringMinutes, String(clamp(Math.round(input.recurringMinutes), 15, 1440))));
    if (input.alwaysOnMinutes !== undefined) tasks.push(set(LIVE_TUNING_KEYS.alwaysOnMinutes, String(clamp(Math.round(input.alwaysOnMinutes), 30, 10080))));
    if (input.friendsDigestMinutes !== undefined) tasks.push(set(LIVE_TUNING_KEYS.friendsDigestMinutes, String(clamp(Math.round(input.friendsDigestMinutes), 15, 1440))));
    if (input.crewChannel !== undefined) tasks.push(set(LIVE_TUNING_KEYS.crewChannel, String(input.crewChannel || '').trim()));
    await Promise.allSettled(tasks);
}

/**
 * Drop live-batch events whose streamer currently has notifications disabled.
 * The batch enqueue is gated on `notify_enabled`, but a toggle can be flipped
 * while the window is open — the flush re-checks so "notify off" stays
 * authoritative at send time (Discord + Mattermost both dispatch from here).
 * Usernames are compared case-insensitively. Pure, exported for tests.
 */
export function filterNotifyEnabled<T extends { username?: string }>(events: T[], notifyEnabledUsernames: Iterable<string>): T[] {
    const allowed = new Set(Array.from(notifyEnabledUsernames || [], (u) => String(u).toLowerCase()));
    return (events || []).filter((ev) => allowed.has(String(ev?.username || '').toLowerCase()));
}
