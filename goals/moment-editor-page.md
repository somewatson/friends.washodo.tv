# Moment editor: dedicated page, custom window, live timeline & Umami views

Build plan for the moment-cutter UX, written after the design discussion. Companion to
`goals/clips-vod-cutter-ux-spec.md` (older inline-workspace spec) — where this file conflicts,
**this wins**: the cutter moves to its own page.

## Scope

1. **Dedicated editor page** `/warden/moment-editor` — the cutter leaves the Moments list page.
2. **Stacked, breathing layout** — big player on top, controls beneath.
3. **Custom duration** — presets fill an editable field; nudges/typing set any length.
4. **Live window timeline** — a purple band under the player shows the cut window and follows
   the playhead; ▶ preview auto-pauses at the end ("watch the exact cut" without Scribe).
5. **Two-way time control, fixed** — "⚡ use this time" actually works (autoplay/visibility fix),
   typing a time jumps the player, `follow` is dropped as a visible toggle.
6. **Umami view counts on Moments** — cards show pageviews; sortable by views; a stats strip.
7. **List page slims to picker/hub**.

## Design principles (carried over)

- **Preview before commit.** The Twitch embed *is* the preview — Scribe is never touched for a
  preview (its API call is tiny; the worker job is heavy).
- **Time is the core unit.** VOD time / wall clock / chat message all interchangeable; the UI
  shows both VOD and wall-clock context in the readout.
- **The state is the URL.** `?channel=&vod=&start=` (and a duration param once custom duration
  lands) reproduces the exact workspace; back/forward and tab-restore work.
- **Visible, explained, never hidden.** No tooltips for critical concepts; every state is plain
  text (per AGENTS.md).
- **Truthful states.** "no views yet (Umami)" ≠ "Umami broken", "player still loading" ≠ "dead
  button", "captured but quiet" ≠ "capture broken".
- **Destructive actions confirm; no `alert()`; toggles are `.switch`/`.slider`.**

---

## 1. Dedicated editor page

- **Route**: `GET /warden/moment-editor` (same `requireAuth`, `active: 'vod-clips'` so the Moments
  nav item stays lit). Params: `?channel=X&vod=ID&start=S` (+ `dur=` once custom duration lands).
  Validates: channel lowercase, vod id digits, start floored ≥ 0 and clamped to the VOD duration,
  default start `0:30` (matches today). Resolves the VOD **server-side** (`getVideosById` →
  `mkVideo`) so the page renders instantly with no client fetch.
- **View**: `views/admin/moment-editor.ejs` with `body data-loaded="true" data-route="warden-moment-editor"`.
- **Client**: `public/js/moment-editor.js`, configured via
  `window.MOMENT_EDITOR = { host, scribe, channel, vod, start, dur }` (safe
  `JSON.stringify(…).replace(/</g,'\\u003c')` injection, as `MOMENT_CAPTIONS`).
- **Header**: streamer + VOD title/duration, **"← back to Moments"** (returns with `?channel=`
  so the picker re-selects the stream), the wall-clock window, **"← back to Moments"**, and a
  compact **Scribe health line** (configured / whisper / copyparty pills) — the cut button's
  disabled state must be explainable on this page, not only on the list page.
- **Empty state**: no/invalid `vod` → "pick a streamer and a VOD on the Moments page" + link.
- **Post-cut UX**: after the job goes terminal, **stay on the editor** (multi-cut from one VOD);
  the progress line becomes *"✓ cut finished — new moment on the Moments page ↗"* with a link.
  No auto-reload (it would re-seek the player and lose scrubbing position).

## 2. Layout (stacked, room to breathe)

Replaces the 2-column grid with:

```
[ Header: streamer · VOD title · back ⟵ · Scribe health ]
[ ──────── big player (full width or ~900px centered) ──────── ]
[        #win-timeline  (the window band + playhead)          ]
[ ⚡ use this time  ·  ▶ preview (plays window)  ·  #playernote ]
[ Row: start field + nudges ]        ← typing seeks the player
[ Row: duration presets + custom duration input + nudges ]
[ Row: exact · transcribe · quality · title ]
[ Row: wall-clock readout · 💬 chat pre-check pill ]
[ Row: ✂️ Cut · est. size/time · progress ]
```

Player container: `min-height` floor + synchronous reflow before constructing the embed (see §5).

## 3. Custom duration field

- Duration presets (30s/60s/2m/5m) become **quick-set buttons that fill the editable field**.
- **Duration input** accepts seconds (`32`) or the existing `parseTime` formats (`1m30s`).
- **Nudge buttons** `−10 −1 +1 +10` beside it. Flow: click `30s` → field shows `30` → `+1 +1` → `32`,
  or just type `32`. The input is the source of truth for `state.dur`.
- **Clamps**: min 5s; max = remaining VOD from `start` (no server-side cap — `submitCut` only
  validates `start < end`; Scribe clamps past-end, already surfaced in the readout).
- Every change live-updates: clock window (end = start + dur), est. size/time, chat pre-check, band.

## 4. Live window timeline (below the player) + window preview

- A **timeline strip** under the player:
  - full track = VOD total duration; **purple band = `[start, start+dur]`** (Washodo `#a970ff`);
  - **playhead marker** moves with `getCurrentTime()` via a ~300ms ticker while playing, instant
    on the embed's `SEEK` event (the transcript-replay sync pattern);
  - **live readout** with three honest states:
    - before start → `→ window starts at 0:30`
    - inside → `◉ 0:18 / 0:30 in window`
    - at/past end → `✓ window complete (0:30)`
- **▶ preview = window preview**: seek to start, play, and **auto-pause at `start+dur`** (the same
  ticker) — watch the exact cut, zero Scribe involvement.
- The band re-renders instantly when start/duration change; **field ⇄ player are mirrors**.

## 5. Two-way time control (and the fixes that make it work)

Current state: broken — Twitch refuses programmatic `play()` ("Autoplay disabled … style
visibility") because the player was created inside the hidden workspace / a not-yet-laid-out
grid → `getCurrentTime()` stays 0 → "⚡ use this time" silently writes `0:00`.

Fixes (folded into the editor build):

- **Visible by construction**: on a dedicated page the container is in normal flow from first
  paint; add `min-height` + a synchronous reflow before constructing the player.
- **One player instance per page load** — never destroy/recreate in-page; kills the
  `11 Playing listeners` accumulation and the `MaxListenersExceededWarning`.
- **"⚡ use this time"** (player → field): live `getCurrentTime()` pull that **pauses** to freeze
  the frame. Backed by a `lastKnownTime` tracker (refreshed on `PLAYING`/`SEEK`/ticker) so it
  never silently returns 0; a `hasMoved` guard shows *"press ▶ to move the video first (it's at
  0:00)"* when nothing has played yet.
- **All player messages** (`still loading`, `sub-only/private VOD`, the hint above) land in
  `#playernote` **directly under the player** — today they go to the distant `#vc-vodcount`.
- **Type-to-seek** (field → player): once the field holds a complete, valid time and typing stops
  for ~500ms, the player seeks there **paused**; Enter does it instantly. Half-typed input
  (`8` while typing `83m45s`) never jumps. Seeks land paused so typed values survive.
- **`follow` is dropped as a visible toggle.** Rationale: it was the same player→field pull,
  polled 1s (≤1s stale — *less* precise than the live button), saved one click, added ambiguity,
  and broke "preview around a set start". The pull machinery stays in code; re-add as a secondary
  toggle only if real use asks for it.
- **Network resilience**: `#playernote` messages only; the metrics fetch (§6) is cache-first,
  non-critical, never awaited in a critical path (AGENTS.md).

## 6. Umami views on the Moments page

- **Source**: Umami. The tracker already loads on every public `/moment/:id` page (`partials/head`),
  so pageviews are already collected. The app already talks to Umami via `UmamiAdminClient`
  (`Bearer $UMAMI_API_KEY`, generic `request()`), used by the Warden Umami panel.
- **Fetch**: `GET /api/websites/:id/metrics?type=url` (wide date range) → filter `/moment/<id>`
  paths → `Map<id, views>`. **One call**, in-memory cache (~5 min), non-critical (fail → no
  views + honest note, never blocks the page).
- **Cards**: a **"👁 N"** pill per moment in the grouped list.
- **Sort**: `?sort=recent | views` — **Most viewed** renders a flat, ranked list (ranking and
  VOD-grouping fight each other); **Newest** keeps the grouped view. Sort-by-views with no
  Umami data falls back to newest with a note.
- **Stats strip** at the top of the Moments card: total views across moments, most-viewed moment
  (name + count), how many moments have views.
- **Honest captions**: Umami counts *page loads* (refreshes/bots included, no dedupe) within
  Umami's retention (~2 years). The pill says "👁 N"; the stats line notes "pageviews since
  tracking began" when useful. If `UMAMI_API_KEY`/`UMAMI_WEBSITE_ID` are unset → the strip says
  so. The owned per-moment counter idea stays parked.

## 7. List page slims to picker/hub (`/warden/vod-clips`)

- The "Cut a moment from a VOD" section stays (streamer search, sort, thumbnails, paging).
- **Clicking a VOD card navigates** to the editor with `start` carried: `?channel=&vod=&start=${pendingStart || 30}`.
- **Capture box** follows the same rule:
  - `twitch.tv/videos/<id>?t=…` → resolve, then **navigate** to the editor;
  - `@streamer 1:23:45` → loads their VODs with the time stored in a **`pendingStart` var**
    (there is no start input on this page anymore) and the card click carries it;
  - bare time → applies to the last-clicked VOD (`lastVod`); else "pick a VOD first".
- **Dead-code sweep**: remove `createTwitchPlayer`, `playerSeek`, follow/chat-check/cut/poll
  helpers, the deep-link bootstrap (`?channel=&vod=&start=`), and `host` from this render
  (its only consumer was the embed). Card job-status polling stays.

## 8. Automation & hygiene

- `server.ts` `WARDEN_ROUTES` (served by `/api/visual-loop/routes`):
  add `'warden-moment-editor': '/warden/moment-editor'`.
- Editor page: `body data-loaded="true" data-route="warden-moment-editor"`.
- `public/js/admin-chat.js` "✂️ cut here" target → `/warden/moment-editor?channel=&vod=&start=`.
- Lint/build/test green; 624/624 baseline maintained.

## Files touched

| File | Change |
|---|---|
| `src/routes/vodclips.routes.ts` | + editor route (server-side resolve, start clamp, `host`/scribe) |
| `views/admin/moment-editor.ejs` | new — editor page (stacked layout, timeline, controls) |
| `public/js/moment-editor.js` | new — player lifecycle, two-way, timeline, window preview, cut+submit+poll |
| `views/admin/vod-clips.ejs` | remove workspace; `pickVod` navigates; capture box navigates; dead-code sweep; Umami pills/sort/strip |
| `src/services/umami.service.ts` | + `getTopPageviewUrls` (metrics) helper on `UmamiAdminClient` |
| `public/js/admin-chat.js` | cut-here target → editor |
| `src/server.ts` | WARDEN_ROUTES entry + visual-loop hygiene |
| `src/repositories/llmRepository.ts` | (only if owned counter or persistence of views is added — parked) |

## Verification

1. `npm run lint` + `npm run build` + `npm test` (624 passing).
2. Live: list → pick streamer → click VOD → lands on editor, player pre-loaded & seeked at `start`;
   ▶ preview plays and **auto-pauses at the window end**; band + playhead move; `⚡ use this time`
   writes a real time; typing `32` (and `1m30s`) re-shapes the band; clamps hold (5s min / VOD
   remainder); cut submits to Scribe; terminal state links to Moments.
3. Browser session (browserless): **no `Autoplay disabled` error**, no growing listener warning.
4. Capture-link, `@streamer` prefill, bare-time-with-lastVod all navigate; "✂️ cut here" from chat
   history lands on the editor; back-link returns with the stream re-selected.
5. Umami: cards show "👁 N" (metrics endpoint, cached); `?sort=views` ranks flat; stats strip
   renders; unset-key state shows the honest note.

## 9. Fix: typing a start never sought the video (reported 2026-12)

The typed value seeks on a 500ms debounce that does `if (!playerSeek(p)) return;` — while the
embed is still initializing (`playerReady` false) `playerSeek` returns false and **the request
vanishes with no feedback**; nudges worked only because they were pressed after READY.

Fix:
- `pendingSeek` slot + one `requestSeek(secs)` used by typing, Enter, nudges, ▶ preview, and the
  new drag handles: ready → seek now (+ a `#playernote` "⏱ jumped to 1:23:45"); not ready →
  store + "I'll jump there once it loads", applied in `READY`.
- Clamp beyond the VOD end visibly, never silently.

## 10. Interactive two-view timeline (DaVinci-style, reported 2026-12)

Replace the single thin strip with **two tracks + adaptive timecode ticks**, both pointer- and
keyboard-driven, mirroring the same `state.start`/`state.dur`.

- **Overview track (full VOD)**: adaptive coarse ticks (2h/1h/30m/…). Click/scrub anywhere seeks
  the player (paused); **drag the band moves the whole window**.
- **Trim track (zoomed context)**: window ~60% of the track, context ~20% per side with a
  **~120px min-pixel floor** (self-adjusting zoom — wide panels show more context, narrow zoom
  in; no knob). Dense ticks (30s/10s/5s/1s ladder chosen by px-per-sec).
  - **left edge → trim start** (end fixed) · **right edge → trim end** (start fixed) ·
    **body → move window** (duration kept) · **padding click → scrub/scout**.
- **Markers (Resolve-style)**: vertical playhead rule + triangle in both tracks; window edges get
  a handle + rule + a **live edge timecode chip** (start left, end right) that updates as you
  trim; orientation markers at 0:00 and the VOD end.
- **Engine**: pointer capture per track; cursors grab/grabbing/col-resize/pointer; player paused
  during drag with local value winning + `playerSeek` throttled (~150ms) and finalized +
  `syncUrl()` on release; clamps start ≥ 0 / dur ≥ 5s / end ≤ total; ResizeObserver re-derives
  the view.
- **Keyboard**: track window + edge handles are `role=slider` (tabindex 0); Arrows nudge 1s
  (Shift=5s), Home/End to VOD bounds, `aria-valuetext` speaks timecodes.
- Rendering: absolutely-positioned divs, no canvas (adaptive intervals keep the node count small).

## Open decisions / parked

- **Follow toggle**: dropped from the UI; pull machinery retained — re-add only if requested.
- **Owned views counter**: parked (Umami is the chosen source).
- **Public page**: view counts on `/moments` grid / `/moment/:id` not in scope this pass (warden only).
- **VOD switcher on the editor**: back-link only; add an in-editor "other VODs from this stream"
  strip later if wanted.
- **Zoom knob**: the trim track's 60%-window / 40%-context split is fixed; add a ± zoom only if
  the fixed split feels too tight/loose in practice.
