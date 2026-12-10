/**
 * Placeholder detection for `.env` secrets, mirroring scripts/check-env.js.
 *
 * A value like `your_youtube_api_key_here` is NOT a real secret — callers that
 * would send it to a third-party API must treat it as "not configured" and
 * make NO request (that's what spams providers like the YouTube Data API).
 */
const PLACEHOLDER_RE = /your_[a-z0-9_]+_here|your-[a-z0-9-]+\./i;
const BLATANT = /^(password|changeme|change_me|secret|xxx|none)$/i;

export function looksLikePlaceholder(value: string | undefined | null): boolean {
    const v = String(value || '').trim();
    if (!v) return true; // empty reads as a placeholder for the same purpose
    return PLACEHOLDER_RE.test(v) || BLATANT.test(v);
}
