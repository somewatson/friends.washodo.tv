# Feature Plan: YouTube Admin Page & Daily Digest

## Objective
Build a dedicated **YouTube Channels** page in the Warden admin panel to manage all
`youtube_channels` (owned by streamers) at a glance, and replace the current
"notify on every new upload" behavior for non-live YouTube content with a
**daily digest** — at most **one YouTube notification per streamer per day**.
Live streams keep alerting immediately (like Twitch go-live). Twitch go-live
notifications are untouched.

## Current state (refresher)
- DB model: `youtube_channels` (1:N) under `tracked_entities.username`
  (`streamer_id` FK). Columns: `id, streamer_id, channel_id, channel_name, url,
  order_index, is_visible, notifications_enabled, notification_type
  ('live'|'all'), last_notified_video_id`.
- Management UI today is only the inline table on
  `/warden/streamers/:username` — no global view, and `notification_type` is
  stored but not editable anywhere.
- Scanner: `YouTubeNotificationService.checkAllChannels()` (cron
  `YOUTUBE_CHECK_INTERVAL`, default `*/30 * * * *` + at boot) fetches the newest
  upload per enabled channel via `getLatestVideo()` and notifies Discord +
  Mattermost immediately (per-target `notify_youtube` toggles) unless gated by
  `notification_type` / `last_notified_video_id`.
- Shorts: not monitored. `getLatestVideo()` has no short filtering; shorts pass
  through as "videos" if they happen to be newest (only notified with
  `notification_type = 'all'`). The shorts-aware `getLatestVideoAndShorts()` is
  used only by the public profile page.

## Part 1 — YouTube Channels page (`/warden/youtube`)

### Layout (follow existing card/table conventions)
1. **Header row** — title, API-key status pill (reuse `youtubeApiStatus()` in
   `warden.routes.ts`), "⚡ Check all now" → existing
   `POST /api/admin/youtube/check`.
2. **Add channel card** — owner is streamer-scoped, so the form needs a selector:
   - **Streamer** dropdown (tracked_entities, grouped member/friend/247,
     lowercased on submit)
   - **YouTube link or @handle** input + "🔍 Look up" → reuse
     `POST /api/admin/youtube/resolve` + the `data-fill` pattern from
     `streamer-detail.ejs`
   - Auto-filled Channel ID / Name / URL + **Notification type** select
     (`Live only` / `All uploads`)
   - "Add Channel" → `POST /api/admin/youtube`
3. **All-channels table** (flat, one row per channel, filter by streamer):
   - **Streamer** (name, link → `/warden/streamers/:username`)
   - **Channel** (name → youtube.com, `channel_id` beneath)
   - **Subscribers** (from `reach_metrics` cache `youtube:<channel_id>`; "—"
     when no metric row, so notif-off channels don't render a fake 0)
   - **Notify type** (`Live`/`All` inline control)
   - **Visible** switch · **Notify** switch (existing endpoints)
   - **Actions** — `Check` (per-channel) · `Remove` (with `data-confirm`)

### Code changes (Part 1)
| File | Change |
|---|---|
| `src/youtubeStateRepository.ts` | Add `getAllChannels()` and `updateChannelNotificationType(id, type)` |
| `src/services/warden-data.ts` | Add `prepYoutube(deps)` — hydrate channels with owner name/category + cached subscriber counts; shared by page render and JSON API |
| `src/routes/youtube.routes.ts` (new) | Extract existing YouTube endpoints (warden.routes lines ~353–455) + new routes below; keeps warden.routes under the 1,000-line cap |
| New routes | `GET /warden/youtube` · `GET/POST /api/admin/youtube` (global list/create with `streamer_id` in body) · `POST /api/admin/youtube/:id/notification-type` · `POST /api/admin/youtube/:id/check` |
| `views/admin/youtube.ejs` (new) | Page with `body[data-loaded]` + `data-route` attrs (visual loop) |
| `views/admin/partials/nav.ejs` | Add `▶ YouTube` item between Streamers and Discord |
| `src/server.ts` | No change (warden router already mounted; per-streamer block stays) |

### Conventions (Part 1)
- Booleans as `1`/`0`; toggles reuse the `data-change-action` / `__CHECKED__`
  pattern in `public/admin/admin.js`.
- Validate owner `streamer_id` against `tracked_entities` on global create;
  normalize lowercase.
- Add page route before the `/^\/warden\/.*/` catch-all.
- `POST /api/admin/youtube/check` stays fire-and-forget (sequential scan can
  outlive the request timeout).

## Part 2 — YouTube Daily Digest

### Behavior
- **Lives**: alert immediately as today — same path, `last_notified_video_id`
  dedup, per-channel `notification_type` gate.
- **Everything else** (regular videos + shorts): queued on each 30-min scan →
  bundled into **one digest message per streamer** covering all of that
  streamer's channels → sent once per day. Streamer with nothing pending gets
  no digest → "max one per streamer per day" guaranteed.
- Delivery: Discord + Mattermost, each honoring its existing `notify_youtube`
  toggle. No Twitch-chat echo for digests (lives keep it).

### 1. Schema (in `YouTubeStateRepository.init()`)
- **`youtube_pending`** (digest queue):
  `id, streamer_id, channel_id, video_id, title, url, thumbnail, published_at,
  detected_at` with `UNIQUE(channel_id, video_id)` so re-scans never double-queue.
- **`youtube_digest_settings`** (single row, `id = 1` CHECK like
  `broadcast_settings`): `cron_schedule TEXT DEFAULT '0 21 * * *'`,
  `is_enabled INTEGER DEFAULT 0`, `last_run_at TEXT`.

### 2. Repository (`src/youtubeStateRepository.ts`)
- `queuePendingVideo(item)` (INSERT OR IGNORE)
- `getPendingGroupedByStreamer()`, `consumePendingForStreamer(streamer_id)`
- `getDigestSettings()` / `saveDigestSettings()`
- Retention cleanup: drop pending rows older than 7 days so a disabled digest
  never grows unbounded.

### 3. Client (`src/clients/youtube.client.ts`)
- Add `getNewestUploadAndShorts()` → returns the **actual newest** playlist item
  (with `isShort`/`isLive` flags, reusing the classification logic inside
  `getLatestVideoAndShorts`) plus recent shorts. (That method currently hides
  lives/shorts from its `latest`, so the scanner needs this variant.)

### 4. Notification service (`src/services/youtube.notification.service.ts`)
- `checkAllChannels()`:
  - newest **is live** → immediate alert + `updateChannelVideoId()` (unchanged)
  - newest **not live** → queue it + its shorts into `youtube_pending`; do
    **not** touch `last_notified_video_id` (stays a live-dedup marker)
- New `sendDigest()`: group pending by streamer → skip empty → build one
  multi-line digest (title + channel + link per item; lives already alerted
  live are excluded) → send via Discord + Mattermost →
  `consumePendingForStreamer()`.

### 5. Notifiers (`discord.notifier.ts`, `mattermost.notifier.ts`)
- Existing `notify()` builds a Twitch-live-shaped embed — add a dedicated
  `sendYoutubeDigest(streamer, items)` to each (source change, not
  monkey-patching) that emits a list-style message and applies env prefix +
  per-target `notify_youtube` check.

### 6. Scheduling (`src/index.ts`, mirroring `scheduleBroadcasts`)
- New `scheduleYoutubeDigest()`: cancel existing digest cron → if
  `is_enabled` and cron valid, `cron.schedule(settings.cron_schedule, () =>
  ytNotificationService.sendDigest())`. Called at boot and when settings change
  via the admin API.

### 7. Routes (in `youtube.routes.ts`)
- `GET /api/admin/youtube/digest/settings`
- `POST /api/admin/youtube/digest/settings` (save + reschedule)
- `POST /api/admin/youtube/digest/send` (manual "send now")
- (optional) `GET /api/admin/youtube/digest/status` — last run, per-streamer
  pending counts

### 8. Admin UI — "Daily digest" card on `/warden/youtube`
- `is_enabled` toggle, schedule input (see Part 3 timezone UX), last-run time,
  per-streamer pending count, "Check & queue now" + "Send digest now" buttons.

## Part 3 — Time Zone UX (delightful cron scheduling)

**Rule (per AGENTS.md):** crons are processed and stored in UTC, but the admin
must never do timezone math. Every schedule field shows the **same moment in
both UTC and the admin's local zone**, with explicit plain-text explanations
(no tooltips / hover-only hints).

### Card anatomy (the "Daily digest schedule" box on `/warden/youtube`)
1. **Timezone rule banner** — explicit info box (styled like the DB-health /
   API-status boxes), e.g.:
   "Schedules are stored and run as **UTC**. Pick the digest time in **your
   local zone** — we convert it for you. The digest always fires at the same
   UTC moment; if you travel or cross a daylight-saving boundary, the clock you
   see here changes but the UTC run time stays fixed."
   This prevents the classic "why did my digest move an hour?" DST confusion
   and the "what does 21:00 UTC mean for me?" question in one plain message.
2. **Live dual clocks** (ticking, client-side) at the top of the box:
   - `🕐 Server: Wed, Dec 9 2026, 21:00:00 UTC`
   - `🕑 Your local (America/New_York): Wed, Dec 9 2026, 16:00:00`
   The offset relationship is visible live, every time the page is open.
3. **Simple mode (primary)** — a native `<input type="time">` set in the
   admin's **local** time. The moment it changes, a live caption under it
   shows the UTC translation: `= 21:00 UTC (stored as 0 21 * * *)`. The UTC
   cron is built client-side (`MM HH * * *`) and submitted; local tz is sent
   along as context (informational only).
4. **Advanced mode (collapsible)** — "or use a raw cron expression (UTC)":
   - raw cron input + preset chips (`.btn-preset`/`.cron-presets` styles
     already exist): Morning 8am · Noon · 6pm · 9pm · Midnight (all UTC)
   - **live next-run preview in both zones**, debounced against the existing
     `/api/admin/cron-next` endpoint (already implemented, currently unused):
     `Next run: Wed, Dec 9 21:00 UTC · Wed, Dec 9 16:00 America/New_York`
   - invalid cron → inline red validation + save disabled
5. **Stored-value crispness** — after save the box shows:
   `Stored as UTC: 0 21 * * * · Next run: <UTC> / <your local>`
   (server computes next via cron-parser at render; client re-renders local.)

### Client helper (`public/admin/admin.js`, additive & no-op elsewhere)
- `tzLabel()` via `Intl.DateTimeFormat().resolvedOptions().timeZone`
- `utcString(d)` / `localString(d)` formatters
- `localTimeToCron(localTime)` → builds a Date from local components, reads
  back UTC h/m → cron string
- `renderCronPreview(cron, el)` → debounced GET `/api/admin/cron-next`,
  render `UTC · local`; invalid-cron state on HTTP 400
- `initTimezoneClock(utcEl, localEl)` → 1 s `setInterval`
- Bind only to elements that exist (`data-cron-time`, `data-cron-raw`,
  `data-cron-preview`, `data-cron-preset`, `data-tz-clock`), so existing admin
  pages are unaffected.

### Why this is "delightful" and not just correct
- Primary path is **"pick a local time"** — nobody types 5-field crons for a
  daily digest; the advanced cron field is the escape hatch.
- **Zero mental math**: UTC ⇄ local is rendered inline everywhere, live.
- **Predictability is the contract**: constant-UTC firing, stated up front,
  means DST can never silently shift the community's digest.
- Existing guts are reused (`/api/admin/cron-next`, preset CSS) — no new libs,
  no bundler changes.

## Gotchas baked in
- **No double-send**: live-queued videos are never non-live and lives never
  touch `youtube_pending`.
- **Idempotent scans**: `UNIQUE(channel_id, video_id)` + consume-on-send keeps
  the 30-min scan safe.
- **Uploads after digest time**: queued at next scan → included in next digest
  ("since last send", not a fixed 24h window).
- Lives and digests persisted in SQLite (`data/streamers.db`); survive restarts.
- `notification_type` now means: `'live'` (default) = live streams alert
  immediately + videos/shorts digest; `'all'` = even lives wait for the daily
  digest. UI labels this control **Live | Digest**. No "immediate notify for
  every upload" mode remains — all non-live content is digested.
- Run `npm run lint` + `npm run build` before committing.

## Part 4 — Digest rework (2026-12): one message per integration target

Supersedes the per-streamer bundling in Part 2:

- **One digest per target**: every Discord/Mattermost (and future) integration
  receives the SAME single daily message. `sendYoutubeDigest(items)` is called
  once per notifier with the full payload.
- **At most one video per channel**: `youtube_pending` holds ONE row per channel
  (the newest upload), upserted by the scan; older uploads are never shown.
- **New-only guarantee**: `youtube_channels.last_digest_video_id` records what
  we've already shown. A channel appears only when its newest differs from that
  pointer; after inclusion the pointer advances and the candidate clears.
- **No news ⇒ no send**: if zero channels have a new video the digest job is a
  no-op. Cap ~60 channels/message; capped-out channels roll to the next digest
  (only included channels advance their pointer).
- **Preview**: `GET /api/admin/youtube/digest/preview` renders exactly what the
  next digest will send (same `buildDigestPayload()` used by `sendDigest`),
  shown inline on the YouTube page. Never sends, never advances pointers.
- Migration: legacy multi-row `youtube_pending` is collapsed to the newest row
  per channel at init, so the first digest is at most one video per channel.

## Implementation roadmap
1. Extract YouTube endpoints into `youtube.routes.ts`; add repo methods
   (`getAllChannels`, `updateChannelNotificationType`).
2. Build `/warden/youtube` page + nav item + `prepYoutube`.
3. Schema: `youtube_pending`, `youtube_digest_settings` + repo methods.
4. Client: `getNewestUploadAndShorts`.
5. Service: split live-immediate vs digest-queue in `checkAllChannels`; add
   `sendDigest`.
6. Notifiers: `sendYoutubeDigest` for Discord + Mattermost.
7. `index.ts`: `scheduleYoutubeDigest()` + boot wiring.
8. Digest settings/status/send routes + UI card.
9. **Timezone UX** (Part 3): timezone-rule banner, live dual clocks, local-time
   picker → UTC conversion + "stored as UTC" caption, advanced cron mode with
   dual-zone next-run preview (via `/api/admin/cron-next`), presets.
10. Verify: `npm run lint`, `npm run build`, `npm test` (suite green at
    47/47); manual visual check of the digest card via the visual loop.
