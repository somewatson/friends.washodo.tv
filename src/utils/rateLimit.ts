/**
 * Minimal in-memory sliding-window rate limiter for the auth endpoints
 * (login/signup/password-reset). Process-local is fine: the app runs as a
 * single instance and the limiter only needs to blunt brute-force attempts.
 */
const buckets = new Map<string, number[]>();

const MAX_BUCKETS = 5000;

/**
 * Returns true when the key is within `max` calls per `windowMs`.
 * A rejected call still leaves its slot in the window, so bursty retries
 * stay bounded until the window slides.
 */
export function rateLimitAllow(key: string, max: number, windowMs: number, now: number = Date.now()): boolean {
    const cutoff = now - windowMs;
    const hits = (buckets.get(key) || []).filter((t) => t > cutoff);

    if (hits.length >= max) {
        buckets.set(key, hits);
        return false;
    }
    hits.push(now);
    buckets.set(key, hits);

    // Opportunistic cleanup so the map can't grow without bound: drop buckets
    // whose newest hit has already slid out of the window.
    if (buckets.size > MAX_BUCKETS) {
        for (const k of buckets.keys()) {
            const arr = buckets.get(k);
            if (!arr || arr.length === 0 || arr[arr.length - 1]! < cutoff) buckets.delete(k);
        }
    }
    return true;
}

/** Test hook: forget every limiter bucket (used by suites that sign up a lot). */
export function resetRateLimits(): void {
    buckets.clear();
}
