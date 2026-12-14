# Notification volume — batching, collab check, tuning

Status: **Implemented** (locks 2026-12-09; grouped recap + volume counters added
2026-12-09). Goal: cut go-live/recurring notification spam without hiding
real alerts.

## Problem

Every go-live pings every Discord server + Mattermost target instantly;
recurring "STILL LIVE" reminders (default 3h) pile up across servers/streamers;
collab streams (the norm here) multiply pings. Both tuning env vars were:
`RECURRING_NOTIFICATION_MINUTES=180`, `ALWAYS_ON_NOTIFY_MINUTES=1440`.

## Decisions (locked)

**Batch go-lives** (2+ in a **15-min window**) → **one combined roundup** per
platform (each Discord server + Mattermost): names/links, single message.

- **Solo** go-live flushes after a **~3-min grace** (never held 15 min).
- The batch **is** the "now LIVE" ping: record each streamer (idempotent — no
  double-pings; reminder clocks start at flush).
- Per-user push/email stay **instant + deduped** (not batched).
- Twitch-chat pings stay per-streamer (they post into each streamer's own
  room — not combinable); unchanged.

**Crew check (Mattermost, interactive):** when a batch forms, ask ONCE in the
**dedicated crew channel** (a Mattermost chat id set in the admin panel;
**fallback = first active Mattermost notify target**):

- Shared chat detected among batch members (Twitch `/helix/shared_chat/session`,
  cached, reused from the /chat feature):
  `🎬 Looks like a shared-chat collab — I can see {members} linked up. More joining? Reply @bot yes/no.`
- Otherwise: `🎬 {n} streamers just went live ({names}). More coming? Reply @bot yes/no.`
- **yes / yeah / more** (replies mentioning the bot with an **active pending
  check**) → **+15 min** per reply, window capped at **60 min** from the first
  go-live; **no / that's all / done** → **flush now**; unmatched replies fall
  through (never hijack `!` commands / smalltalk); **no answer** → flush at
  window end; stale replies ignored.
- **Mid-window joins**: when the shared-chat sweep sees a NEW member join an
  already-tracked collab session, **auto-extend** (an automatic "yes") and tell
  the crew ("Dax joined the shared chat — extending").

**Recurring "STILL LIVE":** interval **180 → 240 min**, **DB-driven**
(`bot_settings.recurring_notification_minutes`). 24/7 cap → DB-driven
(`bot_settings.always_on_notify_minutes`, default 1440). **Both env vars
removed** (.env.example + code). Recurring messages are **grouped per server**:
`remindStillLive()` lists every due streamer in ONE message per target and
records each (no per-streamer pings). Because each streamer's recurring
cooldown expires on its own clock, the recap is dispatched on a **digest flush
window** (`bot_settings.still_live_batch_minutes`, default 30): runCheck only
calls `remindStillLive()` when the window has elapsed, so staggered due-times
land in ONE "★ N" message with the schedule block once — not a "★ 1" drip —
and groups without delaying any first ping.

**Admin panel** — "Live alert volume" card on `/warden/bot`, all in
`bot_settings` (effective next cycle, no env, no restart):
batching toggle · window (15) · threshold (2) · solo grace (3) ·
recurring minutes (240) · 24/7 cap (1440) · crew channel (Mattermost chat id).

**24/7 channels opt out of the batch** (2026-12-11): category `247` streamers
are dropped at enqueue — an always-live VOD loop never joins a window, never
triggers/counts toward the crew question, and never appears in a roundup. The
grouped "still live" recap still covers them, gated by the 24/7 cooldown. The
crew-check card thumbs the first member's **profile picture** (stable CDN URL)
— the signed/expiring live previews rendered as broken images by read time.

## Implementation shape

- `src/utils/liveAlerts.ts` — tuning loader (bot_settings keys + defaults,
  clamped).
- `src/utils/notification.ts` — `resolveCooldownMinutes(category, isRecurring,
  tuning?)`; no env reads; defaults 240/1440.
- `src/services/live.batch.service.ts` — window/grace/timers, crew check
  (ask-once, yes/no), shared-chat detection + mid-window auto-extend, flush.
- Notifiers: `liveBatch(streamers)` on Discord + Mattermost (one combined
  message per target, record each streamer); `notify(...)` accepts an optional
  cooldown override.
- `runCheck` (index.ts): justWentLive → batch enqueue (user notifications + feed
  stay instant); flush → `liveBatch` for Discord/Mattermost + per-streamer
  chat; **batching off (or a flush that missed a streamer's record) = instant
  per-streamer "now LIVE!" ping**; the grouped recap only ever carries
  recurring reminders (never a first ping).
- Mattermost `InteractiveReceiver`: crew-reply handling when a pending check
  exists (falls through otherwise).
- Warden `/warden/bot` card + `POST /api/admin/notifications/volume`.

## Deferred / done-later notes

- **Notification volume metrics** (added): per-day per-platform counters
  (`notification_volume`, bumped in the bot-runner / chat-runner / notifiers),
  surfaced as a table on `/warden/analytics` — proves the batching works.
- Per-user quiet-hours / batch-my-alerts (M2 layer).
- Per-server reminder off-toggle.
- Discord-side crew check.

## Tests

Batch engine (solo grace flush, 2+ → one combined, no double flush, crew
ask-once, yes-extend with cap, no → instant flush, shared-chat question
variant, mid-window join auto-extend) · tuning defaults (240/1440/15/2/3) ·
`resolveCooldownMinutes` ignores env · notifier `liveBatch` (one send per
target, per-streamer records) · panel save endpoint. Lint + build green.
