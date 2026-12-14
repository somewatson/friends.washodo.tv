/**
 * Mattermost message attachments — the Slack-compatible shaped blocks Mattermost
 * renders as a styled card (title, colored side-bar, labelled fields) instead of
 * a wall of plain text. Sent via `props.attachments` on the post. Builders stay
 * tiny + pure so every outgoing alert formats consistently.
 */

export interface MmField {
    title: string;
    value: string;
    /** Render this field on the same line as its neighbours. */
    short?: boolean;
}

export interface MmAttachment {
    title?: string;
    text?: string;
    /** Hex color for the attachment's side bar. */
    color?: string;
    fields?: MmField[];
}

/** Brand colors so alerts read at a glance (side-bar on each attachment). */
export const MM_COLORS = {
    red: '#dc2626',
    green: '#16a34a',
    amber: '#d97706',
    blue: '#38bdf8',
    purple: '#a970ff',
    teal: '#0d9488',
} as const;

export function mmColor(name: keyof typeof MM_COLORS): string {
    return MM_COLORS[name] || MM_COLORS.blue;
}

export function mmField(title: string, value: string, short = false): MmField {
    return { title: String(title || ''), value: String(value || '—'), ...(short ? { short: true } : {}) };
}

/** Normalize one-or-more attachments into the payload array. */
export function mmAttachments(opts: MmAttachment | MmAttachment[]): object[] {
    const list = Array.isArray(opts) ? opts : [opts];
    return list
        .filter((a) => a && (a.title || a.text || (a.fields && a.fields.length)))
        .map((a) => {
            const out: Record<string, any> = {};
            if (a.title) out.title = a.title;
            if (a.color) out.color = a.color;
            if (a.text) out.text = a.text;
            if (Array.isArray(a.fields) && a.fields.length) out.fields = a.fields;
            return out;
        });
}

/**
 * Wrap every URL in `text` in inline backticks so Mattermost renders it as
 * monospace text instead of auto-linking it. Used on moderation cards whose
 * quoted chat lines can contain spam/self-promotion links — a reviewer must
 * never be handed a *clickable* dangerous link. Pure + idempotent: a URL that
 * is already inside a code span is left alone; trailing sentence punctuation
 * (`,`, `.`, `)`, …) is left outside the backticks so quotes read naturally.
 */
export function mmEscapeLinks(text: string): string {
    return String(text || '').replace(
        /(?<!`)(https?:\/\/[^\s`<>]+[^\s`<>.,;:!?)]|www\.[^\s`<>]+[^\s`<>.,;:!?)])(?!`)/gi,
        (m: string) => `\`${m}\``,
    );
}

/** First line of a string (for attachment titles that must stay short). */
export function mmShortTitle(text: string, max = 140): string {
    const line = String(text || '').split(/\r?\n/)[0] || 'Message';
    return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
