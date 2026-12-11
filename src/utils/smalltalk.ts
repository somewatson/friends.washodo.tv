/**
 * Small-talk rules — the few friendly phrases the bot answers when someone
 * chats without a command or a bot mention. Shared by the Discord command
 * handler and the Mattermost outgoing-webhook receiver so both platforms behave
 * identically.
 *
 * Rules:
 *  - Only SHORT messages (<= MAX_WORDS words / <= MAX_CHARS chars) are eligible,
 *    so a paragraph that happens to start with "hey" is ignored.
 *  - Priority: thanks > bye > wellbeing question > greeting.
 *  - Broad/non-bot mentions are filtered by the callers before this runs.
 */

const MAX_WORDS = 6;
const MAX_CHARS = 40;

const GREETING_WORDS = new Set(['hello', 'hi', 'hey', 'yo', 'howdy', 'sup', 'morning', 'afternoon', 'evening', 'gday', 'greetings', 'salutations', 'o7', 'eyo']);
const GREETING_PHRASES = ['good morning', 'good afternoon', 'good evening', 'hey there', 'hi there', 'hello there', 'howdy there'];

const THANKS_WORDS = new Set(['thanks', 'thx', 'ty', 'tyvm', 'thanx']);
const THANKS_PHRASES = ['thank you', 'thank', 'much appreciated'];

const BYE_WORDS = new Set(['bye', 'goodbye', 'cya', 'cyall', 'gtg', 'goodnight']);
const BYE_PHRASES = ['see ya', 'see you', 'see you later', 'good night'];

const WELLBEING_PHRASES = ['how are you', 'how are you doing', 'how r u', 'how are you today', 'hows it going', "how's it going", 'whats up', "what's up", 'what you doing', 'hbu'];

const GREETING_REPLIES = ['Heyy hey! 👋', 'Hello hello! 👋', "How's it going? 😄", 'Heyo! o/', 'Oh, hi there! 👋', '👋 Hey, welcome!'];
const THANKS_REPLIES = ['Anytime! 😄', "You're welcome! 👍", 'No worries at all ☺️', 'Happy to help! 🙂'];
const BYE_REPLIES = ['Later! 👋', 'See ya! o/', 'Catch you next time! 👋', 'o7'];
const WELLBEING_REPLIES = ['Chugging along — hbu? ⚡', 'Hanging in there. You? ⚡', 'Living the dream, and you? 😄', 'Just bot stuff — how about you? 🤖'];

const pick = (pool: string[]): string => pool[Math.floor(Math.random() * pool.length)] ?? pool[0] ?? '';

/** Where the greeting GIF is served from (below the public-static root). */
export const GREETING_GIF_PATH = '/images/hey-hey-heyyy.gif';
/** Absolute URL of the greeting GIF for Discord/Mattermost chat-back. */
export function greetingGifUrl(): string {
    return (process.env.BASE_URL || 'https://friends.washodo.tv') + GREETING_GIF_PATH;
}

/** True when `reply` came from the greeting pool (used to attach the GIF only to greetings). */
export function isGreetingReply(reply: string | null | undefined): boolean {
    return Boolean(reply && GREETING_REPLIES.includes(reply));
}

/** Normalized lowercase text with punctuation + mention tokens removed. */
export function normalizeSmalltalk(text: string): string {
    return String(text || '')
        .toLowerCase()
        .replace(/<@!?\d+>/g, ' ')
        .replace(/[.,!?]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Pure rule lookup: returns a reply for eligible phrases, or null. */
export function smalltalkReply(text: string, pleasantries = true): string | null {
    const norm = normalizeSmalltalk(text);
    if (!norm) return null;
    const words = norm.split(' ');
    if (words.length > MAX_WORDS || norm.length > MAX_CHARS) return null;

    const first = words[0];
    if (
        (THANKS_PHRASES.some((p) => norm.startsWith(p)) || (words.length <= 3 && words.some((w) => THANKS_WORDS.has(w))))
        && pleasantries
    ) {
        return pick(THANKS_REPLIES);
    }
    if (BYE_PHRASES.some((p) => norm.startsWith(p)) || (first && BYE_WORDS.has(first))) {
        return pick(BYE_REPLIES);
    }
    if (WELLBEING_PHRASES.some((p) => norm === p || norm.startsWith(p)) && pleasantries) {
        return pick(WELLBEING_REPLIES);
    }
    if ((first && GREETING_WORDS.has(first)) || GREETING_PHRASES.some((p) => norm.startsWith(p))) {
        return pick(GREETING_REPLIES);
    }
    return null;
}

/** Chat-rule settings, editable from /warden/bot. Defaults match the original rules. */
export interface ChatConfig {
    enabled: boolean;
    scope: 'any' | 'mentioned';
    pleasantries: boolean;
    cooldownSeconds: number;
    /** Attach the greeting GIF to greeting replies (Discord/Mattermost only). */
    gifOnGreetings: boolean;
}

export const DEFAULT_CHAT_CONFIG: ChatConfig = { enabled: true, scope: 'any', pleasantries: true, cooldownSeconds: 60, gifOnGreetings: false };

const SETTINGS_KEYS = {
    enabled: 'smalltalk_enabled',
    scope: 'smalltalk_scope',
    pleasantries: 'smalltalk_pleasantries',
    cooldown: 'smalltalk_cooldown',
    gif: 'smalltalk_gif',
};

let configCache: { at: number, cfg: ChatConfig } | null = null;
const CONFIG_CACHE_TTL_MS = 15_000;

/** Invalidate the cached chat config (call after saving settings from the admin). */
export function resetChatConfigCache(): void {
    configCache = null;
}

/** Load chat settings from the repository, cached for a few seconds. */
export async function loadChatConfig(stateRepo: any): Promise<ChatConfig> {
    if (configCache && Date.now() - configCache.at < CONFIG_CACHE_TTL_MS) return configCache.cfg;
    let cfg: ChatConfig = { ...DEFAULT_CHAT_CONFIG };
    try {
        if (stateRepo?.getBotSetting) {
            const [enabled, scope, pleasantries, cooldown, gif] = await Promise.all([
                stateRepo.getBotSetting(SETTINGS_KEYS.enabled),
                stateRepo.getBotSetting(SETTINGS_KEYS.scope),
                stateRepo.getBotSetting(SETTINGS_KEYS.pleasantries),
                stateRepo.getBotSetting(SETTINGS_KEYS.cooldown),
                stateRepo.getBotSetting(SETTINGS_KEYS.gif),
            ]);
            const n = (v: string | null | undefined, def: number) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : def; };
            const num = (v: string | null | undefined) => v === '1';
            cfg = {
                enabled: enabled ? num(enabled.value) : DEFAULT_CHAT_CONFIG.enabled,
                scope: scope?.value === 'mentioned' ? 'mentioned' : 'any',
                pleasantries: pleasantries ? num(pleasantries.value) : DEFAULT_CHAT_CONFIG.pleasantries,
                cooldownSeconds: n(cooldown?.value, DEFAULT_CHAT_CONFIG.cooldownSeconds),
                gifOnGreetings: gif ? num(gif.value) : DEFAULT_CHAT_CONFIG.gifOnGreetings,
            };
        }
    } catch { /* defaults */ }
    configCache = { at: Date.now(), cfg };
    return cfg;
}

/**
 * Rule matcher with a configurable per-channel cooldown so a busy room full of
 * "hello"s doesn't get a reply for every single one. Stateful per key; kept
 * here (not the callers) so both platforms behave identically.
 */
export class Smalltalk {
    private lastReplyAt: Map<string, number> = new Map();
    private enabled = true;
    private pleasantries = true;
    private cooldownMs = 60_000;

    constructor(cooldownSeconds = 60) {
        this.configure({ cooldownSeconds });
    }

    /** Apply settings (enabled / pleasantries / cooldown) — cheap, call per message. */
    configure(opts: { enabled?: boolean, pleasantries?: boolean, cooldownSeconds?: number }): void {
        this.enabled = opts.enabled !== false;
        this.pleasantries = opts.pleasantries !== false;
        this.cooldownMs = Math.max(1, Number(opts.cooldownSeconds) || 60) * 1000;
    }

    maybeReply(text: string, channelKey: string): string | null {
        if (!this.enabled) return null;
        const reply = smalltalkReply(text, this.pleasantries);
        if (!reply) return null;
        const now = Date.now();
        if (now - (this.lastReplyAt.get(channelKey) || 0) < this.cooldownMs) return null;
        this.lastReplyAt.set(channelKey, now);
        if (this.lastReplyAt.size > 200) this.lastReplyAt.clear();
        return reply;
    }
}
