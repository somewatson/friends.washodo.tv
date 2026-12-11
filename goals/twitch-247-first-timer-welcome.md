# Twitch 24/7 First-Timer Welcome (washodobot)

Goal: when a **first-time chatter** says anything in a **24/7 VOD streamer's** chat where the
bot is modded, washodobot welcomes them, explains the channel is a 24/7 VOD channel, and
points them at **friends.washodo.tv**. The feature is on/off-configurable and its message
is editable from the Warden admin panel, and every welcome is logged so it can be reviewed.

Feature owner: Some Watson / crew. Status: **implemented** (code + tests green; awaiting live verification).

## Behavior

- **Trigger**: a viewer with **no prior captured message in that channel** sends any message
  in a 24/7 streamer's chat. They get welcomed **once, ever** (per channel).
- **Gates** (all must pass, reusing the existing `<canChatIn>` rule):
  - streamer `category = '247'` (always-on VOD channel)
  - per-streamer `chat_bot = 1` (opted in) **and** the bot is a mod there
    (tmi `USERSTATE` / Helix moderated-channels / manual `mod_override`)
  - chatbot identity connected (sending requires `chat:edit`)
- **First-message rule**: on the viewer's very first message the welcome **replaces** the
  smalltalk chat-back (one bot message, no double reply). `!commands` are still answered
  normally. All subsequent messages behave exactly as today.
- **Shared chats**: the existing `isSource` gate applies — a message mirrored into this room
  from another room never triggers the welcome here (and never double-welcomes).

## Decision log

| Piece | Decision |
|---|---|
| Scope | Only tracked streamers with `category = '247'`. Per-streamer opt-out = existing `chat_bot` toggle; per-channel mod status = existing mod gate |
| "First-time" | No captured message from that `user_id` in that `channel` in `chat_messages` (30-day window, source-room only) **AND** no prior recorded welcome for `(channel, user_id)` |
| Once-ever guarantee | New permanent table `twitch_welcomed_users (channel, user_id, username, welcomed_at, PRIMARY KEY(channel, user_id))` — a history prune can never cause a double welcome |
| Message | Single editable template with `{name}` placeholder (uses Twitch display name). Sent via `twitchPlainText()`, capped at 500 chars (Twitch limit). Default: `Welcome {name}! 👋 This is a 24/7 VOD channel — replays running around the clock. Stop by friends.washodo.tv and say hi! 🤖` |
| Config | DB-driven (`bot_settings`): `welcome247_enabled` (default `1`), `welcome247_message` (default above). 15s cache + `resetWelcomeConfigCache()`, mirroring `smalltalk.ts` |
| Admin control | `/warden/bot` gains a **"24/7 First-Timer Welcome"** card: toggle switch + template textarea + `{name}` note + eligibility explanation, saved via the existing `POST /api/admin/bot/settings` |
| Logging | Every sent welcome is logged to `twitch_bot_interactions` with `kind = 'welcome'` (message, reply, user, channel, timestamp; 180-day prune already applies). `kind` column is TEXT — no migration |
| Log viewer | Existing `/warden/twitch-logs` page gains `welcome` in the kind-filter dropdown (dedicated pill color) → one click shows every 24/7 first-timer welcome; channel filter still narrows |
| Spam safety | Per-channel pacing map (~2–3 s between welcomes in the same room, like the broadcast loop's spacing) + `client.say` awaited sequentially; no unbounded `Promise.all` |

## Implementation

### 1. Persistence — `src/streamerStateRepository.ts`
- `init()`: `CREATE TABLE IF NOT EXISTS twitch_welcomed_users (...)` (existing migration pattern — no manual DB step).
- New methods:
  - `countUserChatMessages(channel, userId, excludeMsgId?)` → prior-message count (first-timer check).
  - `isTwitchUserWelcomed(channel, userId)` → boolean.
  - `markTwitchUserWelcomed(channel, userId, username)` → idempotent upsert (`INSERT OR IGNORE`).
- Extend `logTwitchBotInteraction` kind union with `'welcome'`.
- `getTwitchBotInteractions({ channel, kind })` already supports the new kind — no change.

### 2. Welcome logic — new `src/utils/twitchWelcome.ts` (pure, testable; mirrors `smalltalk.ts`)
- Settings keys, `WelcomeConfig` interface, `loadWelcomeConfig(stateRepo)` + 15s cache + `resetWelcomeConfigCache()`.
- `buildWelcomeMessage(template, { name })` → fills `{name}`, strips Markdown/newlines via existing `twitchPlainText()`, truncates to 500.

### 3. Runner wiring — `src/services/twitch/chat-runner.ts`
- `refreshJoinedChannels()` also records 24/7 rooms (`category === '247'`) into a `welcome247Channels` set.
- In `onMessage`, right after the `canChatIn()` gate (before commands/chat-back):
  1. guards: 24/7 room, welcome enabled, `user_id` present, not welcomed, `countUserChatMessages(...) === 0`;
  2. send welcome (paced), `tagChatReply(msgId, ...)` (shows inline on `/chat` + chat history),
  3. `logInteraction(room, tags, 'welcome', message, reply)` — **every first-time welcome is logged**,
  4. `markTwitchUserWelcomed(...)`;
  5. flag so smalltalk chat-back is skipped **for this message**; `!commands` continue normally.
- Skipped-welcome cases logged at DEBUG/INFO (anti-silent-failure convention).

### 4. Admin config API — `src/routes/warden.routes.ts`
- `POST /api/admin/bot/settings`: persist `welcome247_enabled` + `welcome247_message` (validated ≤ 500 chars) + reset cache.
- `GET /warden/bot`: load welcome config, pass to the template; also flag which modded channels are 24/7 (rows already carry `category`).

### 5. Admin UI — `views/admin/bot.ejs`
- **"24/7 First-Timer Welcome"** card below Chat-back settings:
  - on/off toggle switch,
  - message template textarea with `{name}` placeholder + outcome explained in plain text (no tooltips),
  - note: applies only to `category = 247` channels with `chat_bot` on **and** the bot modded,
  - **"View 24/7 welcome logs"** button → `/warden/twitch-logs?kind=welcome`,
  - eligible 24/7 channels tagged with a "24/7" badge in the existing modded-channels list.

### 6. Log viewer — `views/admin/twitch-logs.ejs`
- Add `welcome` to the kind dropdown (`command | mention | chatback | cooldown_skipped | welcome`) with its own pill color (washodo purple `#a970ff`).
- Update the page intro copy to mention 24/7 welcomes. Filtering requires **no route change** (kind param already forwarded).

### 7. Tests
- New `tests/twitchWelcome.test.ts`: `buildWelcomeMessage` (placeholder fill, empty-name guard, Markdown/line stripping, truncation), config defaults + cache invalidation, enabled flag.
- Repository tests (existing repo-test style, temp sqlite): first-timer count (incl. excludes-current-`msg_id`), welcomed round-trip/idempotency, `welcome` kind round-trip + filter in `getTwitchBotInteractions`.

## Out of scope (this round)
- Welcome for non-24/7 channels (member/friend) — 24/7 only per request.
- Per-streamer custom messages — one editable global template (per-streamer opt-out stays `chat_bot`).
- Cross-channel "first-time ever across the whole crew" definition — first-time is per channel.
- Backfilling welcomes for pre-feature chatters — no retro-welcomes.

## Verification
- `npm run lint` → `npm test` (should stay green; suite grows by new tests) → `npm run build` before commit.
- Manual: confirm a welcome row appears in `twitch_bot_interactions` (`kind = 'welcome'`) and the `/warden/twitch-logs?kind=welcome` filter lists it; message + toggle save correctly on `/warden/bot`.
