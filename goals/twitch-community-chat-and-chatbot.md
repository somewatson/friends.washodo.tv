# Twitch Community Chat + Chatbot

Goal: give the Washodo site a combined Twitch chat experience, capture chat into our
database, and wire a dedicated Twitch chatbot account so the crew can post into the
community's chats (including scheduled broadcasts).

Feature owner: Some Watson / crew. Status: in progress (Build mode).

## Decision log

| Piece | Decision |
|---|---|
| Chat page | `/chat` in the top nav; **one combined feed** of every selected chat's captured messages (our UI, not iframes), max **12** chats |
| Feed behavior | Incremental: selection changes **never wipe loaded history** (per-channel caches; re-adds restore instantly); one poll every **7s** fetches only messages newer than the last-seen row-id and appends at the bottom (auto-follows like chat, preserves position when scrolled up); each row shows the **channel badge** (whose chat it came from) + sender + time; client-side message filter |
| Live embeds | Official Twitch widgets moved to a **collapsed "Live Twitch embeds"** section (builds on demand, for reading/typing in the real chat) — keeps the page light |
| Picker scope | Homepage-visible tracked streamers only (`show_on_page = 1`, member/friend/247) |
| Shareability | `/chat?channels=a,b,c` is the canonical bookmarkable URL |
| Persistence | Client cookie `wardo_chat` (400-day, works logged-in or out); JS restores cookie on `/chat` with no `?channels=` and rewrites the URL via `history.replaceState` |
| Shared Chats | Detect via `GET /helix/shared_chat/session` (batched, TTL-cached); participants in the same session **merge into one panel** (iframe uses host channel) |
| Embed | `https://www.twitch.tv/embed/<channel>/chat?parent=<hostname>` iframes, sandbox attrs per Twitch docs, `loading="lazy"` |
| Capture | Dedicated chat-runner process (tmi.js, mirrors the Discord bot-runner): joins all tracked chats, writes messages to SQLite `chat_messages` |
| Chat gating | **The bot only chats where it is modded.** Chat-back, broadcasts, and commands are gated on detected Mod status (tmi `USERSTATE`) **and** the per-streamer `chat_bot` participation flag (default on). No in-chat "ask to mod" message — the crew requests modding outside the app |
| Mod-status tracking | Runner tracks each channel's mod status (`tracked_entities.mod_status` / `mod_checked_at`); `/warden/bot` lists channels **awaiting /mod** as the crew's ping list; `/warden/streamers` shows a "Bot chats here" toggle + mod pill |
| Shared-chat dedupe | `chat_messages.msg_id` PRIMARY KEY; mirrored messages (same `source-id`) stored once, attributed to true source room |
| Retention | **30 days**, pruned once daily |
| History page | Merged into the combined feed (source attribution: each row shows **which streamer's chat** it came from, incl. shared-chat origin). `noindex`; text search filters the loaded feed; server search + cursors still available via `/api/chat/messages` |
| Chatbot account | Twitch OAuth (authorization-code) connect on `/warden/bot`; scopes `chat:read chat:edit`; tokens in DB (`twitch_chatbot`), never in the UI/logs. **Chatbot username: `washodobot`** |
| Chat-back | Runner reuses `smalltalk.ts` rules (already editable on `/warden/bot`) but ONLY in channels where the bot is modded; commands/mentions take priority; shared-chat mirrors never double-reply |
| Broadcasts | **Default announcement seeded** (Twitch-only, hourly): `See who's live across the Washodo crew — one hub, all the chats ➜ friends.washodo.tv 👀` |
| Broadcast cadence | `0 * * * *` UTC; sends to tracked chats with `chat_bot` on **and** the bot modded; non-modded channels are skipped (reported) |
| Broadcast defaults | New announcements default **Twitch=on, Discord/Mattermost=off**; existing rows untouched |
| Broadcast UX | Header text, platform chips, "will reach N chats", last-sent summary, chatbot-connected notice box |
| Commands (shared) | One shared command responder (`command.responder.ts`) for Discord + Mattermost + Twitch, with **per-platform gating** (`COMMANDS_BY_PLATFORM`): `!setup` is **Discord-only**; the rest (help/privacy/support/status/schedule/streamers/live/check/uptime/digest) run everywhere. Twitch replies are mod-gated + source-room only |
| Digest page | `!digest` is a **text-only reply linking to `/digest`** — a **daily digest feed** over `youtube_digest_log` (newest-first cards, `?before=` paging, queued-upcoming fallback, `noindex`). Items are **enriched at digest time** via the YouTube Data API (maxres thumbnail, duration, views/likes/comments) so the history is rich and API-free at render. Homepage shows a **"Latest digest" strip card** with the newest thumbnails |
| Internal wiring | `TwitchChatClient` = HTTP proxy to chat-runner internal API (like `DiscordNotifier` → bot-runner, port 3002) |

## Out of scope (this round)
- Twitch A/V (Stream Together) — none needed, chat embed covers commerce.
- Backfill of historical chat — Twitch has no chat-history API; IRC capture is from launch forward.
- Non-public (hidden) streamers in the picker — following the homepage set.
- Watched-word / moderation tooling — retention + dedupe only.

## Verification
- `npm run lint` → `npm run build` → `npm test` (47/47 baseline) before commit.
- Visual-loop captures of `/chat` (Live + History) and `/warden/bot` (chatbot card).

## Follow-up shipped (2026-12-21): shared-chat dedupe + one-click selection

Observed bug: with everyone in one Shared Chat, the same message appeared **once per
room** on `/chat`. Root cause: the runner captures every delivery of a shared
message (each room's mirror carries its **own `msg_id`** but the same `source_id`),
so the `INSERT OR IGNORE` on the `msg_id` PK never dedupes — the feed showed N
copies. Confirmed against the live DB (6 rows / 1 message, origin = sender's chat).

Fix — **read-time dedupe only** (no capture change, no deletions):
- `getChatMessages` (multi-channel) collapses rows by `source_id || msg_id`,
  preferring the true-source row (`msg_id === source_id` → the chat it was sent
  in); multi-channel fetches top up raw rows so `limit` unique messages still
  come back. Single-channel queries are naturally unaffected, so partial
  selections (one non-source participant) still see that chat's shared messages.
- The same key in `chat-feed.js` merged() guarantees no mirror resurfaces across
  a rowid page boundary.
- Live-DB check: 6 raw rows → 1, attributed to the origin chat. Same-page note
  ("their messages merge naturally into the feed") is now true.

UI on `/chat` in the same pass:
- **"Add shared chat"** buttons in the active-shared note — one click selects
  the whole group (capped to 12), then keep picking chips.
- **"● All live"** button in the controls selects every friend who is live right
  now (disabled when nobody is).
- **Clear button** restyled: it used `btn-danger` (an admin-only class — the
  public page loads only `style.css`, so it rendered unstyled). Now
  `btn-outline-primary`, consistent with Copy link.
- **Embeds merge per panel**: a shared session renders ONE Twitch iframe (host
  channel) instead of N identical iframes; `composePanels` (previously dead
  code) is now mirrored client-side and used live.

Cleanup on the API landed alongside:
- Removed the dead `GET /api/chat/:channel/messages` (zero callers).
- `/api/chat/messages`: `Cache-Control: no-store`, validated cursors (`before`
  + `after` together → 400, non-finite rejected via pure `validateChatCursor`),
  and 500s no longer leak `error.details` (logged server-side instead).
- Tests: `validateChatCursor` matrix + `getChatMessages` mirror-dedupe
  (multi-channel collapse w/ origin preference, partial-selection mirror kept,
  plain messages untouched). Suite green: 84 suites / 759 tests.

## Follow-up shipped (2026-12-21, second pass): chatter-first rows + badges + avatars + emotes

The feed rows were rebuilt around "who said it" being the primary signal:

- **Row redesign**: the channel's bold magenta name (which led every row and
  dominated scanning) is gone. Head is now `[chatter avatar] [Name] [MOD/VIP/SUB
  pills] … [● #channel chip] [time]`. The chatter name sits in a fixed left
  column (700/0.92rem) so names scan as one line; the chat a message came from
  is a small muted, per-channel-color chip (`--chat-hue` from a stable hash)
  rendered ONLY when 2+ chats are selected (single-chat views drop it entirely).
  Same markup/styles in the public sheet and the Warden admin viewer (`admin.css`
  mirrors `style.css`).
- **Status badges (zero API)**: `chat_messages.badge_info` persists the sub
  tier/months tag; minutes count nothing. `parseBadgePills()` (TS util + browser
  mirror) renders MOD / VIP / `SUB [2|3] · Nmo` / BROADCAST pills from the badges
  already captured per message.
- **Chatter avatars (bounded cache)**: new `chat_users_cache` (user_id PK +
  username index). The chat-runner queues unseen `user-id`s at capture and drains
  ≤100/call via Helix `GET /users` (app token; works anonymous) every 30s, with
  a 4-attempt backoff and a boot-time `resolvedUsers` prime. One lookup per
  viewer, ever. `getChatMessages` LEFT-joins the cache (avatar + canonical
  display name); the row shows the real avatar with an initial-letter fallback.
- **Emote images (bounded cache)**: IRC carries emote IDs only — the CDN URL
  needs the emote set. New `chat_emote_cache` (id → name/set/image_url) refreshed
  ~daily: 1× `GET /helix/chat/emotes/global` + 1× `GET /helix/chat/emotes
  ?broadcaster_id=` per tracked channel (TwitchClient gained both, cursored +
  normalized). `/api/chat/messages` attaches a per-page `emotes: {id: url}` map
  for exactly the ids shown; chat-feed.js injects `<img height:1.3em>` per range
  with an `onerror`→text fallback (content never lost). LUL/Kappa/HolidaySanta
  and channel sub-emotes all render.
- **Never on the poll path**: profile + emote lookups only run on the runner's
  batched ticks, never in the 7s public-feed requests.
- **Tests**: `parseBadgePills`, `buildEmoteOccurrences` (string + object ranges,
  overlap/out-of-range), users/emote cache round-trips, `getChatMessages`
  enrichment attach/no-op. Suite green: 84 suites / 768 tests, lint + build clean.
