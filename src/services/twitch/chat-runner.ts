import express from 'express';
import tmi from 'tmi.js';
import dotenv from 'dotenv';
import axios from 'axios';
import { Logger } from '../logger.service';
import { StreamerStateRepository } from '../../streamerStateRepository';
import { GrantRepository } from '../../repositories/grantRepository';
import { TwitchClient } from '../../clients/twitch.client';
import { TwitchChatbotService } from '../twitch-chatbot.service';
import { Smalltalk, loadChatConfig, smalltalkReply } from '../../utils/smalltalk';
import { isCommandAllowed, respondToCommand } from '../command.responder';
import { applyUserStateMod, stripBotMention, twitchPlainText, sameTwitchMessage, evaluateSendDedup } from '../../utils/twitchChat';
import { loadWelcome247Config, buildWelcomeMessage } from '../../utils/twitchWelcome';
import { LlmRepository } from '../../repositories/llmRepository';
import { MattermostNotifier } from '../mattermost.notifier';
import { ErrorReporter } from '../error.reporter';
import { UmamiAnalytics } from '../umami.service';

/**
 * Twitch Chat Runner — a decoupled process (mirrors the Discord bot-runner)
 * that owns the single tmi.js connection:
 *   - joins every tracked Washodo chat and CAPTURES messages into SQLite
 *     (chat_messages), deduping shared-chat mirrors via source-id;
 *   - CHATS ONLY WHERE THE BOT IS MODDED: chat-back, /send and /broadcast all
 *     require the bot to be a moderator in that channel (per our standard, the
 *     crew asks streamers to /mod the bot outside the app — no in-chat ask);
 *   - tracks per-channel mod status (manual overrides from the admin, plus a
 *     Helix "Get Moderated Channels" check with the bot's token) and persists
 *     it so the admin panel can show a "awaiting /mod" ping list;
 *   - exposes an internal HTTP API (/send, /broadcast, /reload, /mod-check, /status).
 *
 * Stays alive across main-app restarts. Anonymous until a chatbot is connected
 * (reading/capturing works anonymously; sending needs the chatbot tokens).
 */

dotenv.config();

const PORT = process.env.TWITCH_CHAT_RUNNER_PORT || 3002;
const DEFAULT_BOT_LOGIN = 'washodobot';
const app = express();
app.use(express.json());

const stateRepo = new StreamerStateRepository();
const grantRepo = new GrantRepository();
const chatbotService = new TwitchChatbotService(stateRepo);
const llmRepo = new LlmRepository();
const smalltalk = new Smalltalk();
// API-backed commands (!status/!streamers/!live/!check/!uptime) need Helix.
const twitchApi = new TwitchClient({
    clientId: process.env.TWITCH_CLIENT_ID || '',
    clientSecret: process.env.TWITCH_CLIENT_SECRET || '',
});

let client: tmi.Client | null = null;
let identity: { login: string, userId: string | null, accessToken: string } | null = null;
let connected = false;
let joinedChannels = new Set<string>();
/** Per-channel: is the bot a moderator here? (from tmi USERSTATE) */
const modStates = new Map<string, boolean>();
/** Per-channel: is this streamer's chat opted into bot participation? (chat_bot) */
const chatEnabled = new Map<string, boolean>();
/** Per-channel: is this a 24/7 VOD streamer (category '247')? Eligible for first-timer welcomes. */
const welcome247Channels = new Set<string>();
/** Per-channel: when the last 24/7 welcome was sent (pacing, ~2-3s apart). */
const lastWelcomeAt = new Map<string, number>();
const WELCOME_PACING_MS = 2500;
let lastMessageAt: number | null = null;
const startedAt = Date.now();

// ---- broadcast dedup (source of truth = what Twitch actually displayed) ----
/** Just-sent, not-yet-echoed messages. The dedup's only send-side input and a
 *  RACE GUARD for the sub-second echo gap — entries expire (TTL), so a message
 *  Twitch drops (no echo ever arrives) stops protecting after a few seconds
 *  and can never block a re-send. Also annotates `kind` on the echo. */
const pendingSends = new Map<string, { text: string, kind: string, at: number }>();
const PENDING_TTL_MS = 10_000;
/** Recent dedup skips (channel, preview, reason) for /status + the Warden card. */
const recentDedups: Array<{ channel: string, preview: string, at: number, reason: string }> = [];
const RECENT_DEDUP_RING = 20;
/** Echo-confirmed bot messages captured this session (for /status). */
let botSendCount = 0;

// ---- reply dedup (commands + chat-back) ------------------------------------
// A single Twitch PRIVMSG can reach onMessage twice inside one process — tmi
// re-emits buffered messages after an IRC reconnect, and an overlapping
// reconnect can briefly leave two live clients. The capture is safe (msg_id
// dedupes the store) but the REPLY path has no guard, so a duplicate delivery
// used to answer the same command/chat-back twice. The msg_id ring is the
// precise guard (a duplicate delivery always reuses the same msg_id); a very
// short reply-TEXT fallback covers the rare no-msg_id message without ever
// swallowing a genuinely new identical request. Entries expire, so a NEW
// identical request still gets its reply.
const REPLY_DEDUP_TTL_MS = 15_000;
/** Near-simultaneous same-reply guard when msg_id is missing (2.5s only). */
const REPLY_TEXT_DEDUP_TTL_MS = 2_500;
const replySeen = new Map<string, number>(); // key → at (ms)
/** Push a dedup-skip onto the /status ring (visible, never silent). */
function noteReplyDedup(room: string, preview: string, reason: string): void {
    recentDedups.push({ channel: room, preview: preview.slice(0, 60), at: Date.now(), reason });
    if (recentDedups.length > RECENT_DEDUP_RING) recentDedups.shift();
}
/** True when `key` was recorded within the given TTL window. */
function recentlySeen(key: string, ttlMs: number): boolean {
    const at = replySeen.get(key);
    if (at == null) return false;
    if (Date.now() - at > ttlMs) { replySeen.delete(key); return false; }
    return true;
}
const replySeenRecently = (key: string) => recentlySeen(key, REPLY_DEDUP_TTL_MS);
const replyTextSeenRecently = (key: string) => recentlySeen(key, REPLY_TEXT_DEDUP_TTL_MS);
function rememberReply(key: string): void { replySeen.set(key, Date.now()); }
const rememberReplyText = rememberReply;
/** Prune stale reply-dedup entries (bounded — never grows unbounded). */
function trimReplySeen(): void {
    const cutoff = Date.now() - REPLY_DEDUP_TTL_MS;
    for (const [k, at] of replySeen) if (at < cutoff) replySeen.delete(k);
    if (replySeen.size > 500) { const oldest = [...replySeen.entries()].sort((a, b) => a[1] - b[1]).slice(0, replySeen.size - 500); for (const [k] of oldest) replySeen.delete(k); }
}

/** A reconnect is already in flight — a second one must wait on it, never
 *  build a parallel tmi client (two live clients = duplicate replies). */
let connectingPromise: Promise<void> | null = null;

// ---- viewer profile enrichment (avatars + display names) -------------------
/** user_id → username waiting to be resolved via Helix (batched, app token). */
const pendingUserLookups = new Map<string, string>();
const pendingLookupAttempts = new Map<string, number>();
/** user_ids we already tried (cached in chat_users_cache or failed) — never re-queue. */
const resolvedUsers = new Set<string>();
const MAX_PENDING_USERS = 2000;
const USER_LOOKUP_MAX_ATTEMPTS = 4;
const USER_FLUSH_MS = 30_000;
const USER_FLUSH_BATCH = 100;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * 24/7 welcome flavor: when enabled (bot_settings welcome247_flavor) and a
 * recap exists for this room, append a short line about what chat has been
 * talking about. Best-effort — any failure falls back to the plain welcome.
 */
async function welcomeFlavorLine(room: string): Promise<string | null> {
    try {
        const flag = await stateRepo.getBotSetting('welcome247_flavor').catch(() => null);
        if (flag?.value !== '1') return null;
        const recap = await llmRepo.getLatestRecap(room);
        const summary = String(recap?.summary || '').trim();
        if (!summary) return null;
        const firstSentence = summary.split(/[.!?]\s/)[0] || summary;
        return `(chat's been: ${firstSentence.slice(0, 120)})`;
    } catch {
        return null;
    }
}

/** Does the message address the bot by @login or @user-id? */
function mentionsBot(text: string, login: string, userId: string | null): boolean {
    const lower = String(text || '').toLowerCase();
    if (lower.includes(`@${String(login || '').toLowerCase()}`)) return true;
    if (userId && lower.includes(`@${String(userId)}`)) return true;
    return false;
}

/**
 * Is this message from a channel moderator / Whisp staff / the broadcaster?
 * Twitch sends the user's current badges on EVERY message (per-message truth,
 * works anonymous, no API call). Stored at capture time so the analysis window
 * can exclude mods — "mods don't get flagged".
 */
function tagsAreModerator(tags: any): boolean {
    if (!tags) return false;
    const userType = String(tags['user-type'] || '');
    if (['mod', 'global_mod', 'admin', 'staff'].includes(userType)) return true;
    const badges = tags?.badges && typeof tags.badges === 'object' ? tags.badges : {};
    const has = (n: string) => badges[n] != null && String(badges[n]) !== '0';
    return has('moderator') || has('broadcaster') || has('staff') || has('admin') || has('global_mod');
}

/**
 * Refresh the joined channels from the DB (tracked Twitch streamers), pace the
 * joins (~1 join / 600ms stays well under the 20 joins/10s limit) and keep the
 * chat_bot participation map in sync.
 */
async function refreshJoinedChannels(): Promise<void> {
    try {
        const streamers = await stateRepo.getStreamers();
        const channels: string[] = [];
        chatEnabled.clear();
        welcome247Channels.clear();
        for (const s of streamers || []) {
            if (!s || String(s.platform || 'twitch') === 'youtube') continue;
            const ch = String(s.username || '').toLowerCase().replace(/^#/, '').trim();
            if (!ch) continue;
            channels.push(ch);
            chatEnabled.set(ch, Number(s.chat_bot) !== 0);
            if (String(s.category || '').toLowerCase() === '247') welcome247Channels.add(ch);
        }
        const desired = new Set(channels);
        // Part channels that are no longer tracked.
        for (const ch of Array.from(joinedChannels)) {
            if (!desired.has(ch) && client && connected) {
                try { client.part(ch); } catch { /* best-effort */ }
                joinedChannels.delete(ch);
            }
        }
        // Join newly tracked channels with gentle pacing.
        for (const ch of desired) {
            if (!joinedChannels.has(ch) && client) {
                try { await client.join(ch); joinedChannels.add(ch); }
                catch { Logger.debug('ChatRunner', `Could not join #${ch}.`); }
                await sleep(600);
            }
        }
        if (joinedChannels.size) Logger.debug('ChatRunner', `Joined ${joinedChannels.size} tracked chats.`);
    } catch (error: any) {
        Logger.error('ChatRunner', `Channel refresh failed | Context: ${error?.message}`);
    }
}

/**
 * The bot may only chat in a channel when the streamer opted in (chat_bot) AND
 * the bot is a moderator there. This is the single gate every outbound chat
 * path (chat-back, /send, /broadcast) must pass.
 */
function canChatIn(channel: string): boolean {
    if (!identity) return false;
    return chatEnabled.get(channel) === true && modStates.get(channel) === true;
}

/**
 * Remember a message we just sent into a channel. RACE GUARD only — the dedup
 * authority is the echo table (what Twitch actually displayed). The entry
 * expires after ~10s; if no echo ever arrives (Twitch dropped the message) it
 * simply stops existing, so it can never hold a re-send hostage.
 */
function noteBotSent(room: string, text: string, kind: string): void {
    const ch = String(room || '').toLowerCase().replace(/^#/, '');
    if (!ch) return;
    pendingSends.set(ch, { text: String(text || ''), kind: String(kind || 'bot'), at: Date.now() });
}

/** Broadcast dedup window (bot_settings.broadcast_dedup_minutes, default 60, clamp 1..1440). */
async function dedupWindowMs(): Promise<number> {
    try {
        const row = await stateRepo.getBotSetting('broadcast_dedup_minutes').catch(() => null);
        const mins = Number(row?.value);
        if (Number.isFinite(mins) && mins > 0) return Math.min(1440, Math.max(1, mins)) * 60_000;
    } catch { /* fall through to the default */ }
    return 60 * 60_000;
}

/**
 * Would sending `text` into `room` repeat a message the bot already displayed
 * there? Ground truth = echo-confirmed bot messages (id desc): the most recent
 * message being the same text, OR the same text within the dedup window. The
 * pendingSends guard covers the sub-second echo gap. Every skip is logged
 * (INFO) and pushed to the /status "recent dedups" ring — a skipped channel is
 * never silent. `force` bypasses the check entirely.
 */
async function isDuplicateSend(room: string, text: string, force?: boolean): Promise<boolean> {
    if (force) return false;
    const trimmed = String(text || '').trim();
    if (!trimmed) return false;
    const windowMs = await dedupWindowMs();
    const now = Date.now();
    let lastMessage: string | null = null;
    let lastAt: number | null = null;
    const windowMessages: Array<{ text: string, at: number }> = [];
    try {
        const rows = await stateRepo.getRecentBotChatMessages(room, { limit: 50 });
        for (const r of rows || []) {
            const at = new Date(String(r.sent_at || '')).getTime();
            if (!Number.isFinite(at)) continue;
            if (lastMessage === null) { lastMessage = String(r.message || ''); lastAt = at; }
            if (at >= now - windowMs) windowMessages.push({ text: String(r.message || ''), at });
        }
    } catch (error: any) {
        Logger.debug('ChatRunner', `Dedup history read failed for #${room} | Context: ${error?.message}`);
    }
    const pending = pendingSends.get(room);
    if (pending && now - pending.at <= PENDING_TTL_MS) windowMessages.push({ text: pending.text, at: pending.at });

    const { duplicate, reason } = evaluateSendDedup({
        text: trimmed,
        lastBotMessage: lastMessage,
        recentWindowMessages: windowMessages.map((w) => w.text),
    });
    if (!duplicate) return false;

    const hit = windowMessages.find((w) => sameTwitchMessage(w.text, trimmed));
    const refAt = (reason === 'last-message' && lastAt != null) ? lastAt : (hit ? hit.at : null);
    const refAgeSec = refAt != null ? Math.max(0, Math.round((now - refAt) / 1000)) : null;
    recentDedups.push({ channel: room, preview: trimmed.slice(0, 60), at: now, reason: reason || 'last-message' });
    if (recentDedups.length > RECENT_DEDUP_RING) recentDedups.shift();
    Logger.info('ChatRunner', `Dedup-skip #${room} — identical to an already-displayed bot message | Context: { reason: ${reason || '?'}, sent: ${refAgeSec != null ? `${refAgeSec}s ago` : 'recently'}, message: ${trimmed.slice(0, 60)} }`);
    return true;
}

/**
 * Reply dedup for a single command/chat-back send. A message can reach onMessage
 * twice in practice — tmi re-emits buffered PRIVMSGs after an IRC reconnect,
 * and (historically) an unguarded reconnect could leave two live clients — and
 * without a guard the bot answered the SAME message twice (the duplicate
 * `!recap` replies). Two layers:
 *   1. in-process: a short-TTL ring of (room, msg_id) — the duplicate delivery
 *      ALWAYS reuses the same msg_id, so this is the precise, safe key. The
 *      reply-TEXT is only used as a very short fallback when msg_id is missing,
 *      so a genuinely new identical request (two users both typing !recap) is
 *      never swallowed;
 *   2. cross-process: an INSERT OR IGNORE claim row in the shared DB, so even
 *      two runners/containers sharing ./data only ever send one reply per
 *      message (the first claims, the rest skip).
 * Returns true when the send should be SKIPPED (already answered), false to
 * proceed. Mirrors the broadcast-dedup visibility: every skip is logged.
 */
async function shouldSkipReply(room: string, msgId: string, replyText: string, kind: string): Promise<boolean> {
    trimReplySeen();
    const hasId = Boolean(String(msgId || '').trim());
    const idKey = hasId ? `msg:${room}:${msgId}` : null;
    const textKey = hasId ? null : `txt:${room}:${replyText}`;
    // 1. In-process ring: same message (or, only for a missing msg_id, the same
    //    reply text within the short fallback window) already answered.
    if ((idKey && replySeenRecently(idKey)) || (textKey && replyTextSeenRecently(textKey))) {
        const reason = idKey && replySeenRecently(idKey)
            ? 'same msg_id already replied (duplicate delivery)'
            : `identical reply already sent (<${Math.round(REPLY_TEXT_DEDUP_TTL_MS / 1000)}s, no msg_id)`;
        noteReplyDedup(room, replyText, `reply-dedup: ${reason}`);
        Logger.debug('ChatRunner', `Reply dedup-skip #${room} | Context: { kind: ${kind}, msg_id: ${msgId || '(none)'}, reason: ${reason} }`);
        return true;
    }
    // 2. Cross-process claim: whoever inserts the row first is the only sender.
    const claimed = await stateRepo.claimChatReply(room, msgId, kind).catch(() => true);
    if (!claimed) {
        noteReplyDedup(room, replyText, 'reply-dedup: already answered by another runner');
        Logger.debug('ChatRunner', `Reply dedup-skip #${room} | Context: { kind: ${kind}, msg_id: ${msgId || '(none)'}, reason: claimed by another runner }`);
        return true;
    }
    // Record the key(s) so a second delivery of the same message is caught
    // in-process too (the claim row alone would be enough; this avoids a DB hit).
    if (idKey) rememberReply(idKey);
    if (textKey) rememberReplyText(textKey);
    if (replySeen.size > 1000) trimReplySeen();
    return false;
}

// ---- viewer profile enrichment (avatars) -----------------------------------

/** Queue a chat participant for a (batched, app-token) Helix user lookup. */
function queueChatterProfile(tags: any): void {
    try {
        const uid = tags?.['user-id'] != null ? String(tags['user-id']) : null;
        if (!uid || !uid.trim()) return;
        if (resolvedUsers.has(uid) || pendingUserLookups.has(uid)) return;
        if (pendingUserLookups.size >= MAX_PENDING_USERS) return;
        const name = String(tags?.username || '').toLowerCase();
        if (!name) return;
        pendingUserLookups.set(uid, name);
    } catch { /* never disturb the message path */ }
}

/**
 * Resolve queued chatters via Helix GET /users (batched, ≤100, app token —
 * works even when the runner is anonymous). Never on the message path, never
 * on the feed poll path. One lookup per unique viewer, forever; transient
 * failures retry on the next tick and give up after a few attempts so a broken
 * API can't make us chase users (they render as initial-letter circles).
 */
async function flushUserLookups(): Promise<void> {
    if (!pendingUserLookups.size) return;
    const batch = Array.from(pendingUserLookups.entries()).slice(0, USER_FLUSH_BATCH);
    try {
        const users = await twitchApi.getUsers(batch.map(([, name]) => name));
        const entries = (users || [])
            .map((u: any) => ({
                user_id: String(u?.id || ''),
                username: String(u?.login || '').toLowerCase(),
                display_name: String(u?.display_name || u?.login || '') || null,
                avatar_url: String(u?.profile_image_url || '') || null,
            }))
            .filter((e: any) => e.user_id);
        if (entries.length) await stateRepo.upsertChatUsers(entries);
        for (const [uid] of batch) {
            resolvedUsers.add(uid);
            pendingUserLookups.delete(uid);
            pendingLookupAttempts.delete(uid);
        }
        if (entries.length) Logger.debug('ChatRunner', `Resolved ${entries.length}/${batch.length} viewer profile(s).`);
    } catch (error: any) {
        Logger.debug('ChatRunner', `Viewer profile flush failed | Context: ${error?.message}`);
        for (const [uid] of batch) {
            const n = (pendingLookupAttempts.get(uid) || 0) + 1;
            if (n >= USER_LOOKUP_MAX_ATTEMPTS) {
                resolvedUsers.add(uid); // give up quietly — initials fallback
                pendingUserLookups.delete(uid);
                pendingLookupAttempts.delete(uid);
            } else {
                pendingLookupAttempts.set(uid, n);
            }
        }
    }
}

/** Seed the in-process "already resolved" guard from the cache (avoids re-querying). */
async function primeResolvedUsers(): Promise<void> {
    try {
        const rows = await stateRepo.getAllChatUserIds().catch(() => []);
        for (const r of rows || []) {
            const id = (r as any)?.user_id;
            if (id) resolvedUsers.add(String(id));
            if (resolvedUsers.size >= MAX_PENDING_USERS * 8) break;
        }
    } catch { /* cache read is best-effort */ }
}

// ---- emote image cache -------------------------------------------------------

/**
 * Refresh the emote image cache: all global emotes + each tracked channel's
 * emotes (sub/channel emotes have per-set CDN URLs). Bounded: one global fetch
 * (~a few pages) + one call per tracked channel, run at boot and every 24h.
 * Failures are logged and retried on the next tick — never blocks chat capture.
 */
async function refreshEmoteCache(): Promise<void> {
    let total = 0;
    try {
        const globals = await twitchApi.getGlobalEmotes();
        if (globals?.length) {
            await stateRepo.upsertChatEmotes(globals.map((e: any) => ({ emote_id: e.id, name: e.name, set_id: e.set_id, image_url: e.image_url })));
            total += globals.length;
        }
        const streamers = (await stateRepo.getStreamers().catch(() => [])) || [];
        const logins = [...new Set(streamers
            .map((s: any) => String(s?.username || '').toLowerCase().replace(/^#/, '').trim())
            .filter(Boolean))];
        if (logins.length) {
            const users = await twitchApi.getUsers(logins);
            for (const u of users || []) {
                if (!u?.id) continue;
                const ch = await twitchApi.getChannelEmotes(String(u.id));
                if (ch?.length) {
                    await stateRepo.upsertChatEmotes(ch.map((e: any) => ({ emote_id: e.id, name: e.name, set_id: e.set_id, image_url: e.image_url })));
                    total += ch.length;
                }
                await sleep(500); // gentle pacing between channels
            }
        }
        Logger.info('ChatRunner', `Emote cache refreshed (${total} entries).`);
    } catch (error: any) {
        Logger.warn('ChatRunner', `Emote cache refresh failed | Context: ${error?.message}`);
    }
}

/**
 * Fire-and-forget bookkeeping for a bot-directed interaction: persist to the
 * interaction log + count in Umami. Never blocks or retries chat delivery —
 * logging is a side effect, exactly like the Discord command handler.
 */
function logInteraction(channel: string, tags: any, kind: 'command' | 'mention' | 'chatback' | 'cooldown_skipped' | 'welcome', message: string, reply: string | null, command?: string | null): void {
    const entry = {
        channel,
        user_id: tags?.['user-id'] != null ? String(tags['user-id']) : null,
        username: tags?.username != null ? String(tags.username) : null,
        display_name: tags?.['display-name'] != null ? String(tags['display-name']) : null,
        kind,
        message: String(message || ''),
        bot_reply: reply,
        command: command || null,
        tmi_sent_ts: tags?.['tmi-sent-ts'] != null ? Number(tags['tmi-sent-ts']) : null,
    };
    stateRepo.logTwitchBotInteraction(entry)
        .catch((error: any) => Logger.debug('ChatRunner', `Interaction log write failed | Context: ${error?.message}`));
    UmamiAnalytics.trackEvent('Twitch Bot Interaction', { channel, kind }, { url: '/chat' })
        .catch(() => { /* analytics is best-effort; never blocks chat */ });
}

/**
 * Tag the captured chat row (by Twitch msg_id) with the reply the bot just
 * sent, so the /chat feed (and the admin history) can show the reply inline
 * under the chatter's message. Fire-and-forget.
 */
function tagChatReply(msgId: string, reply: string | null): void {
    if (!msgId) return;
    stateRepo.tagChatMessageReply(msgId, reply)
        .catch((error: any) => Logger.debug('ChatRunner', `Reply tag failed | Context: ${error?.message}`));
}

async function onMessage(channel: string, tags: any, message: string, self: boolean): Promise<void> {
    lastMessageAt = Date.now();
    const room = String(channel || '').replace(/^#/, '').toLowerCase();
    const msgId = String(tags?.id || '');
    const roomId = tags?.['room-id'] != null ? String(tags['room-id']) : null;
    const sourceRoomId = tags?.['source-room-id'] != null ? String(tags['source-room-id']) : null;
    const sourceId = tags?.['source-id'] != null ? String(tags['source-id']) : null;
    // A message is a shared-chat mirror when its source room differs from the
    // room we're reading. Store + chat-back only from the source room so each
    // unique message is captured once and never answered twice.
    const isSource = !sourceId || !sourceRoomId || sourceRoomId === roomId;

    const messageType = String(tags?.['message-type'] || 'chat');

    // ---- capture OUR OWN messages (echo-confirmed) -------------------------
    // Twitch echoes back the messages it ACCEPTED, so this is the ground truth
    // for the broadcast dedup — never a send-side assumption. Feed-neutral
    // (dedicated table — not the /chat feed or the analysis windows), and it
    // never chats back to ourselves: after capture we're done.
    if (self) {
        if (msgId && room && (messageType === 'chat' || messageType === 'action')) {
            try {
                const text = String(message || '');
                const pending = pendingSends.get(room);
                const kind = (pending && Date.now() - pending.at <= PENDING_TTL_MS && pending.text === text) ? pending.kind : 'bot';
                await stateRepo.recordBotChatMessage(room, text, kind);
                botSendCount += 1;
                Logger.debug('ChatRunner', `Captured own message in #${room} | Context: { kind: ${kind}, message: ${text.slice(0, 60)} }`);
            } catch (error: any) {
                Logger.debug('ChatRunner', `Own-message capture failed | Context: ${error?.message}`);
            }
        }
        return;
    }

    // ---- capture ------------------------------------------------------------
    if (msgId && room && (messageType === 'chat' || messageType === 'action')) {
        try {
            await stateRepo.insertChatMessage({
                msg_id: msgId,
                room_id: roomId,
                channel: room,
                user_id: tags?.['user-id'] != null ? String(tags['user-id']) : null,
                username: tags?.username != null ? String(tags.username) : null,
                display_name: tags?.['display-name'] != null ? String(tags['display-name']) : null,
                message: String(message || ''),
                emotes: tags?.emotes ? JSON.stringify(tags.emotes) : null,
                source_room_id: sourceRoomId,
                source_id: sourceId,
                tmi_sent_ts: tags?.['tmi-sent-ts'] != null ? Number(tags['tmi-sent-ts']) : null,
                badges: tags?.badges && typeof tags.badges === 'object' ? JSON.stringify(tags.badges) : null,
                badge_info: tags?.['badge-info'] != null
                    ? (typeof tags['badge-info'] === 'string' ? tags['badge-info'] : JSON.stringify(tags['badge-info']))
                    : null,
                moderator: tagsAreModerator(tags),
            });
            // Resolve the chatter's avatar/name once, off the message path.
            queueChatterProfile(tags);
        } catch (error: any) {
            Logger.debug('ChatRunner', `Could not store chat message | Context: ${error?.message}`);
        }
    }

    // ---- chat-back (modded + opted-in + source room only) -------------------
    if (!client || !connected || !isSource || !canChatIn(room)) return;

    // ---- 24/7 first-timer welcome (24/7 channel + modded + source room) ----
    // A viewer with NO prior captured message in this channel — and no prior
    // welcome on record — is welcomed exactly once (permanent table survives
    // the 30-day chat prune). On that very first message the welcome REPLACES
    // smalltalk chat-back below; commands still run. Paced ~2.5s per channel.
    let welcomed247 = false;
    if (welcome247Channels.has(room)) {
        try {
            const welcomeCfg = await loadWelcome247Config(stateRepo);
            const userId = tags?.['user-id'] != null ? String(tags['user-id']) : null;
            let skipReason: string | null = null;
            if (!welcomeCfg.enabled) skipReason = 'feature-disabled';
            else if (!userId) skipReason = 'no-user-id';
            else if (await stateRepo.isTwitchUserWelcomed(room, userId)) skipReason = 'already-welcomed';
            else if ((await stateRepo.countUserChatMessages(room, userId, msgId)) > 0) skipReason = 'returning-chatter';
            if (skipReason) {
                Logger.debug('ChatRunner', `24/7 welcome skipped in #${room} | Context: { reason: ${skipReason}, user: ${String(userId || '')} }`);
            } else if (Date.now() - (lastWelcomeAt.get(room) || 0) < WELCOME_PACING_MS) {
                Logger.debug('ChatRunner', `24/7 welcome pacing-skipped in #${room} | Context: { user: ${String(userId || '')} }`);
            } else {
                let welcomeText = buildWelcomeMessage(welcomeCfg.message, tags?.['display-name'] || tags?.username);
                const flavor = await welcomeFlavorLine(room);
                if (flavor) welcomeText = `${welcomeText} ${flavor}`;
                await client.say(room, welcomeText);
                noteBotSent(room, welcomeText, 'welcome');
                lastWelcomeAt.set(room, Date.now());
                tagChatReply(msgId, welcomeText);
                logInteraction(room, tags, 'welcome', message, welcomeText);
                await stateRepo.markTwitchUserWelcomed(room, userId || '', tags?.username != null ? String(tags.username) : null);
                welcomed247 = true;
            }
        } catch (error: any) {
            Logger.debug('ChatRunner', `24/7 welcome evaluation failed in #${room} | Context: ${error?.message}`);
        }
    }

    try {
        const cfg = await loadChatConfig(stateRepo);
        smalltalk.configure(cfg);
        const rawText = String(message || '');
        const login = identity?.login || '';
        const userId = identity?.userId || null;
        const mentioned = mentionsBot(rawText, login, userId);
        // A leading "@washodobot …" is stripped so mentions trigger commands
        // and chat-back exactly like bare text would.
        const text = stripBotMention(rawText, login, userId);
        // Commands take priority: same shared responder as Discord/Mattermost,
        // gated to the Twitch-appropriate set (no !live/!streamers channel
        // hopping, no !setup). Reply in a channel only where the bot is
        // modded, from the source room (never a mirror).
        if (text.startsWith('!')) {
            const m = String(text).match(/^!([^\s!]+)\s*([\s\S]*)$/);
            const keyword = ((m && m[1]) || '').toLowerCase();
            if (isCommandAllowed('twitch', keyword)) {
                const rest = (m && m[2]) || '';
                const args = rest.trim().split(/\s+/).filter(Boolean);
                let reply: string | null = null;
                try {
                    reply = await respondToCommand('twitch', keyword, args, { stateRepo, twitch: twitchApi, llmRepo, channel: room });
                    if (reply && client && connected) {
                        // Twitch chat has no Markdown — drop the **/` markers
                        // the shared responder emits for Discord/Mattermost.
                        const trimmed = reply.length > 500 ? `${reply.slice(0, 497)}…` : reply;
                        const said = twitchPlainText(trimmed);
                        // A duplicate delivery of the same message (tmi re-emit
                        // after reconnect / a briefly-double client) must not be
                        // answered twice — skip the second send, visibly.
                        if (!(await shouldSkipReply(room, msgId, said, 'command'))) {
                            await client.say(room, said);
                            noteBotSent(room, said, 'command');
                            tagChatReply(msgId, said);
                            Logger.info('ChatRunner', `Command replied in #${room} | Context: { command: ${keyword}, msg_id: ${msgId || '(none)'} }`);
                        }
                    }
                } catch (error: any) {
                    Logger.debug('ChatRunner', `Command handling failed in #${room} | Context: ${error?.message}`);
                }
                logInteraction(room, tags, 'command', message, reply, keyword);
            }
            return; // commands answered above; chat-back never fires for them
        }
        // A 24/7 first-timer was just welcomed — that was the reply to this
        // message; don't stack a generic chat-back on top.
        if (welcomed247) return;
        // Chat-back gating from the two independent knobs: an @-addressed
        // greeting needs `mentioned` on; a plain greeting needs `channels` on.
        // (The old single scope select is gone — 'mentioned' maps to
        // channels-off + mentioned-on.) Discord server channel allowlists never
        // apply here; Twitch chat has no per-server surface.
        if (mentioned ? !cfg.mentioned : !cfg.channels) return;
        const pure = smalltalkReply(text, cfg.pleasantries);
        const reply = smalltalk.maybeReply(text, room);
        if (reply) {
            const skip = await shouldSkipReply(room, msgId, reply, 'chatback').catch(() => false);
            if (!skip) {
                try { await client.say(room, reply); noteBotSent(room, reply, 'chatback'); tagChatReply(msgId, reply); }
                catch (error: any) { Logger.debug('ChatRunner', `Chat-back failed in #${room} | Context: ${error?.message}`); }
            }
        }
        // Interaction logging: every chat-back the bot SENDS counts (it talked
        // to someone), even without being @-mentioned; bot-addressed messages
        // that get no reply in return are tagged mention / cooldown_skipped.
        if (reply) {
            logInteraction(room, tags, 'chatback', message, reply);
        } else if (mentioned) {
            const kind = pure ? 'cooldown_skipped' : 'mention';
            logInteraction(room, tags, kind, message, null);
        }
    } catch (error: any) {
        Logger.debug('ChatRunner', `Chat-back evaluation failed | Context: ${error?.message}`);
    }
}

/**
 * Track our own moderation status from tmi USERSTATE (sent on join + changes).
 * USERSTATE is only delivered on JOIN and in response to the bot's own PRIVMSG,
 * and Twitch does not reliably report `mod` on those — so a falsy/missing
 * reading is NEVER trusted to downgrade (it used to flip the bot silent, and
 * the silence suppressed the correcting USERSTATE until a manual re-check).
 * Truthy readings only upgrade; downgrades come solely from the Helix refresh
 * (`refreshModState`: boot, every reconnect, the 10-minute tick, the manual
 * "Re-check mod status" button in /warden/bot).
 */
function trackUserState(channel: string, state: any): void {
    const room = String(channel || '').replace(/^#/, '').toLowerCase();
    if (!room) return;
    const mod = state?.mod === true || Number(state?.mod) === 1 || Boolean(state?.badges?.moderator);
    if (applyUserStateMod(modStates, room, mod) !== 'upgraded') {
        if (!mod) Logger.debug('ChatRunner', `USERSTATE reported NOT-mod in #${room} — ignored (downgrades only via Helix mod refresh).`);
        return;
    }
    Logger.info('ChatRunner', `USERSTATE confirmed mod in #${room}.`);
    if (chatEnabled.has(room) || joinedChannels.has(room)) {
        stateRepo.updateChatModStatus(room, true).catch(() => { /* non-critical */ });
    }
}

/**
 * Channel-point reward redemptions → the grants intake queue. Observation needs
 * no mod status (rewards arrive in chat as USERNOTICE); the runner just
 * captures them idempotently and the main app's grant cron matches accounts.
 */
async function onRewardRedeemed(_channel: string, username: string, rewardType: string, tags: any): Promise<void> {
    try {
        if (String(rewardType || '') !== 'custom') return;
        const msgId = String(tags?.id || '');
        if (!msgId) return;
        const rewardId = String(tags?.['custom-reward-id'] || tags?.['msg-param-reward-id'] || '');
        const rewardTitle = String(tags?.['msg-param-reward-name'] || rewardId || '');
        const inserted = grantRepo.insertChannelPointRedemption({
            msgId,
            channel: String(_channel || '').replace(/^#/, '').toLowerCase() || null,
            userId: tags?.['user-id'] != null ? String(tags['user-id']) : null,
            username: String(username || '').trim() || null,
            rewardId: rewardId || null,
            rewardTitle: rewardTitle || null,
            redeemedAt: new Date().toISOString(),
        });
        if (inserted) {
            Logger.info('ChatRunner', `Captured channel-point redemption: "${rewardTitle}" by @${String(username || '?')}.`);
        }
    } catch (err: any) {
        Logger.debug('ChatRunner', `Redemption capture failed | Context: ${err?.message || err}`);
    }
}

/**
 * Raid notices (tmi 'raided' = USERNOTICE msg-id=raid) → chat_raid_events.
 * Arrives in the channel being raided, needs no mod status — exactly like
 * reward redemptions. The moderation analysis uses these to skip SPAM flags
 * inside the raid-hype window, so a raider POG-flurry never posts a false
 * "Spam batch" card.
 */
function onRaided(channel: string, username: string, viewers: number, tags: any): void {
    try {
        const room = String(channel || '').replace(/^#/, '').toLowerCase();
        if (!room) return;
        stateRepo.recordChatRaid({
            channel: room,
            user_id: tags?.['user-id'] != null ? String(tags['user-id']) : null,
            username: String(username || '').trim() || null,
            display_name: tags?.['display-name'] != null ? String(tags['display-name']) : null,
            viewer_count: Number.isFinite(Number(viewers)) ? Number(viewers) : null,
            tmi_sent_ts: tags?.['tmi-sent-ts'] != null ? Number(tags['tmi-sent-ts']) : null,
        }).catch((err: any) => Logger.debug('ChatRunner', `Raid capture failed | Context: ${err?.message || err}`));
        Logger.info('ChatRunner', `Captured raid into #${room} | Context: { raider: @${String(username || '?')}, viewers: ${String(Number.isFinite(Number(viewers)) ? viewers : '?')} }`);
    } catch (err: any) {
        Logger.debug('ChatRunner', `Raid capture failed | Context: ${err?.message || err}`);
    }
}

/** Build + connect the tmi client with the current identity (or anonymous). */
async function openClient(): Promise<void> {
    identity = await chatbotService.getValidAccessToken();
    const opts: tmi.Options = {
        options: { debug: false },
        connection: { secure: true, reconnect: true },
    };
    if (identity) {
        opts.identity = { username: identity.login, password: `oauth:${identity.accessToken}` };
    }
    const c = new tmi.Client(opts);
    c.on('message', onMessage as any);
    c.on('userstate' as any, (channel: string, state: any) => trackUserState(channel, state));
    c.on('reward-redeemed' as any, async (...args: any[]) => {
        await onRewardRedeemed(String(args[0] || ''), String(args[1] || ''), String(args[2] || ''), args[3] || {});
    });
    c.on('raided' as any, (channel: string, username: string, viewers: number, tags: any) => onRaided(channel, username, viewers, tags));
    // Moderation observation: stamp captured rows as deleted so the analysis
    // window drops messages the streamer's own mod bot already handled. Reactive
    // to when a message is removed — no chat-back, no action, just the stamp.
    c.on('messagedeleted' as any, (channel: string, username: string, deletedMessage: string, userstate: any) => {
        const msgId = String(userstate?.['target-msg-id'] || '');
        const room = String(channel || '').replace(/^#/, '').toLowerCase();
        if (!msgId || !room) return;
        stateRepo.markChatMessageDeleted(msgId, room)
            .then((n) => {
                if (n > 0) Logger.debug('ChatRunner', `Message deleted in #${room} | Context: { msg_id: ${msgId}, user: ${String(username || '?')} }`);
            })
            .catch((error: any) => Logger.debug('ChatRunner', `Delete stamp failed | Context: ${error?.message || error}`));
    });
    // A ban/timeout without a target-msg-id is a PURGE — Twitch retires the
    // (recent) messages of that user, not a single message. Mark them all
    // deleted so a spammer's whole history drops out of the analysis windows.
    c.on('ban' as any, (channel: string, username: string, reason: string, userstate: any) => {
        const room = String(channel || '').replace(/^#/, '').toLowerCase();
        if (!room) return;
        const userId = userstate?.['target-user-id'] != null ? String(userstate['target-user-id']) : null;
        stateRepo.markUserMessagesDeleted(room, userId, username)
            .then((n) => {
                if (n > 0) Logger.debug('ChatRunner', `Purge (#${room} banned @${String(username || '?')}) retired ${n} message(s).`);
            })
            .catch((error: any) => Logger.debug('ChatRunner', `Purge stamp failed | Context: ${error?.message || error}`));
    });
    c.on('timeout' as any, (channel: string, username: string, reason: string, duration: number, userstate: any) => {
        const room = String(channel || '').replace(/^#/, '').toLowerCase();
        if (!room) return;
        const userId = userstate?.['target-user-id'] != null ? String(userstate['target-user-id']) : null;
        stateRepo.markUserMessagesDeleted(room, userId, username)
            .then((n) => {
                if (n > 0) Logger.debug('ChatRunner', `Purge (#${room} timed out @${String(username || '?')}) retired ${n} message(s).`);
            })
            .catch((error: any) => Logger.debug('ChatRunner', `Purge stamp failed | Context: ${error?.message || error}`));
    });
    c.on('connected', (addr: string, port: number) => {
        connected = true;
        Logger.info('ChatRunner', `Connected to Twitch IRC (${addr}:${port})${identity ? ` as @${identity.login}` : ' — anonymous'}.`);
    });
    c.on('disconnected', (reason: string) => {
        connected = false;
        Logger.warn('ChatRunner', `Disconnected from Twitch IRC | Context: ${reason || 'unknown'}`);
        if (client === c) { client = null; }
    });
    client = c;
    await c.connect();
    await refreshJoinedChannels();
    // Authoritative mod state right after (re)join. Join USERSTATEs do not
    // reliably carry the `mod` tag (see trackUserState), so never leave the
    // gate to them alone — the Helix refresh restores true state immediately,
    // also covering the reconnect path used by token refreshes.
    await refreshModState().catch(() => { /* non-critical — the 10-min tick retries */ });
}

/** Build + connect the tmi client with the current identity (or anonymous).
 *  In-flight guarded: overlapping reconnect paths (the 60s token-freshness
 *  tick, the warden /reload, refreshJoinedChannels) can all call this while a
 *  connection is already being established. Without the guard each call builds
 *  a SEPARATE live tmi client — both receive every message and both reply,
 *  which is exactly the "bot replied twice" bug. A concurrent call awaits the
 *  one in flight instead of building a parallel connection. */
async function connectClient(): Promise<void> {
    if (connectingPromise) {
        await connectingPromise;
        return;
    }
    const run = (async () => { await openClient(); })().finally(() => { connectingPromise = null; });
    connectingPromise = run;
    await run;
}

async function reconnect(): Promise<void> {
    const old = client;
    client = null;
    if (old && connected) {
        try { old.disconnect(); } catch { /* ignore */ }
    }
    connected = false;
    joinedChannels.clear();
    modStates.clear();
    await connectClient();
}

/** Keep the identity token fresh; rebuild the client if the account/token changed. */
async function ensureTokenFresh(): Promise<void> {
    try {
        const fresh = await chatbotService.getValidAccessToken();
        if (!fresh && identity) { // chatbot disconnected → drop to anonymous
            Logger.info('ChatRunner', 'Chatbot disconnected — falling back to anonymous capture.');
            await reconnect();
            return;
        }
        if (fresh && (!identity || fresh.login !== identity.login || fresh.accessToken !== identity.accessToken)) {
            Logger.info('ChatRunner', `Chatbot identity refreshed (${fresh.login}). Reconnecting…`);
            await reconnect();
        }
    } catch (error: any) {
        Logger.debug('ChatRunner', `Token freshness check failed | Context: ${error?.message}`);
    }
}

// ---- internal API -----------------------------------------------------------

app.post('/send', async (req, res) => {
    const { channel, message, force } = req.body || {};
    if (!channel || !message) return res.status(400).json({ error: 'Missing channel or message' });
    if (!client || !connected) return res.status(503).json({ error: 'Chat runner not connected' });
    if (!identity) return res.status(400).json({ error: 'No chatbot connected — sending requires chat:edit' });
    const ch = String(channel).toLowerCase().replace(/^#/, '');
    if (!canChatIn(ch)) {
        return res.status(403).json({ error: `Not modded in #${ch} (or chat participation off)` });
    }
    const msg = String(message);
    // Don't post a message identical to one the bot already displayed in this
    // chat (this moment, or within the dedup window) — unless forced.
    if (await isDuplicateSend(ch, msg, force === true || force === 1)) {
        return res.json({ success: true, deduped: true, reason: 'identical to an already-displayed bot message' });
    }
    try {
        await client.say(ch, msg);
        noteBotSent(ch, msg, 'send');
        stateRepo.bumpNotificationVolume('chat', 'message').catch(() => { /* non-critical */ });
        res.json({ success: true });
    } catch (error: any) {
        res.status(500).json({ error: error?.message || String(error) });
    }
});

app.post('/broadcast', async (req, res) => {
    const { text, channels, force } = req.body || {};
    const body = String(text || '').trim();
    const list = Array.isArray(channels) ? channels : [];
    if (!body || !list.length) return res.status(400).json({ error: 'Missing text or channels' });
    if (!client || !connected) return res.status(503).json({ error: 'Chat runner not connected', sent: [], deduped: [], skipped: [], failed: [] });
    if (!identity) return res.status(400).json({ error: 'No chatbot connected — broadcasts require chat:edit', sent: [], deduped: [], skipped: [], failed: [] });

    const unique = [...new Set(list
        .map((c: any) => String(c || '').toLowerCase().replace(/^#/, '').trim())
        .filter(Boolean))];
    const sent: string[] = [];
    const deduped: string[] = [];      // exact same message already shown in this chat
    const skipped: string[] = [];      // not modded (or participation off) → per standard, don't chat
    const failed: { channel: string, error: string }[] = [];
    for (const ch of unique) {
        if (!canChatIn(ch)) {
            skipped.push(ch);
            continue;
        }
        const msg = body.length > 500 ? `${body.slice(0, 497)}…` : body;
        if (await isDuplicateSend(ch, msg, force === true || force === 1)) {
            deduped.push(ch);
            continue;
        }
        try {
            await client.say(ch, msg);
            noteBotSent(ch, msg, 'broadcast');
            sent.push(ch);
        } catch (error: any) {
            failed.push({ channel: ch, error: error?.message || String(error) });
            Logger.debug('ChatRunner', `Broadcast to #${ch} failed | Context: ${error?.message}`);
        }
        // Mods are exempt from the 20/30s bucket; 1s spacing still keeps us tidy.
        await sleep(1000);
    }
    stateRepo.bumpNotificationVolume('chat', 'broadcast').catch(() => { /* non-critical */ });
    Logger.info('ChatRunner', `Broadcast → sent ${sent.length}, deduped ${deduped.length} (already shown), skipped ${skipped.length} (not modded), failed ${failed.length}.`);
    res.json({ sent, deduped, skipped, failed, sentCount: sent.length, dedupedCount: deduped.length, skippedCount: skipped.length, failedCount: failed.length });
});

app.post('/reload', async (_req, res) => {
    try {
        await reconnect();
        res.json({ success: true, authenticated: Boolean(identity), channelCount: joinedChannels.size });
    } catch (error: any) {
        res.status(500).json({ error: error?.message || String(error) });
    }
});

/**
 * Re-derive per-channel mod state from the two trustworthy sources and persist
 * it: (1) manual admin overrides (mod_override 1/2 — always win), (2) Twitch's
 * Helix API "Get Moderated Channels" called with the bot's own user token
 * (needs the user:read:moderated_channels scope; until the bot is re-authorized
 * it 401s and we fall back to overrides only).
 */
async function refreshModState(): Promise<{ modded: string[]; awaiting: string[] }> {
    // Snapshot for the change-diff log below — this refresh is the ONLY
    // authority that can flip a channel's mod state, so any movement here is
    // either a real change (bot demodded) or a healed stale USERSTATE reading.
    const prev = new Map(modStates);
    const modded: string[] = [];
    const awaiting: string[] = [];
    const overrides = new Map<string, number>();
    try {
        for (const r of (await stateRepo.getChatModOverrides()) || []) {
            const room = String(r.username || '').toLowerCase().replace(/^#/, '').trim();
            if (room) overrides.set(room, Number(r.mod_override) || 0);
        }
    } catch { /* best-effort */ }

    for (const [room, mode] of overrides) {
        const mod = mode === 1;
        modStates.set(room, mod);
        (mod ? modded : awaiting).push(room);
    }

    try {
        const tok = await chatbotService.getValidAccessToken();
        if (!tok?.accessToken || !tok?.userId) {
            Logger.warn('ChatRunner', 'Mod state: no chatbot identity connected — relying on manual overrides only.');
        } else {
            const res = await axios.get('https://api.twitch.tv/helix/moderation/channels', {
                params: { user_id: tok.userId, first: 100 },
                headers: {
                    Authorization: `Bearer ${tok.accessToken}`,
                    'Client-Id': process.env.TWITCH_CLIENT_ID || '',
                },
                timeout: 10000,
            });
            const moderated = new Set((res.data?.data || []).map((d: any) =>
                String(d.broadcaster_login || d.user_login || '').toLowerCase().replace(/^#/, '').trim()).filter(Boolean));
            Logger.info('ChatRunner', `Get Moderated Channels: @${tok.login} moderates ${moderated.size} channel(s): [${[...moderated].join(', ')}]`);
            for (const [room, enabled] of Array.from(chatEnabled.entries())) {
                if (!enabled || overrides.has(room)) continue;
                const mod = moderated.has(room);
                modStates.set(room, mod);
                await stateRepo.updateChatModStatus(room, mod).catch(() => { /* non-critical */ });
                (mod ? modded : awaiting).push(room);
            }
        }
    } catch (error: any) {
        const status = error?.response?.status;
        const msg = String(error?.response?.data?.message || error?.message || error);
        if (status === 401 || /scope|authoriz|missing/i.test(msg)) {
            Logger.warn('ChatRunner', `Mod API unavailable (${status || 'err'}): ${msg} — re-authorize the bot on /warden/bot for user:read:moderated_channels, or set per-channel overrides on /warden/streamers.`);
        } else {
            Logger.warn('ChatRunner', `Mod API failed | Context: ${msg}`);
        }
    }
    // Report any corrected states: real changes (a streamer demodded the bot)
    // AND healed stale readings (a join/reconnect USERSTATE had flipped a
    // modded room to silent). Silence here == nothing moved.
    const changed: string[] = [];
    for (const [room, current] of modStates.entries()) {
        const wasModded = prev.get(room) === true;
        if (wasModded === current) continue;
        changed.push(current ? `${room} → MODDED (healed stale / newly confirmed)` : `${room} → not modded (demodded)`);
    }
    if (changed.length) Logger.info('ChatRunner', `Mod refresh changed: ${changed.join(', ')}.`);

    return { modded, awaiting };
}

app.post('/mod-check', async (_req, res) => {
    try {
        if (!client || !connected) return res.status(503).json({ error: 'Chat runner not connected' });
        await refreshJoinedChannels(); // keep the chat_bot participation map current
        const me = identity?.login ? String(identity.login).toLowerCase() : '';
        const { modded, awaiting } = await refreshModState();
        const checked = [...modded, ...awaiting];
        Logger.info('ChatRunner', `Mod re-check: login=${me || '(anonymous)'}, ${checked.length} → ${modded.length} modded, ${awaiting.length} awaiting.`);
        res.json({ success: true, authenticated: Boolean(me), login: me || null, checked, modded, awaitingMod: awaiting });
    } catch (error: any) {
        res.status(500).json({ error: error?.message || String(error) });
    }
});

app.get('/status', (_req, res) => {
    const modded = Array.from(modStates.entries()).filter(([, m]) => m).map(([ch]) => ch).sort();
    res.json({
        status: 'online',
        connected,
        authenticated: Boolean(identity),
        login: identity?.login || null,
        anonymous: !identity,
        channelCount: joinedChannels.size,
        moddedChannels: modded,
        awaitingMod: Array.from(chatEnabled.entries()).filter(([ch]) => chatEnabled.get(ch) && modStates.get(ch) !== true).map(([ch]) => ch).sort(),
        channels: Array.from(joinedChannels).sort(),
        lastMessageAt,
        botSendCount,
        recentDedups: Array.from(recentDedups).map((d) => ({ channel: d.channel, preview: d.preview, reason: d.reason, ageSec: Math.max(0, Math.round((Date.now() - d.at) / 1000)) })),
        uptimeMs: Date.now() - startedAt,
    });
});

async function bootstrap() {
    Logger.info('ChatRunner', 'Bootstrapping Twitch Chat Runner...');

    // Start the internal API FIRST so a healthcheck (GET /status) measures
    // runner liveness only, not Twitch connectivity.
    const server = app.listen(PORT, () => {
        Logger.info('ChatRunner', `Internal API listening on port ${PORT}`);
    });

    try {
        await stateRepo.init();
        await grantRepo.init();
        await llmRepo.init();
        // Surface this process's errors to the Mattermost 'errors' channel too
        // (throttled): process hooks + every ERROR-level log line. Our own
        // posting failures are excluded so a broken channel can't loop.
        const errMm = new MattermostNotifier(stateRepo);
        ErrorReporter.init(errMm).installProcessHooks();
        Logger.forwardErrorsTo((type, message) => {
            if (type === 'MattermostNotifier' || type === 'ErrorReporter') return;
            ErrorReporter.report(type, message);
        });
        await connectClient(); // connectClient also runs the Helix mod refresh

        // Viewer enrichment: prime the resolver from the cache, fire the emote
        // cache refresh, and run the first profile flush. All fire-and-forget —
        // enrichment must never block the chat connection.
        primeResolvedUsers()
            .then(() => flushUserLookups())
            .catch(() => { /* non-critical */ });
        refreshEmoteCache().catch(() => { /* non-critical — 24h tick retries */ });

        // Daily retention prune: 30-day raw chat window + 180-day interaction log.
        setInterval(() => {
            stateRepo.pruneChatMessages(30).then((n) => {
                if (n > 0) Logger.info('ChatRunner', `Pruned ${n} chat message(s) older than 30 days.`);
            }).catch(() => { /* non-critical */ });
            stateRepo.pruneChatBotMessages(30).then((n) => {
                if (n > 0) Logger.info('ChatRunner', `Pruned ${n} echo-confirmed bot message(s) older than 30 days.`);
            }).catch(() => { /* non-critical */ });
            stateRepo.pruneTwitchBotInteractions(180).then((n) => {
                if (n > 0) Logger.info('ChatRunner', `Pruned ${n} bot interaction(s) older than 180 days.`);
            }).catch(() => { /* non-critical */ });
            stateRepo.pruneChatRaidEvents(48).then((n) => {
                if (n > 0) Logger.info('ChatRunner', `Pruned ${n} raid event(s) older than 48h.`);
            }).catch(() => { /* non-critical */ });
            stateRepo.pruneChatReplyClaims(7).then((n) => {
                if (n > 0) Logger.info('ChatRunner', `Pruned ${n} reply-dedup claim(s) older than 7 days.`);
            }).catch(() => { /* non-critical */ });
        }, 24 * 3600 * 1000).unref();

        // Profile enrichment tick (avatars via batched Helix lookups).
        setInterval(() => { flushUserLookups().catch(() => { /* non-critical */ }); }, USER_FLUSH_MS).unref();
        // Emote cache refresh (~daily): global + per-channel image URLs.
        setInterval(() => { refreshEmoteCache().catch(() => { /* non-critical */ }); }, 24 * 3600 * 1000).unref();

        // Periodic channel resync (streamers added/removed in the admin) + token freshness.
        setInterval(() => { refreshJoinedChannels().catch(() => { /* non-critical */ }); }, 60000).unref();
        setInterval(() => { ensureTokenFresh().catch(() => { /* non-critical */ }); }, 60000).unref();

        // Authoritative mod refresh every 10 min — the automatic version of the
        // Warden "Re-check mod status" button. USERSTATE can only upgrade mod
        // state, so this tick is what heals stale readings and catches real
        // de-mods without a human having to notice the bot went quiet.
        setInterval(() => {
            refreshJoinedChannels()
                .then(() => refreshModState())
                .catch(() => { /* non-critical — next tick retries */ });
        }, 10 * 60 * 1000).unref();
    } catch (error) {
        Logger.error('ChatRunner', 'Bootstrap failed:', error);
        try { server.close(); } catch { /* ignore */ }
        process.exit(1);
    }
}

bootstrap();
