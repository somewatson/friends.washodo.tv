# Clips: Copyparty as the public clip library (auto-save, permalinks, MM links)

Goal: store saved clip MP4s on the team's **Copyparty** instance (`https://copypasta.puddotv.com`)
instead of local server disk. Copyparty is the source of truth for the video bytes; the app's
DB is the source of truth for the mapping; the app exposes **stable public permalinks**
(`/clip/<clipId>`) that render a full clip page (video from Copyparty, screenshots, details,
copy-link button, comments), a **public collection page** (`/clips`), and shares the permalink
in the Mattermost clip cards.

Decisions locked in with the user:
- Download function is **disabled until Copyparty is configured AND verified**.
- Auto-save after download; **delete the local MP4 right after the upload verifies**.
- Copyparty URLs are stored in the DB (`clip_entries.cp_url` + `cp_uploaded_at`).
- Permalinks + collection page + Copyparty hotlinks are **public-facing and shareable** (no login).
- The public clip page shows the clip's **screenshots + details + a Copy-link button**, and allows **comments from logged-in users**.
- Admin config on `/warden/clips`; **password/secret lives in `.env`** (repo convention), not DB.

Status: **implemented** (code + tests; verified with `npm run lint`, `npm run build`, `npm test` — 568/568). Feature is opt-in: everything degrades to today's behavior until `COPYPARTY_PASSWORD` is set and Warden → Clips config is saved + Test succeeds.

---

## Background — what already exists (leverage)

| Piece | Where | State |
|---|---|---|
| Browserless clip download → `data/clip-videos/<clipId>.mp4`, local serve route + status probe | `chat.intelligence.ts` (`startVideoDownloadJob`, `pullClipVideo`, `browserDownloadClipVideo`, `getSavedClipVideo`) + `warden.routes.ts` (`/api/admin/llm/clips/:id/video`, `/video/status`) | ✅ implemented (`goals/clips-mm-card-chat-thread-video-download.md`) |
| `clip_entries` table + `upsertClip` / `listClips` / `getClip` + migration pattern | `src/repositories/llmRepository.ts` | ✅ |
| MM clip caption card (ordered fields, chat-in-thread, re-caption hint) | `chat.intelligence.ts` `postClipCaption` | ✅ |
| `siteBase()` (BASE_URL-derived host for links) | `chat.intelligence.ts` | ✅ |

Copyparty instance: **`https://copypasta.puddotv.com`** (public). Node has no deps for the
interface: Copyparty's documented script path is a plain **HTTP `PUT`** ("stash"), authenticated
with the bare **password** `PW: <password>` (password-only mode — each account's password logs
you in as that account, so the env's `COPYPARTY_PASSWORD` scopes it to the right folder),
returning a hotlink with `?want=url`, overwriting with `?replace`. No filesize limit.

---

## 1. Config — admin UI (DB) + secret (`.env`)

**`/warden/clips` config card** (recommended placement — it gates the download button on that page):
- `bot_settings.copyparty_config` (JSON blob, same pattern as `twitch_clips_token`):
  - `server_url` — what the app uses to upload/verify/pull (e.g. `https://copypasta.puddotv.com`)
  - `share` — the per-env parent vpath (e.g. `Washodobot`); files land in `<server_url>/<share>/<Env>/Clips/<name>` where `<Env>` = `Dev|Staging|Production` and `Clips` is a hard-coded leaf
  - `public_base` — optional; browser/crew-visible host if it differs from `server_url`
  - `verified_at` — set by a successful Test; cleared on failure
- **No username in the UI**: Copyparty auth is **password-only by default** — a warden **"Send username" toggle** (off by default) guarantees the app sends the bare `PW: <COPYPARTY_PASSWORD>`; each password resolves to its own Copyparty account, so the per-env folder confinement still works with zero username handling. Ticking the toggle (Copyparty `--usernames`) switches to `PW: <user>:<password>` via `COPYPARTY_USERNAME`.
- **Test connection** button: PUT a tiny blob → check response → delete it → stamp `verified_at` (status text: OK/HTTP error).
- Status pill on the page: `Copyparty: not configured / ✗ not verified / ✓ verified …` + the effective share + auth mode.

**Secret (`.env`, gitignored):**
- `COPYPARTY_PASSWORD=<pw>` (required; one distinct password per env account) and optional `COPYPARTY_USERNAME=<user>` (only for `--usernames` instances) — placeholders in `.env.example` so `npm run env:check` reports them.

## 2. Client — `src/services/copyparty.client.ts`

Tiny wrapper (mirrors `twitch-clips.service.ts` style), shared later by the VOD-cutter
(`internal_clips`) so both features use one storage tier:
- Path layout: `<server>/<share>/<Env>/Clips/<name>.mp4` — each segment individually URL-encoded; a `bases()` helper exposes the exact server + public prefixes so the public-page allowlist can't drift.
- `upload(localPath, remoteName)` — streamed `PUT …?want=url` with bare `PW: <password>` (or `PW: user:password` only when the username toggle + `COPYPARTY_USERNAME` are set); always sends `Replace: 1` (Copyparty only honours `replace` as a multipart url-param — the header is what makes a raw PUT overwrite), so **re-fetching never creates a second copy**; 180s timeout. After each upload a best-effort sweep lists the folder (`?ls` JSON) and deletes `name-*` lookalike artifacts (needs the bot user to also have `r`-list on the volume; skipped + logged otherwise).
- `verify(remoteName, expectedBytes)` — HEAD with auth; compare Content-Length **before** any local deletion.
- `getStream(remoteName)` → readable stream — for the later transcription step (server pulls MP4 → transcribe → discard temp).
- Errors are structured (`ok:false, note`) — never throw into the job silently.

## 3. Hard gate — no verified Copyparty → no downloads

- **UI**: the 📥 Download video button is disabled (tooltip reason) until config present + verified.
- **Route**: `POST /api/admin/llm/clips/:id/video` returns `503 { error }` when the gate is unverified (defense in depth).
- Manual "📤 Save to Copyparty" (for clips downloaded before the feature) is gated by the same flag.
- Verification cached/light (like the editor probe); pill shows e.g. "verified 2h ago".

## 4. Download → auto-save → delete local (never lose data)

Inside `startVideoDownloadJob`, after the file is on local disk:
1. **upload** via `copyparty.client` (stream the local file).
2. **verify** bytes vs local size.
3. Only then: persist `cp_url` + `cp_uploaded_at` (DB) and **delete the local MP4** (`removeFile`).
4. Job log records each step (`upload → verify → saved`).
- **Upload/verify failure ⇒ keep the local file** + surface the error (anti-silent-failure): the card keeps working locally and the pill shows the failure.
- Copyparty **unconfigured** ⇒ behavior identical to today (which now also means the gate blocks downloads anyway).

## 5. DB — Copyparty URLs on the clip row

- Add `cp_url TEXT` + `cp_uploaded_at TEXT` to `clip_entries` via the repo's existing migration pattern.
- `upsertClip` / `getClip` / `listClips` carry them; add a `savedOnly` (or `cp_url IS NOT NULL`) option to `listClips` for the collection page.
- This replaces the fs-probe as the saved-state source; the card pill derives from the row.

## 6. Public share layer — clip page + collection

Public (people without any session must reach them — **add to the API-key bypass in `server.ts`**: `'/clips'` in `PUBLIC_ROUTES`, `'/clip/'` in `PUBLIC_PREFIXES`):

- **`GET /clip/:clipId`** → a real **public clip landing page** (not a bare redirect) rendered from `clip_entries` (unknown clip → 404 page). Layout:
  - **Details**: clip title, channel, creator, clipped-at (localized), views, caption + description + tags (all public-safe fields).
  - **Video**: HTML5 `<video controls preload="metadata">` with the **allowlisted Copyparty hotlink** as `src` when saved (`cp_url` is checked against the client's own server/public base prefixes — a stray DB row is never hotlinked). Not saved yet → a friendly "▶ Watch on Twitch" link/embed fallback + "not saved to the library yet" note.
  - **Screenshots**: the poster thumbnail (Twitch CDN link from the row) always; the captured frames served from the server — small public route `GET /clip/:clipId/frames/:name` reads `data/clip-frames/<clipId>/*` (images we generated; cache headers). Rendered as a small gallery.
  - **Copy-link button**: one click copies `https://<siteBase()>/clip/<clipId>` (Clipboard API with `execCommand` fallback) + "Link copied!" toast — encourages re-sharing. OpenGraph tags (`og:title`, `og:image` = poster, `og:url`) so pasted links preview nicely.
  - **Comments** — see §6b.
- **`GET /clips`** → **collection page** (public, site styling): thumbnail grid of saved clips (title, channel, creator, date), newest-first, filters matching the warden toolbar where cheap; each item → `▶ Watch` (`/clip/<id>` page) + Twitch link. Extends later to internal VOD cuts (`wf_…` permalinks join the same list).
- Registered as plain `app.get` routes (like `/feed`, `/digest`) — no warden auth, no `requireAuth`.
- The warden clips page pill/link shows the **permalink** (`<siteBase()>/clip/<id>`) with a copy button rather than the raw Copyparty URL.

### 6b. Comments (logged-in users)

- New SQLite table `clip_comments` (id, clip_id, user_id, body, created_at) via the repo's existing migration pattern; repo methods `listClipComments(clipId)` / `addClipComment(clipId, userId, body)` — DB-backed state per repo convention.
- **Reading is public**: comments render on the clip page for everyone.
- **Writing requires login**: reuse the site's existing user accounts + session/CSRF guards (the pattern already used by other authenticated routers); the public page shows a comment box when logged in, a "log in to comment" link otherwise; POST is auth-gated server-side (not just hidden UI).
- Safety: length cap on the body, plain-text rendering (no HTML), basic normalization; keep moderation minimal for now (violating comments can be deleted via SQL / future warden view).

## 7. Mattermost

- The caption card gains a field **`Video: <siteBase()>/clip/<clipId>`** placed **after `Watch`** (per the locked field order).
- Self-healing: the permalink resolves at click time, so caption-before-save needs no thread update; if the clip is saved later the same link starts working.
- No Copyparty host details leak into MM.

## Rights / ops notes

- Only share clips the community has the rights to (existing VOD-cutter goal constraint applies to the public collection).
- Copyparty read policy: the `clips` share should be **public-read + write-protected** (the bot's password gates uploads only) so hotlinks work for everyone.
- `data/clip-videos/` shrinks to a transient working dir once Copyparty is the store.

## Verification

- `npm run lint` → `npm run build` → `npm test` (green with Copyparty unset — feature is opt-in).
- Manual: config card save + Test pill; gate (button disabled + route 503) before verify; download → job log `upload → verify → saved` → local MP4 gone → `cp_url` in DB → permalink pill; `GET /clip/<id>` renders the public page **without** a warden session — video plays from Copyparty when saved, Twitch fallback when not, poster + saved frames gallery visible, Copy-link copies the page URL, OG tags present; `/clips` collection renders public; comments: public list renders for everyone, POST rejected (401/login link) when logged out and accepted when logged in; MM card shows the `Video` permalink; failure case (bad password) keeps the local file and surfaces the error.

## Related

- `goals/clips-mm-card-chat-thread-video-download.md` — the download pipeline this layers on.
- `goals/clips-historical-browse-and-vod-cutter.md` — VOD cuts now reuse the Scribe worker, which pushes straight to Copyparty (`upload_prefix`); Ward stores only permalinks, so the `data/internal-clips/` disk risk is gone — the public library's `/clip/<id>` pages can serve these the same way.
