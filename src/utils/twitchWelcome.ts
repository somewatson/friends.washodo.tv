/**
 * 24/7 First-Timer Welcome — the message washodobot sends when a viewer who has
 * never spoken before says anything in a 24/7 VOD streamer's chat (category
 * "247", bot modded there). Points them at friends.washodo.tv.
 *
 * Config is DB-driven (bot_settings), editable from /warden/bot, and cached
 * for a few seconds exactly like the smalltalk rules. The message builder is a
 * pure function so the runner stays a thin caller and it's unit-testable.
 */

import { twitchPlainText } from './twitchChat';

export const WELCOME_247_SETTINGS_KEYS = {
    enabled: 'welcome247_enabled',
    message: 'welcome247_message',
};

/** Twitch hard cap — the runner truncates with a trailing ellipsis like commands. */
export const WELCOME_MAX_CHARS = 500;

export const DEFAULT_WELCOME_247_MESSAGE =
    'Welcome {name}! 👋 This is a 24/7 VOD channel — replays running around the clock. Stop by friends.washodo.tv and say hi! 🤖';

export interface Welcome247Config {
    enabled: boolean;
    message: string;
}

function freshDefaultConfig(): Welcome247Config {
    return {
        enabled: true,
        message: DEFAULT_WELCOME_247_MESSAGE,
    };
}

let configCache: { at: number, cfg: Welcome247Config } | null = null;
const CONFIG_CACHE_TTL_MS = 15_000;

/** Invalidate the cached welcome config (call after saving settings from the admin). */
export function resetWelcome247Cache(): void {
    configCache = null;
}

/** Load the 24/7 welcome settings from the repository, cached for a few seconds. */
export async function loadWelcome247Config(stateRepo: any): Promise<Welcome247Config> {
    if (configCache && Date.now() - configCache.at < CONFIG_CACHE_TTL_MS) return configCache.cfg;
    const cfg = freshDefaultConfig();
    try {
        if (stateRepo?.getBotSetting) {
            const [enabled, message] = await Promise.all([
                stateRepo.getBotSetting(WELCOME_247_SETTINGS_KEYS.enabled),
                stateRepo.getBotSetting(WELCOME_247_SETTINGS_KEYS.message),
            ]);
            cfg.enabled = enabled ? enabled.value === '1' : cfg.enabled;
            const raw = String(message?.value || '').trim();
            if (raw) cfg.message = raw;
        }
    } catch { /* defaults */ }
    configCache = { at: Date.now(), cfg };
    return cfg;
}

/**
 * Build the chat-ready welcome message. Replaces the `{name}` placeholder with
 * the viewer's display name (falling back to a plain "friend" if absent),
 * strips Twitch-unfriendly formatting and caps length at WELCOME_MAX_CHARS —
 * over-limit text is cut with a trailing ellipsis so it stays Twitch-safe.
 */
export function buildWelcomeMessage(template: string | null | undefined, name: string | null | undefined): string {
    const tpl = String(template || '').trim() || DEFAULT_WELCOME_247_MESSAGE;
    const display = String(name || '').trim();
    const filled = tpl.replace(/\{name\}/g, display || 'friend');
    const plain = twitchPlainText(filled);
    return plain.length > WELCOME_MAX_CHARS ? `${plain.slice(0, WELCOME_MAX_CHARS - 1)}…` : plain;
}
