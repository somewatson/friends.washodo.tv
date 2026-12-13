# Clips: MM card reorder/rename (drop Views), chat-in-thread, and a browserless "Download video" button

Goal: polish the clip Mattermost message (reordered + renamed fields, `Views` dropped, chat
moved from the main post into the thread after the LLM details reply) and add an isolated
**Download video** button on `/warden/clips` that fetches the real MP4 via browserless
(Approach A — server pull of the discovered signed URL — with Approach B — in-browser
`download.saveAs` — as the fallback when the CDN 403s).

Status: **implemented** (code + tests; verified with `npm run lint`, `npm run build`, `npm test` — 555/555).

## Context / root causes found

- **MM clip card current shape** (`postClipCaption`, `src/services/chat.intelligence.ts`):
  `text` = thumbnail + `**Generated caption:**` + `**Description:**`; `fields` =
  `Clip`, `Creator`, `Views`, `[Chat spike]`, `[Re-caption]`, `Watch`. The blue
  "Chat around the clip" attachment is appended to the **main post** when chat exists.
- The thread is currently: root card → LLM-details reply (`postToActionThreaded`) →
  re-caption hint (`postThreadReply`, posted last so it stays on top).
- **Views is noise**: clips picked up by our crawl are fresh and low-view; drop `Views`
  from the MM card only (the warden clips page keeps its "N views" line + "Most viewed" sort).
- **Why a naive browserless download never worked**: the public clip page has no anonymous
  download button (nothing for Playwright's download event to hook without triggering it),
  and the player's `<video>` pulls a **signed CDN MP4 URL**
  (`clips-media-assets2.twitch.tv/…`) that 403s from a fresh, cookie-less request. The
  official Helix `/helix/clips/download` endpoint works only on channels where the connected
  `clips:edit` account is an **editor** (already surfaced on the clips page as editor pills).
  So browserless is the right tool, but its job is to *unlock* the file (discover URL +
  session cookies), not to "download a file the page offers".

## Scope

- MM clip message only; no Discord changes.
- Warden clips page: additive Download-video button + routes + job plumbing; the existing
  "Grab frames" / "Re-caption" buttons and JS stay untouched. No DB/schema changes, no new
  env vars (reuses `BROWSERLESS_URL` / `BROWSERLESS_TOKEN`); files land under
  `data/clip-videos/<clipId>.mp4` (gitignored `data/` pattern, mirrors `data/clip-frames`).

## 1. Mattermost clip card — reorder + rename + drop Views

File: `src/services/chat.intelligence.ts` → `postClipCaption`.

Final layout (thumbnail line stays on top, clickable → Twitch):

```
✂️ #somewatson — clip caption
[thumbnail]
Clip Title:        the man who taught stormtroopers how to shoot   ← "Clip:" renamed, FIRST
Creator:           puddotv                                          ← second
Generated Caption: Stormtrooper aim in full effect 💀              ← moved in as a field
Generated Description: Watson is blasting away at scavengers…      ← "Description:" renamed, here
Watch:             https://www.twitch.tv/somewatson/clip/…
```

- `text`: **only** the thumbnail line (caption/description move out of the text body).
- `fields` (order): `Clip Title` → `Creator` → `Generated Caption` → `Generated Description`
  (omitted when absent) → `[Chat spike]` (conditional) → `[Re-caption]` (conditional) →
  `Watch`.
- **No `Views` field.** Warden clips page unchanged (keeps "N views" text + views sort).

## 2. Chat around the clip → moved into the thread

Same function. New thread order per target (`roots` loop):

1. Root card
2. LLM details reply (unchanged, from `postToActionThreaded`)
3. **"Chat around the clip"** reply — new `postThreadReply` right after the LLM details
   (blue attachment, same chatChrono formatting; "no chat captured in the ~10 min before
   this clip" when empty)
4. Re-caption hint (still last, stays on top)

- Remove the blue chat attachment from `mainAttachments` (move, not copy).

## 3. "📥 Download video" button (browserless — A with B fallback)

Isolated pipeline: downloads ONLY the video file. No caption, no frame capture, no
thumbnail scrape.

### 3a. Service (`src/services/chat.intelligence.ts`)
- New `VideoJob` interface + `const videoJobs = new Map<string, VideoJob>()` (mirror
  `FramesJob`: `runId`, `status`, `stage: 'discover' | 'download' | 'done'`, timestamps,
  `log: FrameAttempt[]`, `bytes`, `error?`).
- `getJob(runId)` → also check `videoJobs` (`dl_*` ids) so the existing
  `/api/admin/llm/jobs/:runId` poller works.
- `startVideoDownloadJob(clipId)` → `{ ok, jobId, error }`; background:
  1. **discover** — reuse the proven browserless play sequence (`browserlessFrames`):
     `connectOverCDP(BROWSERLESS ws)` → context (UA/viewport) → goto clip URL →
     mute + mouse-click + play → wait `video.readyState ≥ 2` → read `video.currentSrc` +
     `context.cookies()` → close browser. If `currentSrc` is `.m3u8`, resolve the playlist
     to the top-variant MP4 (server-side HTTP with the same headers).
     *Extract the shared session/play steps so the sequence isn't duplicated between the
     frame grab and the download.*
  2. **A — server pull**: `axios` stream GET of the signed URL with
     `User-Agent` (same as the browser), `Referer: https://www.twitch.tv/`, and the browser
     cookies; follow redirects; timeout ~2 min; size cap ~512 MB; write to
     `data/clip-videos/<safeClipId>.mp4`; stream progress updates `job.bytes`/`updatedAt`.
  3. **B — fallback on HTTP 403**: reconnect the browser → `Browser.setDownloadBehavior`
     (allow) → inject `<a href=<url> download="clip.mp4">` + click →
     `page.waitForEvent('download')` → `download.saveAs(dest)` (streams over CDP to the
     app process); verify byte count.
  4. Mark done with summary (bytes, path) or step-logged error (anti-silent-failure:
     every skip/fail is logged at DEBUG/INFO + surfaced in the job log).
- `getSavedClipVideo(clipId)` → filesystem probe → `{ exists, bytes, name }` (mirror
  `getSavedClipFrames`); `clipVideoPath(clipId)` helper.

### 3b. Routes (`src/routes/warden.routes.ts`)
Ride the existing `/api/admin` public-prefix + warden-cookie auth (same as frames/chat):
- `POST  /api/admin/llm/clips/:id/video` → `startVideoDownloadJob` → `202 { ok, jobId }`
  (404/503/400 mirrors of the frames route).
- `GET   /api/admin/llm/clips/:id/video` → `res.download(path, name)` when the file exists,
  else `404 { ok: false }`.
- `GET   /api/admin/llm/clips/:id/video/status` → `{ ok, exists, bytes, name }`.

### 3c. View (`views/admin/clips.ejs`)
- Actions row per card: new "📥 Download video" button (`data-download="<clip_id>"`) next to
  🖼 Grab frames / Re-caption, plus a hidden progress div `[data-download-progress]`.
- JS: POST the job → poll `/api/admin/llm/jobs/:runId` (reuse the `pollFramesJob` pattern)
  → render step log + "✓ saved N MB" + a "⬇ get file" link to `GET …/video`; show the
  failure reason on error. Existing `data-frames`/`data-recap` handlers untouched; lazy
  `video/status` probe can show an already-saved chip on load.

### 3d. Tests
- Existing `tests/clipCrawlAndFrames.test.ts` assertions (browserless-frames log, editor
  probe) must stay green — no frame/direct-download paths change.
- Add small, additive tests without mocking playwright: `getSavedClipVideo` probe
  (exists/missing/bytes) and `startVideoDownloadJob` error path (clip not found /
  browserless not configured → clean job error).

## Notes / guardrails

- `chat.intelligence.ts` is already >1000 lines (pre-existing) — keep the diff additive and
  tight; no broad refactor in this change.
- Follow AGENTS conventions: timeouts + backoff on HTTP, throttled logging (no log storms),
  log skipped/empty paths at DEBUG/INFO, `1` command per shell call, `npm run lint` +
  `npm run build` before commit, `npm test` compared against the known pre-existing
  failures baseline.

## Verification

- `npm run lint` → `npm run build` → `npm test` (vs pre-existing baseline).
- MM: trigger one re-caption / test post and eyeball (a) new card order — Clip Title,
  Creator, Generated Caption, Generated Description, Watch — no Views — and (b) thread
  order: root → LLM details → Chat around the clip → hint.
- Warden: hit "📥 Download video" on a clip; job log shows discover → download; file lands
  in `data/clip-videos/<clipId>.mp4`; "⬇ get file" serves it. If the CDN 403s, confirm the
  B fallback path fires and still saves the file.
- The saved file then feeds the follow-up piece (download → transcribe → chat context).
