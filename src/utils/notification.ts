// Notification cooldown policy for the live-status check loop.
//
// Regular streamers get "STILL LIVE" reminders on the recurring interval
// (RECURRING_NOTIFICATION_MINUTES, default 180m / 3h). 24/7 streamers
// (category "247") are effectively always on, so reminding them on the same
// cadence would spam every target channel all day. They get a much longer cap
// (default once per day) that applies to the first ping too, so any single
// 24/7 streamer can never trigger more than one notification per 24h window.

export const ALWAYS_ON_CATEGORY = '247';
export const DEFAULT_ALWAYS_ON_NOTIFY_MINUTES = 1440; // once per day

/**
 * Resolve the cooldown (in minutes) a notifier should pass to
 * `stateRepo.shouldNotify` for a given streamer.
 *
 * - 24/7 streamers: ALWAYS_ON_NOTIFY_MINUTES (default 1440), regardless of
 *   whether this is the initial "now LIVE" ping or a recurring reminder.
 * - Everyone else: 0 for the first ping, RECURRING_NOTIFICATION_MINUTES
 *   (default 180) for recurring "STILL LIVE" reminders.
 */
export function resolveCooldownMinutes(category: string | null | undefined, isRecurring: boolean): number {
    if (category === ALWAYS_ON_CATEGORY) {
        return parseInt(process.env.ALWAYS_ON_NOTIFY_MINUTES || String(DEFAULT_ALWAYS_ON_NOTIFY_MINUTES), 10) || DEFAULT_ALWAYS_ON_NOTIFY_MINUTES;
    }
    return isRecurring ? (parseInt(process.env.RECURRING_NOTIFICATION_MINUTES || '180', 10) || 180) : 0;
}
