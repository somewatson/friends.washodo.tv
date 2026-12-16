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
// "yo" with any number of trailing o's and any mash of yo-blocks (yoo, yooo,
// yoyo, yoyoyo, yoyoo, …) — anchored + whole-word so yolo/yellow never match.
// The eyo twin covers the long-o form (eyo, eyoo, eyooo).
const GREETING_WORD_PATTERNS: RegExp[] = [/^(yo+)+$/, /^eyo+$/];
const GREETING_PHRASES = ['good morning', 'good afternoon', 'good evening', 'hey there', 'hi there', 'hello there', 'howdy there'];

const THANKS_WORDS = new Set(['thanks', 'thx', 'ty', 'tyvm', 'thanx']);
const THANKS_PHRASES = ['thank you', 'thank', 'much appreciated'];

const BYE_WORDS = new Set(['bye', 'goodbye', 'cya', 'cyall', 'gtg', 'goodnight', 'gn']);
const BYE_PHRASES = ['see ya', 'see you', 'see you later', 'good night'];

const WELLBEING_PHRASES = ['how are you', 'how are you doing', 'how r u', 'how are you today', 'hows it going', "how's it going", 'whats up', "what's up", 'what you doing', 'hbu'];

const GREETING_REPLIES = ['Heyy hey! 👋', 'Hello hello! 👋', "How's it going? 😄", 'Heyo! o/', 'Oh, hi there! 👋', '👋 Hey, welcome!'];
const THANKS_REPLIES = ['Anytime! 😄', "You're welcome! 👍", 'No worries at all ☺️', 'Happy to help! 🙂'];
const BYE_REPLIES = ['Later! 👋', 'See ya! o/', 'Catch you next time! 👋', 'o7'];
const WELLBEING_REPLIES = ['Chugging along — hbu? ⚡', 'Hanging in there. You? ⚡', 'Living the dream, and you? 😄', 'Just bot stuff — how about you? 🤖'];

const pick = (pool: string[]): string => pool[Math.floor(Math.random() * pool.length)] ?? pool[0] ?? '';

/** Where the greeting GIF is served from (below the public-static root). */
export const GREETING_GIF_PATH = '/images/hey-hey-heyyy.gif';

/** Reply-pool keys used to pick the matching reaction GIF. */
export type GifType = 'greeting' | 'thanks' | 'bye' | 'wellbeing';

export const GIF_TYPES: GifType[] = ['greeting', 'thanks', 'bye', 'wellbeing'];
export const GIF_TYPE_LABELS: Record<GifType, string> = {
    greeting: 'Greeting',
    thanks: 'Thanks',
    bye: 'Bye',
    wellbeing: 'Wellbeing',
};

/** Out-of-the-box GIF paths (greeting ships with the heyyy gif; others upload from /warden/bot). */
export const DEFAULT_GIFS: Record<GifType, string[]> = {
    greeting: [GREETING_GIF_PATH],
    thanks: [],
    bye: [],
    wellbeing: [],
};

/** Which reply pool a chat-back reply came from (used to pick the matching GIF). */
export function classifyReply(reply: string | null | undefined): GifType | null {
    if (!reply) return null;
    if (GREETING_REPLIES.includes(reply)) return 'greeting';
    if (THANKS_REPLIES.includes(reply)) return 'thanks';
    if (BYE_REPLIES.includes(reply)) return 'bye';
    if (WELLBEING_REPLIES.includes(reply)) return 'wellbeing';
    return null;
}

/** True when `reply` came from the greeting pool (kept for tests/back-compat). */
export function isGreetingReply(reply: string | null | undefined): boolean {
    return classifyReply(reply) === 'greeting';
}

/** Is the reaction-GIF feature enabled at all (either platform can send them)? */
export function gifAllowed(cfg: ChatConfig): boolean {
    return cfg.gifOn;
}

/** All serving paths for a reply type from the stored config (may be empty). */
export function gifPathFor(cfg: ChatConfig, type: GifType): string[] {
    return (cfg.gifs[type] || []).filter(Boolean);
}

/** Absolute GIF URL for a reply type — random pick when several are uploaded. */
export function gifUrlFor(cfg: ChatConfig, type: GifType): string | null {
    if (!gifAllowed(cfg)) return null;
    const paths = gifPathFor(cfg, type);
    if (!paths.length) return null;
    const p = paths[Math.floor(Math.random() * paths.length)];
    return p ? (process.env.BASE_URL || 'https://friends.washodo.tv') + p : null;
}

/** Normalized lowercase text with punctuation + mention tokens removed. */
export function normalizeSmalltalk(text: string): string {
    return String(text || '')
        .toLowerCase()
        .replace(/<@!?\d+>/g, ' ')      // Discord mention tokens
        .replace(/@[a-z0-9_.-]+/g, ' ') // Mattermost @username mentions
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
    if ((first && (GREETING_WORDS.has(first) || GREETING_WORD_PATTERNS.some((re) => re.test(first)))) || GREETING_PHRASES.some((p) => norm.startsWith(p))) {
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
    /** Which reply types may carry a reaction GIF (Discord/Mattermost only). */
    gifOn: boolean;
    /** Serving paths per reply type; several can be uploaded and one is picked per reply. */
    gifs: Record<GifType, string[]>;
}

function freshDefaultConfig(): ChatConfig {
    return {
        enabled: true,
        scope: 'any',
        pleasantries: true,
        cooldownSeconds: 60,
        gifOn: false,
        gifs: {
            greeting: [...DEFAULT_GIFS.greeting],
            thanks: [...DEFAULT_GIFS.thanks],
            bye: [...DEFAULT_GIFS.bye],
            wellbeing: [...DEFAULT_GIFS.wellbeing],
        },
    };
}

export const DEFAULT_CHAT_CONFIG: ChatConfig = freshDefaultConfig();

const SETTINGS_KEYS = {
    enabled: 'smalltalk_enabled',
    scope: 'smalltalk_scope',
    pleasantries: 'smalltalk_pleasantries',
    cooldown: 'smalltalk_cooldown',
    gifMode: 'smalltalk_gif_mode',
    gifLegacy: 'smalltalk_gif',
    gifGreeting: 'smalltalk_gif_greeting',
    gifThanks: 'smalltalk_gif_thanks',
    gifBye: 'smalltalk_gif_bye',
    gifWellbeing: 'smalltalk_gif_wellbeing',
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
    const cfg = freshDefaultConfig();
    try {
        if (stateRepo?.getBotSetting) {
            const [enabled, scope, pleasantries, cooldown, gifMode, gifLegacy, gifGreeting, gifThanks, gifBye, gifWellbeing] = await Promise.all([
                stateRepo.getBotSetting(SETTINGS_KEYS.enabled),
                stateRepo.getBotSetting(SETTINGS_KEYS.scope),
                stateRepo.getBotSetting(SETTINGS_KEYS.pleasantries),
                stateRepo.getBotSetting(SETTINGS_KEYS.cooldown),
                stateRepo.getBotSetting(SETTINGS_KEYS.gifMode),
                stateRepo.getBotSetting(SETTINGS_KEYS.gifLegacy),
                stateRepo.getBotSetting(SETTINGS_KEYS.gifGreeting),
                stateRepo.getBotSetting(SETTINGS_KEYS.gifThanks),
                stateRepo.getBotSetting(SETTINGS_KEYS.gifBye),
                stateRepo.getBotSetting(SETTINGS_KEYS.gifWellbeing),
            ]);
            const n = (v: string | null | undefined, def: number) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : def; };
            const num = (v: string | null | undefined) => v === '1';
            // Per-type GIF lists: a JSON array, a legacy single path, '0'/blank
            // (removed) or nothing → empty list.
            const parseGifs = (v: string | null | undefined): string[] => {
                if (!v) return [];
                const raw = String(v).trim();
                if (raw === '0' || raw === '') return [];
                if (raw.startsWith('[')) {
                    try {
                        const arr = JSON.parse(raw);
                        if (Array.isArray(arr)) return arr.filter((x) => typeof x === 'string' && x);
                    } catch { /* fall back to treating it as one path */ }
                }
                return [raw];
            };
            // Explicit on/off wins; back-compat: any enabled mode (all /
            // greetings) or the legacy single toggle counts as on.
            let gifOn = false;
            const modeRaw = gifMode?.value;
            if (modeRaw === 'on' || modeRaw === 'all' || modeRaw === 'greetings' || gifLegacy?.value === '1') {
                gifOn = true;
            }
            cfg.enabled = enabled ? num(enabled.value) : cfg.enabled;
            cfg.scope = scope?.value === 'mentioned' ? 'mentioned' : 'any';
            cfg.pleasantries = pleasantries ? num(pleasantries.value) : cfg.pleasantries;
            cfg.cooldownSeconds = n(cooldown?.value, cfg.cooldownSeconds);
            cfg.gifOn = gifOn;
            // Greeting ships with the heyyy gif by default; an explicit
            // '0'/blank row means "removed" → no gif for greetings.
            const greeting = parseGifs(gifGreeting?.value);
            cfg.gifs.greeting = greeting.length ? greeting : (gifGreeting ? [] : [...DEFAULT_GIFS.greeting]);
            cfg.gifs.thanks = parseGifs(gifThanks?.value);
            cfg.gifs.bye = parseGifs(gifBye?.value);
            cfg.gifs.wellbeing = parseGifs(gifWellbeing?.value);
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
