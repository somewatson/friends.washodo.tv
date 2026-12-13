# Clips: VOD cutter & clip import — full UX spec

Companion to `goals/clips-historical-browse-and-vod-cutter.md` (the feature plan). This file is
the **interaction design** for both features, written before implementation so UI, copy, and
flows are agreed up front. Follow this; where it conflicts with the plan file, this wins for
UX decisions.

Scope: Feature A (historical clip browse/import on `/warden/clips`) + Feature B (VOD timestamp
cutter on `/warden/vod-clips`), plus the shared "Capture a moment" input and the Mattermost
workflow.

---

## 1. Design principles (the spine)

1. **Preview before commit.** No heavy action (download, cut) starts before the operator has
   *seen* the moment. The Twitch embed gives this for free.
2. **Time is the core unit.** Everything is expressed in the unit the operator thinks in —
   VOD time (`1:23:45`), wall clock (`21:14 UTC`), or a chat message — and the UI lets them
   *switch* between those frames at any point.
3. **The state is the URL.** Every trim configuration lives in the query string
   (`?vod=&start=5035&dur=60&mode=center&exact=1&title=`). Back/forward, tab-restore,
   shareable between crew, and pasting a link reproduces the exact workspace. No lost work.
4. **Visible, explained, never hidden.** Per repo rule: no tooltips/hover for critical
   concepts. Tradeoffs are plain text ("Fast = instant, snaps to keyframe · Exact =
   re-encode, frame-perfect, slower").
5. **Fail forward.** Every failure hands off to the best alternative (sub-only VOD → "cut it
   in Twitch and import the clip instead") instead of dead-ending.
6. **Defaults match the common case; every knob is visible.** 30–60s cuts, 720p, fast mode
   chosen by default — but all alternatives one click away, none in a hamburger menu.

---

## 2. Stage 1 — Capture: "⚡ Capture a moment"

One sticky input at the top of both `/warden/clips` and `/warden/vod-clips`, with a live parse
hint line under it that updates on every keystroke:

```
[ paste a Twitch link, or @streamer 1:23:45 …                     ] [ ⚡ Capture ]
       └─ "→ clip import: bring this existing Twitch clip into our library"
       └─ "→ VOD cut at 1:23:45 (90s later, 21:14:02 UTC)"          ← updates live
       └─ "→ streamer's 25 VODs — pick which one"                   ← ambiguous: don't guess
```

### Accepted shapes

| Input | Route |
|---|---|
| `…/clips/<Slug>` | Feature A — clip import, pre-selected |
| `…/videos/<id>` | Feature B — trim workspace with the VOD loaded (start 0:00, embed focused) |
| `…/videos/<id>?t=1h23m45s` | Feature B — workspace **pre-filled at that timestamp** |
| `@streamer 1:23:45` / `1h23m45s` / `83m45s` | Feature B — VOD picker with the timestamp pre-filled in the start field |
| bare `1:23:45` | Feature B — resolves to last-used streamer; VOD picker |
| `@streamer` | Feature A browse panel |

Ambiguity is **never guessed**: a bare VOD link without a time opens the workspace at 0:00;
a time without a VOD opens the streamer's VOD picker with the time already in the start field.
Untracked streamers get an inline "add them?" follow-up, not a failure.
Bonus: drag-and-drop a link anywhere onto the page behaves like pasting.

---

## 3. Stage 2 — Find the moment: the trim workspace (the heart)

### Layout (one working screen, no scrolling to act)

```
┌────────────────────────────────────────────────────────────────────────────┐
│ VOD:  "Squad stream with friends" · @somewatson · 3h12m · 12 Jun ·         │
│      [► open on Twitch]  [⚠ 2 muted segments]  [🛡 sub-only — may refuse]   │
├──────────────────────────────┬─────────────────────────────────────────────┤
│                              │  ⏱ start  [ 1:23:45 ]      ⟨⟨ −10s ⟨ −1s   │
│   ┌──────────────────────┐   │                +1s ⟩ +10s ⟩⟩                │
│   │  Twitch embed player │   │  🎮  "use this moment" (seeks from player)  │
│   │  (muted · seeks)     │   │                                             │
│   └──────────────────────┘   │  duration   (30s) 60s  2m  5m  ⌨ custom     │
│   [ ▶ preview cut (loops) ]  │  mode       ( Start+dur · Center+width ·    │
│                              │              In–Out )                       │
│  ┌─ zoom strip: your window ─┐│  clock      ( VOD time · Wall clock )      │
│  │  ▪▪▪▪▪▪▪▪▪▪▪▪▪━━━━━▪▪▪▪▪ ││  💬 chat    ~23 msgs in window  [peek ▾]   │
│  └───────────────────────────┘│  quality    ( 720p default · Source ≤1080p)│
│   ▓▓▓▓▓▓▓ = muted silence     │  mode       ( Fast copy · Exact re-encode )│
│   ▝▝▝ = ad breaks (download   │  title      [ Squad LMAO moment        ]   │
│        is clean; preview may  │                                             │
│        show them)             │  ⏱ 21:14:02–21:15:02 UTC · 19:14:02 local  │
└──────────────────────────────┴──────────────┬──────────────────────────────┘
                          [ Cancel ]  [ ⤓ est. 38 MB · ~40s ]  [ ✂️ Cut ]  ─┐
```

### The three "how I think about the moment" modes

The cut window is defined in any of these, switchable with chips — changing mode **preserves
the window** (re-expresses the same numbers, never destructive):

- **Start + duration** — "from 1:23:45, for a minute."
- **Center + width** — *"the moment was at ~12:40, give me 30s around it."* The most common
  phrasing in practice: you know *when* something happened, not where it starts.
- **In/Out points** — for refiners; draggable handles on the timeline.

### Micro-interactions (where "powerful" lives)

- **−10/+10, −1/+1 buttons**: large, tappable, hold-to-repeat **with acceleration** (steady at
  first, faster after ~500 ms) — fine/coarse jog wheels.
- **"▶ preview cut"**: plays the embed from start for the duration and **loops** — watch the
  window before paying for it. The single most trust-building control.
- **⚡ use this moment**: pulls the embed's current time into the start field. The ± buttons
  nudge the field **and** seek the embed in sync, so the frame on screen always matches config.
- **State-in-URL**: all the above reflect into the query string live.

### Keyboard map

| Key | Action |
|---|---|
| `Space` | play/pause preview cut |
| `[` / `]` | jump to in-point / out-point |
| `,` / `.` | frame-step back / forward (exact mode) |
| `←` / `→` | ±5 s (hold repeats) |
| `↑` / `↓` | ±1 s (hold repeats) |
| `Enter` | cut |
| `Esc` | close panel / cancel |

Arrows jog the trim **only when the timer input is not focused** (focused input keeps arrow
keys for text editing).

### The zoom strip: seeing the window's shape

A zoomed strip under the player shows the selected window at ~1 second-per-tick (pure CSS, no
media fetch), with:

- **muted segments shaded** (from Helix `muted_segments`) — the operator *sees* the silence and
  dodges it instead of discovering it after the cut;
- **ad-break regions hairline-marked**, with a note that the *download is clean* (ads are a
  player-side insertion for VOD preview; the raw HLS fetch is not affected — verify in spike);
- window edges + a live marker of the embed's current position.

This turns two data warnings into a visual — friendlier than any copy.

### Clock duality

One toggle flips every readout between **VOD time** and **wall clock** (the summary line always
shows both, per the repo's dual-context rule). The chat pill, zoom strip, and copy-as formats
follow.

---

## 4. Stage 3 — Chat context: chat is a first-class *input*, not an output

- **Before the cut**, the 💬 chat pill shows the count for the *current window*
  ("~23 captured messages"). Clicking it peeks the actual messages in a small panel — which
  doubles as **verification**: reading "LMAOOO" at the moment you've selected is the fastest
  "yes, this is the right bit."
- **Chat window is adjustable**, not fixed: default = cut window **+ 1 min after** (so the
  *reaction* to the moment is captured), with a `± Ns` control.
- **Chat-message → clip.** Any captured message in the peek panel (and, phase 3, the app's chat
  views) gets a **"✂️ make a clip here"** affordance: wall-clock(±30s) → map back to VOD time →
  pre-fill Center+Width mode and open the workspace. The operator who *saw* the moment in chat
  never converts timestamps by hand.
- **After the cut**, the snippet lands on the card as a `<details>` — and it's also the *input*
  for a re-cut: "nope, wrong moment" → "re-cut from a message" is two clicks.
- **"No captured chat"** is an expectation-setter, not an error: *"No chat was captured for
  this stream — the chat bot wasn't connected that day (chat is kept 30 days). The cut is
  unaffected."*

---

## 5. Stage 4 — Configuring: honest defaults, visible tradeoffs

- **Title** — inline, pre-filled from VOD + time ("Squad stream with friends — 1:23:45"),
  editable, drives the download filename.
- **Fast copy / Exact re-encode** — visible with plain one-liner copy (see principles). Fast is
  the default; the ±0.5s keyframe caveat is stated, not discovered.
- **Quality** — "720p default · Source up to 1080p" with a **size estimate**, because cuts are
  for *analysis* (720 is plenty) or *re-publishing* (want source).
- **Inline warnings**, never popups: window past VOD end, overlaps a mute (zoom strip already
  shows it), sub-only VODs flagged where determinable **before** the download is spent.

---

## 6. Stage 5 — The run: feedback that reads like a person

Progress strip with friendly stages, never raw logs:

`Grabbing 2 min of footage from Twitch… → Cutting & encoding… → ✓ Ready in 0:47 · 38 MB`

- **Determinate** where measurable (download %), *stage + elapsed + "~30s left"* estimate
  where not.
- **Queue visibility**: "2 cuts running · 1 waiting" — the operator knows where theirs sits.
- **Auto-fallback, reported**: if the primary downloader fails, the job silently retries the
  next tier and *notes it* ("used an alternate method") — the operator only sees failure if
  *all* tiers fail.
- **Toolchain health pill** on the page (mirrors the existing ffmpeg/browserless/editor pills):
  green "downloader ready (yt-dlp 2026.01)" vs amber "canary probe failed 3h ago — using
  fallback". The nightly canary feeds it, so breakage is visible *before* a cut fails.
- Navigating away mid-run is safe: the page is stable, the state is in the URL, nothing
  re-runs.

---

## 7. Stage 6 — The result: one object, every way to use it

The internal-clip card is the artifact:

```
┌─ [poster frame] ────────────────┐   ▶ inline player (seekable; poster = no black box)
│  Squad LMAO moment   [✎ edit]   │   ⬇ clip.mp4  →  somewatson-2026-12-12-1315.mp4
│  @somewatson · 1:23:45–1:24:45  │   ⧉ copy as  ▾  (1:23:45 | 01:23:45–01:24:45 |
│  ⏰ 21:14:02 UTC · 19:14 local  │                 twitch ?t= link | markdown link)
│  💬 chat ~23 msgs   [show ▾]    │   📤 post to Mattermost  ·  ✂️ re-cut  ·  🗑 delete
└─────────────────────────────────┘
```

- **Meaningful filenames** derived from the title — the operator hands these files to editors/
  shows.
- **"Copy as"** a small menu: plain timestamp, window, the Twitch `?t=` deep-link, or a
  ready-to-paste **markdown link** for MM/Discord.
- **✂️ Re-cut** re-opens the cutter pre-filled with this VOD + window — one click to iterate
  ("pull it in 2s; make it exact").
- **Delete** — confirm dialog + a 30-second **undo toast** (soft delete), because
  muscle-memory deletes happen.
- Captions stay optional ("✨ Add caption" reuses the existing pipeline → existing MM caption
  card + frames flow).

---

## 8. Stage 7 — The library: a place to find things again

- Filter bar: streamer chips, status, search (title/channel), cut-date range.
- Two view modes: **grid of cards** (default) and **compact table**.
- **Group by source VOD** — collapsible "all 4 cuts from this stream" groups: "the good bits of
  Tuesday's stream."
- Future (phase 4): **stitch/ montage** — select several cuts → "make a montage MP4" (ffmpeg
  concat + optional fades). Everything is already a local file; cheap to add.

---

## 9. The other half: Mattermost as a workspace, not a notification

The auto-posted card is where the **crew** should act without opening warden. Reuse
`interactive.receiver` (MM interactive buttons — already proven for moderation/recaps):

```
✂️ [Take 30s] [Take 60s] [Take 2m]    — cut from this moment right here
💬 [Chat context]                     — reply with the messages around it
👀 [Watch in warden]                  — deep link to the clip/workspace
```

Someone drops a timestamp in #lounge → the bot's card offers to *make the clip from the
conversation*. The crew never needs warden auth.

Card body (auto-posted when a cut finishes, and reused for re-posts): streamer, moment title,
timestamp window (UTC + local), VOD link, chat snippet, mp4 attachment, "view in warden" link.

---

## 10. Empty states & first run

- **First visit**: centered and friendly — *"No cuts yet. Paste a VOD link above — or pick a
  streamer — and cut your first moment. It takes ~40 seconds."* with the Capture input focused
  and a working example.
- **No VODs**: *"No archived VODs for this channel (private, deleted, or VODs disabled).
  Their **clips** are still fair game → [browse clips]."*
- **No chat** (see Stage 3) — expectation-setter, never implies breakage.
- **"🧪 Test toolchain"** button (like the existing browserless/editors test buttons): cuts a
  5-second slice of the most recent VOD and plays it — proving the whole pipeline on a fresh
  install before the operator depends on it.

---

## 11. Keyboard & accessibility summary

- Full keyboard path (map above) — power users never touch the mouse for trimming.
- ± buttons are large/tappable (mobile-safe); labels are never icon-only; focus states visible;
  time readouts are `<time>`/aria-labelled; zoom strip communicates mute-warnings visually AND
  in the summary line (not color-only).
- Reduced-motion preference: jog buttons don't accelerate (fixed step), the loop preview shows
  a static frame instead of autoplaying.

---

## 12. What the vision/visual-loop pass verifies

- All four states (find → configure → running → done) fit one screen; the **Cut** button is
  always in reach (no scroll-to-act).
- Every readout answers "where is this moment, in which clock" without hunting.
- The ± buttons feel like jogging (hold = acceleration), not like clicking a counter.
- The failure path a first-timer hits is explained and actionable (capture
  `-viewport.png` of it).
- Visual loop: `body[data-loaded="true"]` + `data-route` on the new page; capture
  `-viewport.png` per state and `-1024.png` variants for wide shots (`local-capture.js`).

---

## 13. Priority table (build order inside the feature)

| Tier | Items |
|---|---|
| **v1.0 (must)** | Capture input + parse feedback · embed + "use this moment" · ±10/±1 jog + keyboard · three window modes · duration presets · Fast/Exact with plain copy · inline warnings + zoom strip · chat pre-check + snippet · wall-clock/VOD-time toggle · progressive job UI · auto tier-fallback note · result card (poster, player, download, copy-as, re-cut, edit title, delete+undo) · state-in-URL · empty states |
| **Phase 3** | chat-message→clip across the app · per-VOD grouping + table view · **MM interactive buttons on cards** · activity bell · test-toolchain button · watch-mode lightbox |
| **Phase 4 / future** | montage stitch · whisper audio transcription for captions · sub-only via logged-in browser profile |

**Do not skip in v1**: state-in-URL and chat-message→clip — the first kills the "lost my
config" tax forever; the second is the feature's own best onboarding ("I remember the moment,
not the timestamp").
