# Clips page polish (sort/filter + in-page frame zoom) & MM thread-command fix

Goal: finish the `/warden/clips` UX — real default ordering plus user-facing
**sort + filter controls**, in-page **frame zoom** via a lightbox (instead of
`<a download target=_blank>` wrappers), and fix the **Mattermost thread-review
commands** (`!safe` / `!dismiss` / `!review` / `!rescan` / `!retry`) so replying
*inside* a flag/recap/clip thread actually acts on that thread instead of replying
in the channel with "these commands only work as a reply to a … thread".

Feature owner: Some Watson / crew. Status: **in progress**.

## Context / root causes found

- **Thread commands broken**: `interactive.receiver.ts` reads only `root_id` from
  the Mattermost outgoing-webhook payload — but **the MM outgoing-webhook payload
  does not include `root_id`** (published fields: `token`, `team_id`,
  `channel_id`, `post_id`, `text`, `trigger_word`, …). So a thread reply arrives
  with `rootId = undefined` → the bot takes the "only work as a reply to a
  thread…" branch and posts that hint **to the channel** (`root_id: undefined`
  in `sendResponse`). Verified by prod logs:
  `@wardbot !safe` / `@wardbot !retry` → channel reply with the hint.
  Fix: resolve the thread root from the reply's `post_id`
  (`GET /api/v4/posts/{post_id}` → `root_id ?? parent_id`) with a small TTL cache
  and non-silent fallback.
- **Frame zoom is fake**: the saved-frames renderer (`clips.ejs` ~L200) and the
  grab-preview renderer (`pollFramesJob` ~L316) both wrap thumbs in
  `<a href="data:…" target="_blank">` / an auto-clicked `<a download>` — i.e. a
  new tab / a download, never an in-page zoom.
- **Ordering exists, controls don't**: `llmRepository.listClips` orders
  `clipped_at DESC, created_at DESC` (fine default) but `/warden/clips` has no
  sort/filter UI and no server-side `?q=&channel=&spike=&caption=&sort=` support
  for deep-linkable filter states.

## Scope

- MM Webhook path only (`/mattermost/webhook`); no Discord changes.
- Clips page client + server; no schema changes (clip_entries already has all
  fields we need).
- Client-side sort/filter is implemented **also** as a thin layer over the
  server-rendered cards (instant UX), while the primary addressable state comes
  from server query params (deep-link / share). Toolbar always reflects the
  active query via locals re-rendered from `req.query`.

## 1. Thread-command fix (`src/services/interactive.receiver.ts`)

- Read `post_id` from the webhook body alongside `root_id`.
- Add `rootId` + `postId` to the per-webhook log context line (masked token).
- When `rootId` is empty and `post_id` present: resolve
  `GET {server}/api/v4/posts/{post_id}` (bot token, 8s timeout), use
  `res.data.root_id ?? res.data.parent_id` as the effective root.
- Small LRU-ish TTL cache `post_id → {rootId, at}` (e.g. 10 min) so rapid
  thread replies don't re-fetch the same post.
- If resolution fails (or no `post_id`): keep current always-answer hint text,
  post it to the channel, and log `DEBUG/INFO` (anti-silent-failure rule).
- No downstream changes: `handleMgmtCommand` + `sendResponse(rootId)` already
  honor a resolved root.

## 2. In-page frame zoom (`views/admin/clips.ejs` + `public/admin.css`)

- One shared lightbox overlay in the page: fixed dim backdrop (blur, matches
  `.modal`), centered large `<img>` (`max-width:90vw; max-height:82vh;
  object-fit:contain`), caption bar `label · N / M`, ✕ close, prev/next arrows,
  backing-click + `Esc` to close, `role="dialog" aria-modal`.
- Saved-frames renderer: plain `<img>` thumbs (88×50 as today); click opens the
  lightbox with that frame's data-URL. Remove the `<a download>` click
  workaround.
- Grab-preview renderer (`pollFramesJob`): rendered thumbs keep their 150px
  size but stop being `<a target=_blank>`; click opens the same lightbox with
  the live `job.images` set.
- Helpers + keyboard handling live in the page's existing inline script
  (`openClipLightbox(frames, idx)` + state), matching the page's current style.
- Keep the clip thumbnail → Twitch link behavior unchanged (zoom applies to
  grabbed/saved frames only, per decision).

## 3. Ordered / sortable / filterable clips

### 3a. Repository (`src/repositories/llmRepository.ts`)
Extend `listClips(opts)` with:
- `q` — `(channel LIKE ? OR title LIKE ? OR creator LIKE ?)` (`%term%`-bound).
- `channel` — already exists (≈ equality on normalized channel).
- `spikeOnly` — `spike_hour IS NOT NULL`.
- `caption` — `all | captioned | missing`
  (`missing` → `caption IS NULL OR trim(caption) = ''`;
   `captioned` → `caption IS NOT NULL AND trim(caption) != ''`).
- `sort` — whitelist map only (no user SQL):
  - `newest`  → `clipped_at DESC, created_at DESC` (default)
  - `oldest`  → `clipped_at ASC, created_at ASC`
  - `views`   → `coalesce(views,0) DESC`
  - `title`   → `title COLLATE NOCASE ASC`
  - `channel` → `channel COLLATE NOCASE ASC`
- `limit` stays `≤ 300` (route passes 200).
- Add `distinctChannels()` → ordered unique channels present in `clip_entries`
  (for the toolbar `<select>`).

### 3b. Route (`src/routes/warden.routes.ts` `/warden/clips`)
- Parse: `channel` (string), `q` (string ≤80), `spike` (`1|true`), `caption`
  (`all|captioned|missing`), `sort` (from the whitelist).
- Pass through to `listClips`; add `channels = distinctChannels()` and re-echo
  the active params as locals so the toolbar reflects server state.

### 3c. View (`views/admin/clips.ejs`)
- **Toolbar card** above the grid (styled like the crawl-queue card):
  - search `<input name=q>` (submit-on-Enter / explicit Apply)
  - channel `<select name=channel>` with options from `channels` (+ "All channels")
  - spike `<input type=checkbox name=spike>` (+ label)
  - caption-status `<select name=caption>` (`all | captioned | missing`)
  - sort `<select name=sort>` (the 5 whitelisted)
  - live `showing X of N` pill (client-side count)
  - Reset link to `/warden/clips`
  - toolbar wraps on narrow screens (no horizontal scroll)
- Per-card data attrs: `data-clipped-at` (raw ISO), `data-views`, `data-title`,
  `data-channel`, `data-caption` (`1/0`), `data-spike` (`1/0`) so the client-side
  filter/sort is stable even after the `[data-utc]` localizer rewrites visible
  timestamps.
- Client-side `initClipToolbar()`:
  - search filters by `channel/title/creator` substring (like the existing
    `initListFilters` helper in `admin.js`);
  - channel / spike / caption selects filter instantly (also kept server-side);
  - sort reorders the grid children via `Array.prototype.sort` + `appendChild`;
  - hidden via `style.display='none'` (preserves open `<details>` state);
  - updates the `showing X of N` pill + an empty-state fallback.
- The grabbing/frames/re-caption JS stays untouched except for the zoom change.

## Verification

- `npm run lint` (js/css/html/ts) + `npm run build` (type check + emit) after
  each feature.
- `npm test` — no API-surface changes; suite should stay green (549 tests).
- Visual loop (local dev, tunnel `APP_URL`):
  - `/warden/clips` desktop + mobile captures with several
    `?sort=&spike=&caption=&q=` combos;
  - saved-frames lightbox open (open 📸 Saved frames → click thumb) and
    grab-preview lightbox;
  - vision subagent pass over `*-viewport.png` / `-1024.png` copies for the
    toolbar + lightbox states; width-consistency check per README.
- Prod (user): deploy (`git push + ./re.sh`), then reply inside a flag thread
  with `@wardbot !dismiss` and confirm (a) it acts on the flag and (b) the reply
  lands **in the thread**; webhook log shows a resolved `root_id`.
