# Clips: historical clip browse/import + VOD timestamp cutter (internal Washodo Friends clips)

Goal: two on-demand clip capabilities that complement the existing crawl:

1. **Feature A — Browse & import** — browse any streamer's existing Twitch clip library (not
   just whatever the crawl picked up) and pull selected clips into our system on demand, for
   analysis and to work them through the existing caption / Mattermost workflow.
2. **Feature B — VOD timestamp cutter** — pick a VOD, cut it by timestamp into an **internal
   Washodo Friends clip** (a real, downloadable MP4 *not* posted to Twitch), with easy UX
   (±10 s / ±1 s), chat context around the moment, and a Mattermost card in the clips channel.

Use case driving Feature B: *"someone doesn't have a clip, but I know the timestamp — I want
to work on it as a clip in our app and workflow with Mattermost."*

Status: **planned** (Phase 0 spike = download/cut proof, see "Order of work").

---

## Background — what already exists (leverage, don't rebuild)

From the codebase (verified while planning):

| Piece | Where | State |
|---|---|---|
| Twitch clips API (`getClips`, `getClipsById`), `clips:edit` OAuth + official download URL flow | `src/clients/twitch.client.ts` | ✅ |
| `clip_entries` table + `upsertClip` / `listClips` / `getClip` / `distinctChannels` + migrations | `src/repositories/llmRepository.ts` | ✅ |
| Clip crawl job with progress (`runClipCrawl`, `startClipCrawlJob`, job map + poller) | `src/services/chat.intelligence.ts` | ✅ |
| Caption pipeline (poster + browserless frame grabs, chat context around the clip, spike detection, MM card) | `chat.intelligence.ts` `runCaption` / `buildClipImages` / `postClipCaption` | ✅ |
| **Browserless "📥 Download video" for clips** — signed CDN URL discovery + server pull with session cookies (Approach A) + in-browser `saveAs` fallback (Approach B); files → `data/clip-videos/<clipId>.mp4` | Implemented — see `goals/clips-mm-card-chat-thread-video-download.md` | ✅ |
| Mattermost `postToActionThreaded` with file uploads (mp4 attachable) | `src/services/mattermost.notifier.ts` | ✅ |
| Chat capture in `chat_messages` keyed by `tmi_sent_ts` (ms) + `listMessagesBetween(channel, fromIso, toIso)` | `streamerStateRepository.ts` / `llmRepository.ts` | ✅ |
| ffmpeg (runtime probe `ffmpegStatus()`; in the Docker image) | `chat.intelligence.ts` / `Dockerfile` | ✅ (dev host missing) |
| `/warden/clips` page (toolbar, cards, per-card re-caption / grab-frames / chat / saved-frames) | `views/admin/clips.ejs` | ✅ |

Key learning already recorded in this repo: the Twitch clip `<video>` uses a **signed CDN MP4
URL** that 403s from a cookie-less request; the official Helix `/helix/clips/download` endpoint
only works for channels where the connected `clips:edit` account is an editor. That is exactly
the mechanism the GQL routes below formalize — see research section.

Notable constraint: `chat.intelligence.ts` is already over the 1 000-line cap (pre-existing).
Feature B introduces a **new service file** (`clip.studio.service.ts`) rather than growing it.

---

## Feature A — Browse a streamer's historical clips & pull in on demand

No new dependencies. Adds a "🔎 Browse clips on Twitch" panel to `/warden/clips`.

### API (`src/routes/warden.routes.ts`, under the existing `/api/admin` prefix + warden cookie auth)

- `GET /api/admin/twitch/clips?channel=&cursor=&since=` — resolve channel → Helix
  `getClips` with **cursor pagination** (`first=100`, `started_at` date filter). Each clip
  tagged `inDb: true/false` (via `llmRepo.clipExists`). Needs a small addition to
  `TwitchClient.getClips` to also return the `pagination` cursor.
- `POST /api/admin/twitch/clips/import` — body `{ clips: [{ clip_id, title, url, thumbnail,
  creator, views, clipped_at }] }` → `upsertClip` each (**metadata only** — no caption cost on
  import). Response: `{ imported, duplicates }`.
- **Search any streamer**: reuse `TwitchClient.searchUsers` (typeahead) so non-tracked channels
  can be browsed too; metadata-only import is safe for that.
- Optional later: fetch the real MP4 for selected clips via the existing browserless
  `startVideoDownloadJob` (or the GQL route below) so imports can carry the file, not just
  metadata — decided in Phase 1+.

### UI (`views/admin/clips.ejs`, additive panel)

- In-page expandable section (repo rule: no modals for complex forms) above the clips grid.
- Streamer picker: typeahead over `searchUsers` (avatars) + one-tap chips for tracked channels.
- Results grid: thumbnail, title, creator, views, created date; sorts (newest / views); a
  **"hide imported"** toggle; **"since <date>"** filter (the *find the clip from that stream*
  use case).
- Click a card → **inline Twitch clip embed** to watch the moment before importing (slug embed,
  `parent=friends.washodo.tv`).
- Selection + floating bar: "Import 12 (3 already in library)" → toasts
  **"12 imported · run captions for Mattermost cards"** with a link to the existing bulk
  re-caption. Imported clips then flow through the *existing* caption / MM pipeline unchanged.

---

## Feature B — VOD timestamp cutter ("internal Washodo Friends clip")

### New DB table (`internal_clips`) in `src/repositories/llmRepository.ts`

Same SQLite file + migration pattern as `clip_entries`:

```
id TEXT PK            -- e.g. wf_<ts>_<rand>
channel TEXT          -- streamer login
vod_id TEXT, vod_title TEXT, vod_url TEXT
start_seconds INTEGER, end_seconds INTEGER, duration_seconds INTEGER
title TEXT            -- operator-provided name for the internal clip
status TEXT           -- queued | resolving | downloading | cutting | ready | error
progress REAL, error TEXT
file_path TEXT, poster_path TEXT
chat_snippet TEXT (JSON), chat_count INTEGER
wall_clock_start TEXT, wall_clock_end TEXT   -- computed UTC instants of the cut window
chat_offset_seconds INTEGER DEFAULT 0        -- manual nudge for trimmed VODs
created_by TEXT, created_at TEXT
```

Repo methods: `upsertInternalClip`, `listInternalClips`, `getInternalClip`,
`deleteInternalClip`, plus a disk-cleanup helper for `data/internal-clips/`.

### Twitch client (`src/clients/twitch.client.ts`)

- `getVideos(userId, { first, cursor })` — Helix `GET /videos?user_id=&type=archive`,
  cursor-paginated; fields: `id, title, url, created_at, duration ("1h23m45s"),
  thumbnail_url, muted_segments, viewable`.
- `parseDuration()` helper (HH:MM:SS / "1h23m45s" → seconds), `src/utils/` or inline.
- Later (Phase 2+): the raw GQL token calls (see research) for the pure-HTTP download tier.

### New service (`src/services/clip.studio.service.ts`)

Mirrors the existing crawl/caption job pattern (in-memory job map, `getJob` integration so the
existing `/api/admin/llm/jobs/:runId` poller works):

- `createInternalClip({ channel, vodId, startSec, endSec, title, chatOffsetSec })` → job with
  stages `resolve → download → cut → chat → publish → ready | error`.
  1. **resolve** — Helix video meta: duration, `created_at`, muted-segment check. Warn up front
     when the window overlaps a mute ("audio will be silent") or extends past VOD end.
  2. **download** — via the tiered downloader (below). Bounded section (~30 s–5 min default),
     format capped `≤720p`. Output `data/internal-clips/<id>/section.*`.
  3. **cut** — ffmpeg: fast **stream-copy** pass (`-ss` before `-i`, `-c copy`, keyframe exact)
     or **frame-accurate re-encode** (`libx264 veryfast`, `aac`, `-movflags +faststart`) — the
     UI exposes both ("Fast" vs "Exact"). Plus an ffmpeg **poster frame** at `start`.
  4. **chat** — `wallClockMs = created_at + (startSec + chatOffsetSec) * 1000` → existing
     `llmRepo.listMessagesBetween(channel, wallClock ± window)` → snippet JSON + count
     ("no captured chat in this window" when empty — bot wasn't connected or outside the
     30-day retention).
  5. **publish** — auto-post the Mattermost card (below).
- Mini job queue: max 1–2 concurrent cuts (ffmpeg/yt-dlp are heavy; no unbounded fan-out).
- Failures are human-facing and hand off — e.g. sub-only VOD → error copy suggests cutting in
  Twitch and importing the clip instead (routes back to Feature A).

### Routes (`src/routes/warden.routes.ts`)

- `GET  /warden/vod-clips` — the page (render).
- `GET  /api/admin/vod-clips/vods?channel=&cursor=` — paginated VOD list for a streamer.
- `POST /api/admin/vod-clips` — create internal clip → `202 { ok, jobId }`.
- `GET  /api/admin/vod-clips/jobs/:runId` — job progress (or reuse the generic job poller).
- `GET  /warden/clips/data/:id.mp4` — `res.sendFile` (Express gives range requests → seekable
  `<video>` + Download anchor). Warden session required (mount under `/warden/`, it's in the
  public prefix list but behind `requireAuth`).
- `DELETE /api/admin/vod-clips/:id` — delete row + files (confirm dialog).

---

## UX design (the important part)

> 📐 **Full interaction spec:** `goals/clips-vod-cutter-ux-spec.md` — design principles,
> stage-by-stage flows (Capture → Find → Configure → Run → Result → Library), the trim
> workspace layout, keyboard map, chat-as-input, Mattermost-as-workspace buttons, empty
> states, accessibility, the vision-pass checklist, and the priority table. This section is
> the condensed summary; the spec wins on any UX detail.

### Design spine

1. **Preview before commit** — no download/cut starts before the operator has *seen* the
   moment (free via the Twitch embed).
2. **Time is the core unit** — VOD time / wall clock / chat message are interchangeable
   frames the operator can switch between at any point.
3. **The state is the URL** — every trim config lives in the query string (`?vod=&start=`
   `&dur=&mode=&exact=`): back/forward, restore, shareable, no lost work.
4. **Visible, explained, never hidden** — tradeoffs in plain text, not tooltips.
5. **Fail forward** — every failure hands off to the best alternative instead of dead-ending.

### One box, smart routing — the "⚡ Capture a moment" input

Sticky input on both `/warden/clips` and `/warden/vod-clips`, with a live parse-hint line
under it (updates per keystroke; ambiguity is never guessed):

| Input | Routes to |
|---|---|
| `…/clips/<Slug>` | Feature A — import this clip |
| `…/videos/<id>` | Feature B — cutter with the VOD loaded |
| `…/videos/<id>?t=1h23m45s` | Feature B — cutter **pre-filled at that timestamp** (Twitch's own `?t=`; the most common real input a friend gives you) |
| `@streamer 1:23:45` | Feature B — streamer's VOD list with the timestamp already in the start field |
| bare `1:23:45` | resolves to last-used streamer → VOD picker |
| `@streamer` | Feature A browse panel |

Cheap (URL parser + router); collapses two admin workflows into one discoverable affordance.
Untracked streamers → inline "add them?"; drag-&-drop of a link behaves like pasting.

### Feature A browse/import UX

- Streamer picker: typeahead search (`searchUsers`, avatars) + tracked-channel chips.
- Grid with two states: ✓ *already imported* (muted badge) / selectable; "hide imported"
  toggle; "since <date>" filter; newest + views sorts.
- **Preview before importing** — inline Twitch clip embed; click to watch the exact moment.
- Batch bar: "Import N (M already in library)" → live ✓ flip + toast linking to bulk
  re-caption.

### Feature B cutter workspace — the heart of the UX

Single working screen: VOD context strip (warnings: muted segments, sub-only-flag) → Twitch
embed + **zoom strip** (window shape at ~1 s/tick; muted segments shaded so silence is
*visible*; ad-breaks hairline-marked with "download is clean" note) → controls column.

Three **window modes** (switchable, preserving the window): **Start+duration**,
**Center+width** (*"~30s around ~12:40"* — the common phrasing), **In/Out points**.

Micro-interactions: **±10/+10, ±1/+1** big tappable jog buttons, hold-to-repeat with
acceleration; **▶ preview cut** (embed loops the window — watch before you pay); **⚡ use this
moment** pulls the embed's current time; ± buttons seek field **and** embed in sync.

Keyboard: `Space` play/pause · `[`/`]` in/out · `,`/`.` frame-step · `←→` ±5s · `↑↓` ±1s
(jogs only when the timer input isn't focused) · `Enter` cut · `Esc` cancel.

Chat: **pre-check pill** ("~23 msgs in window", peek expands the actual messages = free
moment-verification), adjustable chat window (default cut + 1 min after), **chat-message →
clip** ("✂️ make a clip here" maps wall-clock back to VOD time and pre-fills Center+width).

Config: title (inline, drives filename) · **Fast copy / Exact re-encode** with plain one-liner
copy · 720p default / Source ≤1080p with size estimate · inline warnings (past-VOD-end, mute
overlap, sub-only) — never popups.

Run: friendly stage copy ("Grabbing 2 min of footage from Twitch… → Cutting & encoding… →
✓ Ready in 0:47 · 38 MB"), downloadable %, queue visibility ("2 cuts running · 1 waiting"),
auto tier-fallback noted not hidden, toolchain health pill (canary-fed). State survives
navigation (URL).

Result card: poster frame (no black box) · seekable `<video>` · **⬇ Download** with
title-derived filename · **⧉ copy as** (plain | window | `?t=` link | markdown link) ·
**📤 Post to Mattermost** · **✂️ re-cut** (pre-filled) · **🗑 delete** with confirm +
30s undo toast · **✨ Add caption** (existing pipeline).

Library: streamer chips / status / search / date filters · grid + compact table ·
**group by source VOD** ("all 4 cuts from this stream", collapsible) · future: montage stitch.

### Mattermost as a workspace, not a notification

Auto-posted card (mp4 + window + UTC/local + VOD link + chat snippet + warden link) is
**interactive** via the existing `interactive.receiver`: ✂️ Take 30s/60s/2m · 💬 Chat context ·
👀 Watch in warden — the crew cuts a clip *from the conversation*, never needing warden auth.

### Empty states & first run

First visit: "*No cuts yet. Paste a VOD link above — or pick a streamer — and cut your first
moment. It takes ~40 seconds.*" with the input focused. No-VODs state hands off to clip
browse. No-chat is an expectation-setter, not an error. **🧪 Test toolchain** button cuts a
5-second slice of the newest VOD to prove the pipeline on a fresh install.

### Conventions honored

Expandable sections over modals · toasts over `alert()` · inline editing · toggle switches ·
washodo purple `#a970ff` / sky `#38bdf8` on dark · `data-loaded`/`data-route` body attrs for
the visual loop · confirm dialogs on destructive actions · responsive (large tappable ± buttons).

---

## Download tooling research (via Claude — grounds the strategy)

Twitch's internals change often; this is the current state of the tooling. A headless browser
is *not* required — Twitch serves clips as **plain MP4s** and VODs as **HLS playlists**, both
reachable through the same GraphQL endpoint the website uses (`https://gql.twitch.tv/gql`,
public web Client-ID `kimne78kx3ncx6brgo4mv6wki5h1ko`). The one time a browser helps is
grabbing your `auth-token` cookie **once** for sub-only VODs — then you just pass the cookie along.

### Clips

- **Easiest: yt-dlp** — `yt-dlp https://clips.twitch.tv/SomeSlug` works; also runs as a Python
  library.
- **Official API (own/edited channels):** Helix **Get Clips Download** has reached general
  availability — fetch clip video files as a broadcaster or channel editor who has
  authenticated. The supported route, but does not cover arbitrary channels. (Our repo already
  uses this via the `clips:edit` consent + editor probe.)
- **Raw route (what the tools do under the hood):** POST to `gql.twitch.tv/gql` with operation
  `VideoAccessToken_Clip` for the clip slug → quality URLs + `playbackAccessToken` → append
  `sig` + `token` to the chosen quality's `sourceURL`. A plain GET returns the MP4.
  Persisted-query hashes change now and then — a maintained tool saves you from chasing them.

### Full VODs

- **yt-dlp**: `yt-dlp https://www.twitch.tv/videos/123456789`
- **TwitchDownloaderCLI** (.NET, Linux binaries): `TwitchDownloaderCLI videodownload
  --id 123456789 -o out.mp4` — parallel segment downloads; can also fetch and render chat.
- **twitch-dl** (Python): several concurrent connections → faster than youtube-dl.

### Parts of VODs (trimming to timestamps)

A VOD is a playlist of short TS segments (~10 s each). Good tools fetch **only the segments
covering your range**, so you never download the whole multi-hour stream.

- **TwitchDownloaderCLI** — begin/end in seconds, e.g.
  `videodownload --id 1723455246 -o clips/clip-1.mp4 -b 17269 -e 17280`. Known artifact:
  ~0.5 s stutter at the start of some trimmed outputs — the usual symptom of cutting between
  keyframes *without* re-encoding.
- **yt-dlp** — `--download-sections`:
  ```bash
  yt-dlp "https://www.twitch.tv/videos/123456789" \
    --download-sections "*1:02:03-1:05:30" \
    --force-keyframes-at-cuts -o "%(id)s_%(section_start)s.%(ext)s"
  ```
  `--force-keyframes-at-cuts` **re-encodes around the cut points** → frame-accurate; leave it
  out for a faster stream copy that is only keyframe-accurate. Python:
  ```python
  import yt_dlp
  from yt_dlp.utils import download_range_func

  opts = {
      "download_ranges": download_range_func(None, [(3723, 3930)]),  # seconds
      "force_keyframes_at_cuts": True,
      "outtmpl": "%(id)s_%(section_start)d.%(ext)s",
  }
  with yt_dlp.YoutubeDL(opts) as ydl:
      ydl.download(["https://www.twitch.tv/videos/123456789"])
  ```
- **twitch-dlp** (Node) — worth knowing if we stay in JS; supports a specific part of a video
  with `--download-sections`, plus clips (incl. portrait versions); also a live VOD from the
  beginning while the broadcast is still going.
- **DIY, full control:**
  1. Get a VOD token through GQL with the `PlaybackAccessToken` operation
     (`isVod: true`, `vodID`).
  2. Fetch `https://usher.ttvnw.net/vod/{id}.m3u8?sig=…&token=…` → master playlist → pick a
     variant.
  3. Sum the `#EXTINF` durations to find which segments cover `[start, end]`; download only
     those.
  4. Concatenate, then trim with ffmpeg — `-ss` before `-i` with `-c copy` is fast but snaps
     to keyframes; re-encode for exact cuts.
- **Official alternative (own channel):** Twitch has added a **Clip From VOD** endpoint to the
  API (open beta) — create a clip from a VOD range, then pull it down with Get Clips Download.

### Recommendation (Claude)

- Clips: **yt-dlp**, or Helix Get Clips Download for our own/edited channels.
- VOD ranges: **yt-dlp** with `download_ranges` + `force_keyframes_at_cuts`, or
  **TwitchDownloaderCLI** `-b/-e` if we'd rather shell out to a binary.
- Keep yt-dlp updated (`yt-dlp -U`) — Twitch changes internals periodically, and that's
  usually why downloads suddenly break.
- **Rights note:** the GQL route is not an official API — make sure we have the rights to
  whatever we're downloading (community/friend channels we already cover; respect sub-only).

---

## Chosen download strategy & de-risking

**Primary: yt-dlp.** It *is* the GQL approach done properly (token → m3u8 → segments → remux),
hardened over years and fixed fast when Twitch changes. Writing that ourselves is 1–2 days of
careful code; an `apk add`/binary + a thin wrapper is the pragmatic default. ``--download-sections``
behavior on HLS has shifted across versions (transfer not always strictly bounded; cuts land at
keyframes unless re-encoded) — the spike measures real transferred bytes; a `≤720p` format cap
bounds even a whole-VOD worst case.

**Adapter boundary + tier chain** — one interface, three implementations:

```
downloadSection(vodId, startSec, endSec) → local file
  Tier 1  yt-dlp  --download-sections "*S-E"  --format "bv*[height<=720]+ba/b"
  Tier 2  raw GQL (PlaybackAccessToken → usher m3u8 → only needed segments → concat → ffmpeg);
          OR browserless m3u8 discovery (the proven 'Download video' pattern) if GQL hashes churn
  Tier 3  CDP screencast (video-only, "no audio" noted) — emergency preview quality only
```

Tier 2/3 slot in without touching UI/jobs. Sub-only VODs need a logged-in session — out of v1.0
(stretch: a browserless persistent profile with a subscriber login; the browser is the one tool
that carries a session).

**Operational guards:**

- **Canary job** — nightly cron: download + cut a 10-second section of a known public VOD,
  delete it, log only on failure → one throttled alert to the `errors` channel within 24 h of
  Twitch breaking a tier; operator flips tiers before anyone hits a broken cuts.
- **TTL handling** — signed m3u8/`nauth` URLs expire quickly → short bounded jobs (default
  30–60 s), refetch token on 403.
- **Bounds** — `≤720p` format cap + section window; `data/internal-clips/` cleaned by cron;
  max 1–2 concurrent jobs; all download traffic server-side (LAN browserless, **never** the
  ngrok tunnel) per AGENTS rules.
- **Keep tooling updated** — pin yt-dlp, `yt-dlp -U` on a schedule, `apk upgrade` in deploy.

---

## Scoping decisions (confirmed)

1. **UI placement:** new `/warden/vod-clips` page (Feature B); browse/import panel lives on
   the existing `/warden/clips` page (Feature A).
2. **Import behavior:** metadata only on import; captions on demand via the existing
   per-card / bulk "Re-caption" — no surprise LLM cost on big imports.
3. **Mattermost:** auto-post the internal-clip card (mp4 attached) when the cut finishes.

---

## Order of work

- **Phase 0 — spike (day one, de-risks everything):** on the deployment host, cut a real
  public VOD with (a) yt-dlp `--download-sections` and (b) tier-2 raw GQL; measure transferred
  bytes, wall time, audio, cut accuracy; record failure modes (sub-only, region-locked,
  deleted VOD, TTL). Pick the default tier from data.
- **Phase 1 — Feature A** (browse + import): no new deps, reuses `upsertClip` + embed preview +
  existing caption/MM flow. Includes the universal "Capture" input routing clip URLs.
- **Phase 2 — Feature B core:** `internal_clips` table → `getVideos` → `ClipStudioService`
  pipeline (tier 1 + tier 2) → `/warden/vod-clips` page with cutter workspace, progress, job
  polling, range-serving mp4 + poster.
- **Phase 3 — workflow polish:** Mattermost auto-post + chat context + offset nudge +
  optional caption pass + canary job + disk cleanup.

## Risks & mitigations

| Risk | Level | Mitigation |
|---|---|---|
| Twitch breaks a downloader (yt-dlp/GQL hash churn) | **Medium — the one real risk** | Tier chain + canary alert within 24 h + `yt-dlp -U`; update hashes in tier 2 |
| yt-dlp `--download-sections` transfers more than the window | Low–med | Format cap `≤720p`; spike measures real bytes; whole-VOD fallback is bounded |
| Keyframe snapping → stutter at cut start | Low (UX-facing) | "Fast copy / Exact" mode; `--force-keyframes-at-cuts`; document the ±0.5 s caveat |
| Sub-only / region-restricted VODs | Inherent | Pre-flag where known; human error copy that hands off to Feature A / Twitch's own clipping |
| Chat context missing (bot not connected / >30 days) | Expected | 💬 pre-check up front; card works without chat; offset nudge for trimmed VODs |
| Disk growth (`data/internal-clips/`, `clip-videos/`) | Med | Size-capped files, cleanup cron, delete-with-confirm |
| ffmpeg/yt-dlp absent on dev host | Ops | Install on dev + add `yt-dlp` to Dockerfile (`RUN apk add --no-cache ffmpeg yt-dlp`) |
| `chat.intelligence.ts` size cap | Pre-existing | New service file; additive diffs only |

## Verification

- Phase 0 spike: the four measurements per tier + failure-mode notes (this gates Phase 2).
- `npm run lint` → `npm run build` → `npm test` (against the known pre-existing-failures
  baseline) before any commit.
- Manual: import a batch on `/warden/clips` → badges flip, captions flow; cut a VOD on
  `/warden/vod-clips` → embed sync, progress, poster, seekable player, Download, MM card with
  the mp4, warden link round-trips.
- Visual loop: `body[data-loaded="true"]` + `data-route` on the new page; capture
  `-viewport.png` (and `-1024.png` variant for wide shots) via `local-capture.js`.
- Canary: force a failure once to confirm the single throttled alert fires.

## Notes / guardrails

- Follow AGENTS conventions: explicit HTTP timeouts + backoff, throttled/deduped logging, every
  skip logged at DEBUG/INFO (anti-silent-failure), one command per shell call, no secrets in
  repo (browserless/yt-dlp config lives in `bot_settings` / `.env`, never committed).
- Rights: only download what the community has the rights to (friends' public VODs/clips);
  the GQL route is unofficial — treat it accordingly.
- Related implemented work: `goals/clips-mm-card-chat-thread-video-download.md` (browserless
  clip download) and `goals/clips-zoom-sort-filter-thread-commands.md`.
