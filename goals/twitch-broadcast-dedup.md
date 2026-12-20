# Twitch chat broadcast dedup — don't repeat the same message

Goal: stop the Twitch chatbot (`washodobot`) from re-sending a broadcast or
greeting into a chat where it has already just said the exact same message —
while making every skipped chat **loud and labeled** so "0 sent" is never a
mystery. Dedup is decided by **what actually appeared in the chat** (Twitch's
IRC echo of our own messages), not by a self-reported "we called `client.say`"
ledger.

Status: **Implemented (2026-12-20)** — design converged with the user in
review (the ground-truth source is Twitch's IRC echo of our own accepted
messages, never a send-side ledger). Full suite green (736 tests), `npm run
lint` clean, `npm run build` clean. The chat-runner is a decoupled pm2 app
(`washodo-ward-twitch-chat`, `watch: false`) — restart it manually to load the
new code: `pm2 restart washodo-ward-twitch-chat` (and the web app
`washodo-ward` for the index/routes changes).

## Problem

Broadcasts go: `/warden/broadcasts` (Test Now) and the announcement crons →
`executeBroadcast` → `TwitchChatClient.broadcast(text, channels)` →
chat-runner `POST /broadcast` → one `client.say` per modded channel. There is
**no dedup anywhere**, so repeated triggers (scheduled cron + Test Now, or a
restart re-send) push the identical text back into each chat. Observed spam in
production:

```
washodobot: See who's live across the Washodo crew — one hub, all the chats ➜ friends.washodo.tv 👀
washodobot: See who's live across the Washodo crew — one hub, all the chats ➜ friends.washodo.tv 👀
… (interleaved with other bot messages, then the same broadcast again) …
washodobot: See who's live across the Washodo crew — one hub, all the chats ➜ friends.washodo.tv 👀
washodobot: See who's live across the Washodo crew — one hub, all the chats ➜ friends.washodo.tv 👀
```

Two design traps the plan must avoid:

1. **A self-reported ledger is the wrong source of truth.** `client.say()`
   resolves when the message is written to the IRC socket, not when Twitch
   accepts and renders it. If Twitch silently drops a message, a send-side
   ledger still says "sent" → every later identical broadcast is skipped even
   though the chat never saw it → the bot goes silent on that message. This is
   the "always think it has and always avoid sending" failure.
2. **The runner currently keeps no record of its own messages at all** —
   `onMessage` returns early on `self`, so there is nothing to check against.

## Decisions (locked)

| Piece | Decision |
|---|---|
| Source of truth | **The actual Twitch chat.** Twitch echoes the bot's own accepted messages back over IRC (`self: true` in tmi.js). The runner captures those echoes into a dedicated table; dedup reads *that* history. A dropped message never echoes → never registers → the next identical send still goes out. |
| Capture | In `onMessage`, a **capture-only arm for self messages**: store the echoed message, then `return`. Chat-back / smalltalk / 24/7 welcome / commands still skip self — we never reply to ourselves. |
| Storage | New `chat_bot_messages` table (**echo-confirmed bot messages only**). Feed-neutral: does **not** touch the public `/chat` feed or the moderation/recap analysis windows. Written from IRC echoes, never from `client.say`. |
| Dedup rule | Skip a channel when the **most recent echo-confirmed bot message** there is the same text (normalized), **or** the exact same text was echo-confirmed there within `broadcast_dedup_minutes`. |
| Text equality | `sameTwitchMessage(a, b)` — trim + collapse whitespace + case-insensitive compare (pure util in `src/utils/twitchChat.ts`). |
| Window | `bot_settings.broadcast_dedup_minutes`, default **60**, clamp 1–1440. A scheduled hourly broadcast still fires once/hour (strict `>`). |
| Scope | Applies to **`/broadcast` AND `/send`** (go-live greeting, YouTube live ping). Chat-back/commands are replies to a specific message — excluded. |
| Force override | `force: true` bypasses dedup per call ("Force re-send (ignore dup check)" checkbox next to Test Now on `/warden/broadcasts`). Never persisted. |
| Race guard | In-memory `pendingSends` map (channel → `{text, kind, at}`) set on every successful send, **~10s TTL**. Closes the sub-second echo gap so two near-simultaneous triggers can't double-send, and annotates `kind` on the echo. It **never writes the DB** and **expires** — this is the only place send-side data influences dedup, and only for seconds. |
| Anti-silence | No echo row → no dedup. Recheck after restart reads persisted echo history, so we don't replay within the window, but can never invent a send that didn't happen. |
| Surfacing | Dedup is a **distinct labeled outcome**, never folded into `skipped (not modded)` or `failed`: a `deduped` result bucket + `dedupedCount`, per-channel **INFO** skip logs (`Broadcast dedup-skip #ch — identical to our last chat (Ns ago): "…preview…" [reason]`), `recentDedups` on `GET /status` (channel · preview · age · reason) surfaced on the Warden 🤖 Chatbot status card, `· N deduped` in the announcement `last_sent_summary` on `/warden/broadcasts`, and Test Now flashing the **actual** send summary (e.g. `📡 6 chat(s) · 4 deduped · 2 skipped`). |
| Interleaving | Simplifies to intent: the check is "was this exact text already in the chat from us" (recent bot message or window) — a welcome or viewer chat **between** repeats does not reset it, because that's exactly the observed spam pattern. |

## Schema

```sql
CREATE TABLE IF NOT EXISTS chat_bot_messages (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    channel  TEXT NOT NULL,   -- lowercase room, no '#'
    message  TEXT NOT NULL,   -- the exact text Twitch echoed (what was displayed)
    kind     TEXT NOT NULL,   -- 'broadcast' | 'send' | 'chatback' | 'command' | 'welcome' | 'bot'
    sent_at  TEXT NOT NULL    -- ISO; when the echo was captured
);
CREATE INDEX IF NOT EXISTS idx_chat_bot_messages_channel ON chat_bot_messages (channel, id);
```

`kind` is annotated from `pendingSends` (echo of a text we just sent takes that
send's kind; otherwise `'bot'`). Pruned daily alongside the other retention
ticks (30 days — everything the dedup window can ever need).

## Implementation steps

1. [x] **Repo** (`src/streamerStateRepository.ts`)
     - `init()`: create `chat_bot_messages` + index (fresh CREATE, no ALTER ordering concern).
     - `recordBotChatMessage(channel, message, kind)` — called from the echo capture only.
     - `getRecentBotChatMessages(channel, opts)` (newest-first, optional `sinceIso` + `limit`) — powers both the last-message and window checks from the (channel, id) index.
     - `pruneChatBotMessages(days)`.
2. [x] **Util** (`src/utils/twitchChat.ts`)
     - `sameTwitchMessage(a, b)` — normalization + comparison (pure, unit-testable).
     - `evaluateSendDedup({ text, force, lastBotMessage, recentWindowMessages })` — the pure decision (`last-message` / `recent-window` / none).
3. [x] **Chat runner** (`src/services/twitch/chat-runner.ts`)
     - `onMessage`: self/echo branch — `recordBotChatMessage` (kind from `pendingSends` annotator), then `return` (no chat-back on self).
     - `pendingSends` map set in `noteBotSent(room, text, kind)` after every successful `client.say` (welcome, command reply, chat-back, `/send`, `/broadcast`), ~10s TTL.
     - `dedupWindowMs()` from `bot_settings.broadcast_dedup_minutes` (default 60, clamp 1–1440).
     - `isDuplicateSend(channel, text, force)` — echo-confirmed last-message/window check via `evaluateSendDedup`; INFO skip log with reason + message age; fills the `/status` ring.
     - `/broadcast`: `force` from body, `deduped` bucket + `dedupedCount`, per-channel INFO skip log, INFO summary (`sent N · dedup N · skipped N (not modded) · failed N`).
     - `/send`: same dedup; skip → `{ success: true, deduped: true, reason }`.
     - `/status`: `recentDedups` ring (channel, preview, reason, ageSec) + echo-captured `botSendCount`.
     - Daily prune tick adds `pruneChatBotMessages(30)`.
4. [x] **Proxy client** (`src/clients/twitch_chat.client.ts`)
     - `broadcast(text, channels, opts?: { force })` threads `deduped`/`dedupedCount` through.
     - `sendMessage` logs a distinct "duplicate — skipped" line instead of "Sent".
5. [x] **Main app** (`src/index.ts`)
     - `triggerSingleBroadcast` / `executeBroadcast` accept `{ force }`, return the summary; summary adds `· N deduped`.
6. [x] **Routes** (`src/routes/warden.routes.ts`)
     - `POST /api/admin/announcements/:id/test` reads `{ force }`, flashes the actual send summary (`{summary}`).
7. [x] **Warden UI**
     - `views/admin/broadcasts.ejs`: "Force re-send" checkbox beside Test Now (sets `{ force: true }` on the row's button) + a one-line dedup explainer.
     - `views/admin/llm.ejs`: "🛡️ Recent broadcast dedup-skips" readout under the 🤖 Chatbot status card (channel · preview · reason · age) with a plain-text empty state.

## Tests

- [x] `tests/chatBotMessages.test.ts` — repo ledger: echo record + `getRecentBotChatMessages` (newest-first, `sinceIso` window filter, channel normalization) + prune (backdated row removed, recent kept).
- [x] `tests/twitchChat.util.test.ts` — `sameTwitchMessage` (whitespace/case/trim/empty) + `evaluateSendDedup` (last-message · recent-window · new text · force bypass · empty payload).
- [x] `npm run lint` → `npm run build` → `npm test` green (84 suites / 736 tests).

## Verification

- Broadcast same announcement twice within `broadcast_dedup_minutes` → second run reports `deduped`, chat shows the text once.
- Change the announcement text → sends again.
- Test Now with "Force re-send" checked → sends regardless, logs bypass at INFO.
- Admin surfaces: `/warden/broadcasts` `last_sent_summary` shows `· N deduped`; `/warden/llm` card shows the recent skips; runner INFO lines name channel + age + reason.
- Greeting /send path (go-live "🔴 X is live — come hang out!") dedups against its own repeat within the window.

## Deferred / done-later

- Deduping chat-back/smalltalk replies against recent identical bot messages
  (replies are tied to a specific user message; a different trigger, revisit if
  the crew ever sees chat-back spam).
- Surfacing the bot's own messages in `/warden/chat-history` for debugging (the
  data now exists in `chat_bot_messages`; add a tab later if wanted).
- Per-announcement or per-message dedup windows (single global knob for now).
