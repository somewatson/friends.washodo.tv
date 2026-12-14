// Notification cooldown policy for the live-status check loop.
//
// Regular streamers get "STILL LIVE" reminders on the recurring interval
// (DB-driven `recurring_notification_minutes`, default 240m / 4h). 24/7
// streamers (category "247") are effectively always on, so they're capped at
// one notification per 24h window (DB-driven `always_on_notify_minutes`,
// default 1440) applying to the first ping too.

export const ALWAYS_ON_CATEGORY = '247';
export const DEFAULT_ALWAYS_ON_NOTIFY_MINUTES = 1440; // once per day
export const DEFAULT_RECURRING_NOTIFY_MINUTES = 240;  // every 4h

/**
 * Visual count for the "Still live" recap title: one ★ per streamer with the
 * number always shown (★ 1, ★★ 2, ★★★ 3, …). Zero yields an empty string.
 */
export function starCount(count: number): string {
    const n = Math.max(0, Math.round(Number(count) || 0));
    return n > 0 ? `${'★'.repeat(n)} ${n}` : '';
}

export interface CooldownTuning {
    recurringMinutes: number;
    alwaysOnMinutes: number;
    /**
     * Interval for the channel-owned "friends" recap digest (per-target recap
     * cadence, kind 'friends'). Optional: callers that only deal with solo
     * pings / the 24/7 recap don't need it.
     */
    friendsDigestMinutes?: number;
}

const DEFAULT_TUNING: CooldownTuning = {
    recurringMinutes: DEFAULT_RECURRING_NOTIFY_MINUTES,
    alwaysOnMinutes: DEFAULT_ALWAYS_ON_NOTIFY_MINUTES,
};

/**
 * Resolve the cooldown (in minutes) a notifier should pass to
 * `stateRepo.shouldNotify` for a given streamer. Tuning comes from the caller
 * (loaded from bot_settings once per check cycle) — never from env.
 *
 * - 24/7 streamers: alwaysOnMinutes (default 1440), regardless of whether this
 *   is the initial "now LIVE" ping or a recurring reminder.
 * - Everyone else: 0 for the first ping, recurringMinutes (default 240) for
 *   recurring "STILL LIVE" reminders.
 */
export function resolveCooldownMinutes(category: string | null | undefined, isRecurring: boolean, tuning?: CooldownTuning): number {
    const t = { ...DEFAULT_TUNING, ...(tuning || {}) };
    if (category === ALWAYS_ON_CATEGORY) {
        return t.alwaysOnMinutes;
    }
    return isRecurring ? t.recurringMinutes : 0;
}
