# Friends digest — change-driven gate, sectioned message

Status: **Implemented** (2026-12-16). Supersedes the free-running per-target timer
for the `'friends'` recap kind. Design converged with the user in review:
trigger on *news* (new go-live / title or game change), floored and heartbeat-
capped; message lists **everyone live**, separated into NOW LIVE / CHANGED /
STILL LIVE sections with a "live for Xh Ym" duration on every line. Console
ERROR/stack lines during `npm test` are the suite's deliberate error-path tests.

Follow-ups shipped on top (2026-12-16, same day): solo-go-live grace + persisted
live batch + offline-blip debounce + per-target first pings (see
`goals/notification-volume.md` → "Follow-ups shipped after this design"), and a
📡 **Recap status** card on `/warden/bot` (each target's last-sent / next-due
via `getRecapOverview`). Deployed and verified against production.

## Problem

The friends digest ("🔔 Still live ★ N") runs on a per-target wall-clock timer
(`recap_state.last_sent_at` + `friendsDigestMinutes`, default 240):

- It **repeats identical content** — same set, same titles — every window for
  as long as anyone is live (`recap_state` stores only `last_sent_at`, no
  snapshot of what was sent).
- It **collides with go-live pings** — a streamer excluded from the digest
  while pending in the live batch becomes a candidate the cycle after the
  batch flush, so a fresh channel (whose `last_sent_at` is `null` = "due now")
  sends "STILL LIVE ★ 1" ~5 minutes after the "now LIVE!" roundup. Confirmed
  pain point in production.
- Platform clocks are independent and unaware of each other, so the same
  content lands near each other on Discord + Mattermost.

## Decisions (locked)

**Trigger — change-driven + floor + heartbeat**, evaluated per target:

- Send when there is **news** (a candidate not in the target's last snapshot,
  or whose title/game changed since it) **and** ≥ `floor` since the last send.
- Send when `≥ heartbeat` even with no news (the once-a-day "who's still on"
  catch-up). Old `null` = "never sent" now means "due", but only fires on
  actual news (or heartbeat) — never a duplicate recap.
- **Removals alone never trigger** (someone going offline just drops out of
  the next message; no "X left" announcement).
- Identical repeats are structurally impossible: no news + under heartbeat →
  nothing sent.

**Content — everyone live, always, but sectioned:**

```
🔔 Friends live ★ 3

🔥 NOW LIVE
  ★ Koda — "new drops" — twitch.tv/koda ⋮ live for 12m

🔄 CHANGED
  ● Runa — "speedrun attempt 3" (was "attempt 2") ⋮ live for 2h 5m

⏳ STILL LIVE
  ● Miso — "chill vibes" ⋮ live for 2h 15m
```

- `NEW` = not in the target's last snapshot; `CHANGED` = title/game differ
  (line shows "(was …)"); `STILL LIVE` = unchanged. Empty sections dropped.
- Duration computed from the recorded stream `started_at` (`formatDuration`),
  so even a no-news line carries information. 3800-char cap kept.

**Quiet window (add-on, default ON):** a streamer whose **go-live was
announced to this target** less than `quiet` ago is downgraded from `NEW` to
`STILL LIVE` (they just got their own roundup/solo ping — the digest must not
repeat them as news). Tracked in a new `go_live_pings` table, written wherever
TWITCH_LIVE sends currently call `recordNotification`. This directly removes
the "now LIVE! → 5 min later still-live" double-ping.

**24/7 recap untouched:** kind `'247'` stays the plain once-daily timer
(`alwaysOnMinutes`) listing every live always-on streamer — confirmed desired.

**Defaults:** floor 60 · heartbeat 1440 · quiet 60 (all minutes, per target).

## Schema

1. `recap_state` — add `last_snapshot TEXT` (JSON: `username → {title, game,
   startedAt}`), using the repo's existing try/catch `ALTER TABLE ADD COLUMN`
   guard in `init()` (before any index logic touching the table).
2. New table `go_live_pings`:

   ```sql
   CREATE TABLE IF NOT EXISTS go_live_pings (
       platform   TEXT NOT NULL,   -- 'discord' | 'mattermost'
       target_id  TEXT NOT NULL,   -- discord channelId | mm channel id
       username   TEXT NOT NULL,
       sent_at    TEXT NOT NULL,
       PRIMARY KEY (platform, target_id, username)
   )
   ```

## Implementation steps

1. [x] **Repo methods** (`src/streamerStateRepository.ts`)
     - `getRecapState(platform, target, kind)` — returns `{ lastSentAt, lastSnapshot }` together.
     - `saveRecap(platform, target, kind, snapshot)` — upserts timestamp + snapshot atomically.
     - `recordGoLivePing(platform, target, username)` / `getGoLivePing(...)` (`go_live_pings`).
     - Migration: `ALTER TABLE recap_state ADD COLUMN last_snapshot TEXT` try/catch guard + fresh-DB column in CREATE.
2. [x] **Tuning** (`src/utils/liveAlerts.ts`)
     - `friendsDigestMinutes` repurposed as the **floor** (default 60, clamp 15..1440).
     - `friendsDigestHeartbeatMinutes` (key `friends_digest_heartbeat_minutes`, default 1440, clamp 60..10080).
     - `friendsDigestQuietMinutes` (key `friends_digest_quiet_minutes`, default 60, clamp 0..1440; 0 = quiet off).
3. [x] **Shared pure util** `src/utils/friendsDigest.ts`
     - `buildSnapshot` / `parseSnapshot` / `classifyCandidates` (`'new' | 'changed' | 'same'` + `prevTitle`).
     - `applyQuietWindow` (NEW → SAME downgrade), `formatDuration` ("2h 15m" / "45m" / "").
     - `renderFriendsDigest` → `{ hasNews, description }` (NOW LIVE → CHANGED → STILL LIVE, 3800 cap, empty sections dropped, "(was …)" notes, schedule footer).
4. [x] **Go-live senders record `go_live_pings`** — Discord `notify` + `liveBatch`, Mattermost `notify` + `liveBatch`, guarded to TWITCH_LIVE.
5. [x] **Notifiers** — new `sendFriendsDigest` on both (routed from `remindFriendsDigest`; kind `'247'` keeps the existing timer `sendGroupedRecap` untouched). Gate per target: `(hasNews && age ≥ floor) || age ≥ heartbeat` → send, then `saveRecap` + per-streamer records + volume bump.
6. [x] **`src/index.ts`** — recap candidates now carry `game` + `started_at` (the news snapshot + duration inputs).
7. [x] **Warden UI** — `/warden/bot` card: "Friends digest min interval", "heartbeat", "quiet after go-live" fields + updated description.

## Tests

- [x] `tests/friendsDigest.test.ts` — classify / snapshot / quiet / duration / render (sections, "(was …)", footer, 3800 cap).
- [x] Gate truth table in `tests/discord.routing.test.ts`: news+floor → send · news+under-floor → hold · identical+recent → skip · heartbeat catch-up → send · never-sent → send · quiet downgrade.
- [x] Mattermost twin in `tests/mattermost.notifier.test.ts` (per-channel, skip).
- [x] `tests/recapState.test.ts` — `getRecapState`/`saveRecap` round-trip + `go_live_pings` upsert/lowercase.
- [x] `tests/liveAlerts.test.ts` — new knob defaults, clamps, save keys.
- [x] Full `npm test` green (643), `npm run lint` clean, `npm run build` clean.

## Deferred / done-later

- Shared "already told the world" latch across all targets (one digest per
  change globally, not per target) — bigger change, list separately.
- Milestone-only digest (live for 2h/4h/8h announcements) — superset of the
  duration lines; can layer later.
- Per-streamer quiet customization.
