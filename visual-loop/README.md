# Visual Feedback Loop

Tools that give the agent "eyes" on the app: a remote **Browserless** instance
drives a real headless Chrome against the app, captures screenshots + rendered
HTML, and the agent audits them.

## Current architecture (2026-12)

```
[ dev machine: npm run dev on :4000 ]
        │  (optionally)
        ▼ ngrok tunnel
https://<your-tunnel>.ngrok-free.dev                ← public entry to the local instance (APP_URL env)
        ▲
[ browserless 192.168.1.166:3500 ] ──(CDP wss)── [ local-capture.js / verify-connection.js ]
        ▲
     navigates to a target URL
```

- **Browserless**: `http://192.168.1.166:3500` (Docker on the LAN server). Reach
  it **directly over the LAN** — never through ngrok.
- **App targets**:
  - Deployed staging: `https://washodofriends.somewatson.com` (public; no tunnel).
  - Local dev instance: `http://localhost:4000` here — public only via the
    **ngrok tunnel** URL when the browser (browserless) can't reach the LAN IP.
- **Auth**: warden admin pages need the `warden_auth` cookie; both scripts log in
  through `/warden-gate` (ADMIN_USERNAME / ADMIN_PASSWORD).

## Scripts

| Script | What it does |
| --- | --- |
| `verify-connection.js` | Stepwise connectivity probe: route manifest → browserless → page load → (`--login`) warden login + `data-route` check. |
| `local-capture.js` | Full audit: discover routes from `/api/visual-loop/routes`, log in once per viewport, capture every route × viewport into `screenshots/audit-<ts>/` (+ `latest/` mirror). `node local-capture.js <route>` for one route. Full-page shots wider than 1024px also get a downscaled `-1024.png` vision copy. |

Viewport mechanics: each page gets `setViewportSize` **plus** CDP `Emulation.setDeviceMetricsOverride({ mobile })` — the first sizes screenshots, the second makes the mobile/tablet CSS apply (with only `setViewportSize`, browserless lays the page out at the window width ~800 and "mobile" captures show the desktop layout; see `applyViewport`).
| `resize-png.js` | Dependency-free PNG downscaler (Node `zlib` only): `node resize-png.js <src.png> <out.png> [maxWidth=1024] [maxHeight=0]`. Copies when nothing to do. Used by `local-capture.js` for the vision copies and by hand to compress an existing archive shot for a vision pass. |

## 👁 Vision reviews (image size)

The vision subagent's cost scales with image size — Qwen-VL lays an image out on
~28px patches, so a shot costs roughly `(w/28) × (h/28)` tokens, capped server-side
by llama.cpp's `IMAGE_MAX_TOKENS` (set to **4096**; raise for dense small text,
lower for speed). Small images are *not* padded up, so viewport shots stay cheap.
The round-trip cost is encoder prefill, which grows faster than the token count on
this server (~130 tok/s CPU; a 1080p screenshot at 2048 is "readable", a
1920×4000 full page would want ~10K+ ≈ minutes of prefill).

So:

1. **Single-screen checks** (default): pass the **`*-viewport.png`** capture.
2. **Full-page checks** (only when the section you care about is below the fold):
   pass the **`*-1024.png`** vision copy, never the archive PNG. `local-capture.js`
   generates it automatically next to any full-page shot wider than 1024px
   (narrow pages — mobile/tablet columns — are already within budget and get no
   copy). The archive PNG `<name>.png` stays for human review.
3. **Compress on demand**: actually sent more than you planned? Downscale any
   captured PNG yourself with `node resize-png.js <src> <out> [maxWidth]`
   (e.g. width 1024 keeps a full page ≈ 2–4K tokens ≈ fast).

**Include a width-consistency check in every profile sweep**: pages are centered
on a column flex body, so ask the vision agent to compare the rendered
content-column width across profiles and **flag any profile whose content column
is visibly narrower than the standard** (sparse profiles used to collapse to
~581px vs the 1100px standard; `.page-content` now forces
`max-width: var(--container-max)`). A cheap programmatic cross-check: measure
`document.querySelector('.page-content').getBoundingClientRect().width` per
profile and compare.

`layout-audit.js` covers the objective fallback (overflow, contrast, tap targets)
when vision is unavailable. Contrast is alpha-aware: semi-transparent fills are
composited over the real backdrop before the WCAG ratio is computed (so tinted
elements like `.nav-item.active` are not mis-flagged), and textless elements
(sliders, icons) are skipped.

**Server knobs (llama.cpp / vlm-1):** the server boots with *no* minimum image
tokens (small shots stay small → cheap). Qwen-VL warns it prefers ≥1024 tokens
for **grounding** tasks (precise localization / reading very fine text); if that
starts failing, add `--image-min-tokens 1024` — it pads every small image to
1024, so keep it off for pure whole-page audits. `IMAGE_MAX_TOKENS=4096` is the
per-image cap. Note `--no-reasoning-preserve` trims hidden reasoning tokens from
answers (slower CPU decode otherwise); vision encoder is CUDA, LLM is CPU.

## 🔐 Login checks — the redirect gotcha

The warden login **works**; on success it returns a **302 + `Set-Cookie: warden_auth=true`**
and redirects to `/warden/streamers` (`src/routes/warden.routes.ts`). There is **no
code path that renders `warden-gate` for a POST** — the login page is only ever a GET.

⚠️ If you verify the login with a plain HTTP client (fetch/curl) that **follows
redirects without a cookie jar**, you will see this: the POST *succeeds* (302 + cookie),
gets followed to `/warden/streamers`, the follow carries **no `warden_auth` cookie**,
`requireAuth` bounces it to `/warden-gate`, and the final response is **200 + the
login page**. That looks like "login failed" but is actually **success followed
without cookies**. Do not debug the app from that — check:

- `response.redirected === true` and the final URL ends in `/warden-gate` → success (no cookie jar).
- Or inspect the **raw 302** (don't follow): it carries `Location` + `Set-Cookie: warden_auth`.
- The reliable end-to-end check is the real browser (Playwright context keeps its cookie
  jar): `verify-connection.js --login` asserts the app *lands on* `/warden/...` after login.

Also: a fresh dev process can *look* half-stale because `express.static` reads assets
(public/, views/) from disk per request while route code loads once at boot — if you
see current CSS but old route behavior, the process is old; restart it (`npm run dev`).


## Env (root `.env`)

- `APP_URL` — target base URL (default: deployed staging).
- `BROWSERLESS_URL` — `http://192.168.1.166:3500`.
- `BROWSERLESS_TOKEN`, `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `TEST_USERNAME`.

## ⚠️ ngrok usage policy (read before using the tunnel)

ngrok is a shared, metered resource (bandwidth + connection caps on free plans).
Treat tunnel traffic as precious:

1. **Prefer non-tunnel paths.** Browserless→app **over the LAN** (or the public
   staging URL) is free of ngrok entirely. Only route through ngrok when the
   target is a local-only instance that browserless can't reach otherwise.
2. **One tunnel, reused.** Keep a single long-lived tunnel (preferably with a
   stable reserved domain) instead of spinning one up per run.
3. **Batch, don't poll.** Run the audit in one pass; never loop/screenshot in a
   tight loop. The visual-loop's retry logic caps retries; don't raise them.
4. **Skip the interstitial.** Always send `ngrok-skip-browser-warning: true`
   (the scripts already do) so sessions don't load ngrok's interstitial assets.
5. **Tear down when done.** Stop the tunnel when you're finished auditing; an
   idle tunnel still consumes session/connection quota.
6. **Cache aggressively.** `Cache-Control: no-cache` is set so pages revalidate,
   but rely on the server's ETags — don't force repeated full downloads.

## 🧪 Reference screenshots (`visual-loop/reference/`)

Fixed reference captures used for **comparison** checks during audits — the
vision subagent (or a future gate-detector) can compare a live capture against
these to confirm what a page *is* rather than guessing from its layout alone.

| File | What it is | Used for |
| --- | --- | --- |
| `start-watching-gate.png` (694×390) | Twitch **mature-content interstitial** — "Just one second… / This content may not be appropriate for you to watch." with purple **Start watching** + gray **Go Home** buttons, solid white bg, no player/video | Clip frame-grab QA: when a captured clip frame looks like this, the grab hit the content gate instead of video — the pipeline must click **Start watching** (tick any "I'm 18+" box first) and re-poll for a playable `video`; if the gate won't dismiss, the grab should fail with a distinct `gated: mature-content warning could not be dismissed` note (never the generic "video never became ready"). |

Origin: captured from channel `vimvsnano` (clip flagged "Mature-rated game,
Sexual Themes") while proving the frame-grab behaved this way. Keep it as a
fixture so future captures can be verified against it with the vision pass.

## Out of date (archived by history)

The older docs (`OPERATIONS.md`, `CONNECTIVITY.md`, `EVOLUTION.md`, `PLAN.md`,
`the tunnel.js`/`run-audit.js`/`audit-pages.js` scripts) describe the older
localtunnel/cloudflared/SPA-era flows and are kept only for reference.
