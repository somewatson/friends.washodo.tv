/**
 * Crew-check (batch collab question) builder — shared by the real live batch
 * and the "Test batch question" button so tests show the exact production
 * formatting. Renders as Mattermost's rich attachment card (the bordered
 * "box" with a color stripe) via `props.attachments`.
 *
 * 24/7 streamers (category "247") never reach this builder: the batch service
 * excludes them at enqueue, because always-on channels don't "go live" and
 * must not trigger (or be counted in) the "more coming?" question.
 */

export interface CrewCheckStreamer {
    displayName: string;
    /**
     * Stable Twitch CDN profile picture (never the signed/expiring live
     * preview). Attached as the card's thumbnail when present.
     */
    profileImageUrl?: string | undefined;
}

export interface CrewCheckContent {
    /** Plain-text message line (goes in the post body, above the card). */
    message: string;
    /** Mattermost attachment objects (go into `props.attachments`). */
    attachments?: any[];
}

function plural(count: number, word: string): string {
    return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/**
 * Build the "So far X and Y are here, more coming?" question.
 * `streamers` are the streamers currently sitting in the batch window.
 */
export function buildCrewCheckContent(
    streamers: CrewCheckStreamer[],
    opts: { sharedChat?: boolean; test?: boolean } = {},
): CrewCheckContent {
    const names = (streamers || [])
        .map((s) => String(s?.displayName || '').trim())
        .filter(Boolean);
    const count = names.length;
    const list = names.length ? names.join(', ') : 'a few streamers';

    const tag = opts.test ? '🧪 [TEST] ' : '';
    const message = `${tag}🎬 **More coming?**`;

    const pretext = opts.sharedChat
        ? `Looks like a shared-chat collab — **${list}** are linked up${names.length ? ` (${plural(count, 'streamer')})` : ''}.`
        : `So far **${list}** are here${names.length ? ` — ${plural(count, 'streamer')} going live` : ''}.`;

    const text = opts.sharedChat
        ? 'Once the window closes, I will post all of those go-live alerts in **one combined roundup** so nobody gets pinged repeatedly.'
        : 'I group the go-live alerts into **one combined roundup post** when the window closes, so nobody gets pinged multiple times.';

    const attachment: any = {
        color: '#a970ff', // Washodo purple
        pretext,
        text,
        fields: names.length ? [{ title: `In the batch (${count})`, value: names.join('\n'), short: true }] : [],
        footer: 'Reply @wardbot yes/no — yes extends the window, no rounds the roundup up now.',
    };
    // Card thumb = the first available streamer's PROFILE picture (stable CDN
    // URL). The live-stream previews were signed/expiring and rendered as a
    // broken image by the time anyone read the message — never attach those.
    const profile = (streamers || []).find((s) => String(s?.profileImageUrl || '').trim());
    if (profile) attachment.thumb_url = String(profile.profileImageUrl).trim();

    return { message, attachments: [attachment] };
}
