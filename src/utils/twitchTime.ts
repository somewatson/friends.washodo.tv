/**
 * Twitch time helpers shared by the VOD-picker + internal-clip UI.
 *
 * Twitch reports VOD durations in two shapes: Helix strings like "3h51m30s"
 * (also "51m30s", "30s") and the warden-friendly "HH:MM:SS". Scribe accepts
 * the same forms. Always parse defensively — never throw.
 */

/** "3h51m30s" | "51m30s" | "30s" | "1:02:03" | "1:02:03.5" | 4512 → seconds. */
export function parseTwitchDuration(value: string | number | null | undefined): number {
    const s = String(value == null ? '' : value).trim();
    if (!s) return 0;

    // Bare seconds ("3723" or "3723.5").
    if (/^\d+(\.\d+)?$/.test(s)) return Math.floor(Number(s)) || 0;

    // Colon form (HH:MM:SS / MM:SS / SS, with optional fractional seconds).
    const colon = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:\.(\d+))?$/.exec(s);
    if (colon) {
        const h = Number(colon[1] || 0);
        const m = Number(colon[2] || 0);
        const sec = Number(colon[3] || 0);
        const frac = colon[4] ? Number('0.' + colon[4]) : 0;
        return Math.floor(h * 3600 + m * 60 + sec + frac);
    }

    // Helix "NhMmSs" form.
    const hms = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(s);
    if (hms && (hms[1] || hms[2] || hms[3])) {
        return (Number(hms[1]) || 0) * 3600 + (Number(hms[2]) || 0) * 60 + (Number(hms[3]) || 0);
    }

    return 0;
}

/** 3723 → "1:02:03" (w3-friendly; h:mm:ss always, so Scribe's parser is happy). */
export function formatClock(seconds: number): string {
    const t = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const s = t % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(s).padStart(2, '0');
    return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
