# Clip frame-grab: dismiss the mature-content gate & hide player chrome

Goal: make the browserless clip frame-grab (`browserlessFrames` /
`seekAndShotTiers` / `captureScreencast` in `src/services/chat.intelligence.ts`)
produce **real, clean clip frames** for every clip:

1. **Dismiss the Twitch mature-content gate** ("Just one second… / Start Watching")
   the way a human would (click **Start watching**, ticking any 18+ checkbox
   first), and when it can't be dismissed, **refuse to save/emit the gate** —
   return a distinct `gated:` note so the grab job + clips queue card say *why*.
2. **Hide the player chrome** (pause icon, timestamp, 1080P, settings gear,
   fullscreen, progress bar) before each screenshot by parking the mouse out of
   the player and letting Twitch's idle auto-hide kick in (~2s).

Feature owner: Some Watson / crew. Status: **planned** — plan only, no code yet.

## Context / root causes found (corrected)

- **The gate does NOT produce 0 frames — it produces 3 bogus gate screenshots
  that are saved as if they were real frames.** On a gated clip Twitch mounts a
  real `<video>` element *behind* the mature-content overlay, so today's flow
  passes all its checks and then screenshots the player region with the overlay
  painted on top:
  1. `waitForSelector('video')` succeeds (a video element exists),
  2. mute + `v.play()` + the readiness poll (`readyState ≥ 2` / `currentTime > 0`)
     **passes** — the underlay video really is playing, just obscured,
  3. `seekAndShotTiers` seeks 25/50/75% and screenshots the player region each
     time → **three byte-identical gate images**,
  4. `saveClipFrames` persists them, `summaryOk` stays `true` (frames.length > 0),
     so the caption run ships gate images to the LLM as "sampled frames".
  **Silent garbage, worse than 0 frames.**
- **Proof on disk** (verified): `data/clip-frames/PluckySwissCrabsRitzMitz-*/frame-{1,2,3}.png`
  are all **30,695 bytes, md5 `d42d336b…`** (identical ×3) and vision-confirmed
  to be the exact gate page (matches `clip-just-one-second.png` and
  `visual-loop/reference/start-watching-gate.png`: "Just one second…", "Mature-rated
  game, Sexual Themes", purple **Start Watching**, gray **Go Home**). Control clips
  (`WittySingleHeron…`, `CourageousAssiduous…`, `VenomousNurturing…`) are real
  gameplay frames — so the pipeline works in general and only gated clips break.
- **Player chrome shows in captures** because the play sequence leaves the mouse
  parked at (640,360) over the player; Twitch auto-hides the chrome only after
  ~1.5–2s of mouse idle, which never happens before the screenshots run. The
  real frames vision-examined show the purple progress bar, "1080P" and the
  running timestamp, confirming the chrome is captured today.
- **Reference fixture added** (already in the repo): `visual-loop/reference/start-watching-gate.png`
  + a "Reference screenshots" section in `visual-loop/README.md` — usable by the
  visual-loop vision pass to verify a capture is/isn't the gate.

## Scope

- `src/services/chat.intelligence.ts` only — `browserlessFrames()`,
  `seekAndShotTiers()`, `captureScreencast()`, plus small helpers.
- No schema / DB / UI changes (the job log + queue card already surface `note`).
- No changes to the poster-frame (thumbnail) path, caption LLM call, or MM cards
  (they consume what `buildClipImages` gives them; the fix is upstream).
- Open question (see bottom): apply gate handling to the **Download video** job too?

## 1. Gate detection

- After `page.goto`, probe for the mature-content gate (best-effort, wrapped):
  - button with text **"Start watching"** (exact-ish; Twitch may also expose a
    `data-a-target` marker for the mature player — text-first, keep 2–3 alternates);
  - heading **"Just one second…"** / body **"This content may not be appropriate"**.
- Return a boolean + a text hint (`gatePresent`), and log when found:
  `[ChatIntelligence] Mature-content gate on <clipId>`.

## 2. Dismiss + verify (the "click Start watching" behavior)

- If the gate is present and an 18+/consent checkbox renders first, tick it.
- Click **Start watching** (Playwright `getByText('Start watching', { exact: true })`
  → `.first().click()`, wrapped so a miss is just `false`), settle ~1.5s.
- **Re-probe**: the gate is only considered dismissed when the overlay markers are
  gone. Retry the click once. Never proceed to screenshots while the gate shows.
- Because the readiness poll can pass on the *underlay* video before the click,
  **re-run readiness** after the overlay is gone (the existing poll logic).

## 3. Refuse to emit bogus frames

- If the gate is present but can't be dismissed after ≥1 retry → `browserlessFrames`
  returns `frames: []` with **`gated: mature-content warning could not be dismissed`**
  (`buildClipImages` already logs non-ok attempts at `step: 'browserless frames'`,
  so this lands in the grab-job log and the clips queue card; nothing is saved,
  `summaryOk` stays false, captions skip frame images).
- **Post-capture sanity check** (belt-and-braces, catches non-gate stuck surfaces
  too): if the 3 sampled frames are byte-identical, treat the grab as failed —
  a real 25/50/75% seek should not yield one identical file 3× (cheap `Buffer.equals`
  on the base64-decoded frames; no vision model needed per run).

## 4. Hide the player chrome before screenshots

- In `seekAndShotTiers`, per seek point, **before** the screenshot (Tier A element
  shot and Tier B viewport-crop fallback):
  1. read the `video` bounding box,
  2. `page.mouse.move(x, y)` to a point **outside** the player (e.g. (20,20) or just
     above the player's top edge) — a pure mouse move; never click outside the
     player (a stray click could pause the clip or hit the channel link),
  3. wait ~**2000 ms** for Twitch's idle auto-hide,
  4. screenshot.
- Same treatment at the start of `captureScreencast` (records composited frames).
- Video keeps playing: moving the mouse does not pause it; only the chrome hides.
- Back-pocket fallback (not implemented unless needed): force-hide via the player's
  own hidden-state class if a future Twitch layout pins the controls open.

## 5. Cleanup of already-polluted data (decision needed, see questions)

- `data/clip-frames/PluckySwissCrabsRitzMitz-*/frame-{1,2,3}.png` are 3 bogus gate
  images on disk; the caption row for that clip already records gate images were
  sent. Pick: (a) delete + re-grab post-fix, or (b) leave, just re-grab/`!retry`.

## Verification

- **Unit**: gate detector + dismisser with a fake `page` (gate present → checkbox
  + click called; gate stuck → `false`); byte-identical post-check (3 equal frames
  → fail). `browserlessFrames` imports playwright dynamically, so factor the logic
  into a testable helper (matches the repo's axios-mock testing style).
- **Visual loop**: grab a known gated clip pre-fix (gate saved — reproduces the bug)
  and post-fix (real frames — proves the click worked), comparing against
  `visual-loop/reference/start-watching-gate.png` via the vision pass.
- **Chrome check**: post-fix grabs show gameplay frames **without** progress bar /
  timers / 1080P / gear / fullscreen icons.
- `npm run lint` + `npm run build` (and the frame-grab-related jest suites) before
  commit.

## Questions

1. Purge the 3 bogus `PluckySwissCrabs` frames + re-grab now, or after the code lands?
2. Same gate handling on the **Download video** path (`browserDownloadClipVideo`
   opens the same clip page in browserless) — frames-only, or shared helper?
3. Keep gate-dismissal and chrome-hiding as one change set or two commits (easy bisect)?
