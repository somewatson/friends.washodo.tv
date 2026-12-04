import { getEnvPrefix } from './env';

/**
 * Shared chat rendering for a recorded YouTube digest, used by BOTH the
 * Discord command handler and the Mattermost interactive receiver so the two
 * platforms always reply with the exact same wording/order.
 */

/** Friendly reply when no digest has been recorded yet (both platforms). */
export const EMPTY_DIGEST_MESSAGE = '📅 No YouTube digest has been sent yet.';

/**
 * Render a recorded digest as a chat message. `cap` is platform-specific:
 * Discord text messages are limited to 2000 chars (pass 1900), Mattermost
 * allows far more (default 4000, matching the scheduled-digest description
 * cap). Whole lines past the cap are dropped and reported as "…and N more".
 */
export function buildDigestChatMessage(items: any[], cap = 4000): string {
    const lines = (items || []).map((i: any) =>
        `- **${i.title || 'Untitled video'}** — ${i.url || ''} (${i.channel_name || i.channel_id || ''})`);

    let used = 0;
    const fitting: string[] = [];
    for (const line of lines) {
        if (used + line.length + 1 > cap) break;
        fitting.push(line);
        used += line.length + 1;
    }
    const hidden = lines.length - fitting.length;
    const shown = hidden > 0 ? fitting.concat(`…and ${hidden} more`) : fitting;
    return `${getEnvPrefix()}📅 **YouTube Digest**\n${shown.join('\n')}`;
}
