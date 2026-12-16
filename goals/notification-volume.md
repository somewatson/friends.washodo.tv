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

**"Friends live" digest (change-driven — superseded the timer recaps):**
the old per-streamer-cooldown "STILL LIVE" drips are replaced by ONE grouped
`remindFriendsDigest()` message per target that only fires when the live set
actually CHANGED (see `goals/friends-digest-change-driven.md` for the full
design):

- Every live non-24/7 streamer is listed, split into 🔥 NOW LIVE / 🔄 CHANGED /
  ⏳ STILL LIVE sections with a "live for Xh Ym" duration on every line.
- Trigger per target: **(has news && ≥ floor)** — news = a new go-live or a
  title/game change — **|| heartbeat elapsed even with no news**.
  `friends_digest_minutes` is the **floor** (min gap between sends, default 60);
  `friends_digest_heartbeat_minutes` is the catch-up (default 1440 = daily).
  Identical repeats are structurally impossible (the target's last send is
  stored as a snapshot, `recap_state.last_snapshot`).
- **Quiet window** (`friends_digest_quiet_minutes`, default 60): a streamer whose
  go-live THIS target just announced (tracked in `go_live_pings`) appears under
  STILL LIVE, not NOW LIVE — the roundup and the digest never double-announce.
- 24/7 stays a DB-driven DAILY timer (`always_on_notify_minutes`, default 1440).
  `remindStillLive()` is superseded (kept for tests / a revert path only).

**Admin panel** — "Live alert volume" card on `/warden/bot`, all in
`bot_settings` (effective next cycle, no env, no restart):
batching toggle · window (15) · **solo grace (3)** · threshold (2) ·
recurring "STILL LIVE" (240) · 24/7 cap (1440) · friends-digest min interval (60)
· friends-digest heartbeat (1440) · quiet after go-live (60) ·
crew channel (Mattermost chat id). The same page's **📡 Recap status** card
shows every target's last-sent / next-due for the digests.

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
  cooldown override (and a per-target first-ping filter); `remindFriendsDigest`
  is the shared change-driven digest (`src/utils/friendsDigest.ts` = pure
  classify/snapshot/render).
- `runCheck` (index.ts): justWentLive → batch enqueue (user notifications + feed
  stay instant); flush → `liveBatch` for Discord/Mattermost + per-streamer
  chat; **batching off (or a flush that missed a streamer's record) = instant
  per-streamer "now LIVE!" ping, per-target** (a server added mid-stream still
  gets it); the first ping only ever carries "now LIVE!", the digest carries
  the recurring layer. Offline transitions are debounced (OFFLINE_CONFIRM_MS of
  continuous offline observations — blip-safe).
- Mattermost `InteractiveReceiver`: crew-reply handling when a pending check
  exists (falls through otherwise).
- Warden `/warden/bot` card + `POST /api/admin/notifications/volume` + the
  📡 Recap status card.

## Follow-ups shipped after this design (2026-12-16)

- **Solo go-live grace**: the lone streamer is held only the solo grace
  (`live_batch_solo_grace_min`, default 3m) before the solo ping; a 2+ batch
  upgrades to the full batch window.
- **Persisted batch** (`live_batch_state`): the open batch (queue + window +
  crew bookkeeping) is restored at boot — an open window resumes, an overdue one
  flushes immediately, and the state is cleared before dispatch so a crash
  never double-flushes.
- **Offline-blip debounce** (`StateManager.markOfflineObserved/confirmOffline`):
  a stream only counts as ended after OFFLINE_CONFIRM_MS (9m) of continuous
  offline observations — no false "went offline" + duplicate "now LIVE!"
- **Per-target first pings**: `runCheck` asks which active targets still owe
  the "now LIVE!" (`getAnnouncedTargets` + the notifiers' target filter) instead
  of a platform-global "already notified" gate.
- **Change-driven friends digest + quiet window** (this). Suite green (655).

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
