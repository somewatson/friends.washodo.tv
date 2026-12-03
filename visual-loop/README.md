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
| `local-capture.js` | Full audit: discover routes from `/api/visual-loop/routes`, log in once per viewport, capture every route × viewport into `screenshots/audit-<ts>/` (+ `latest/` mirror). `node local-capture.js <route>` for one route. |

## 👁 Vision reviews (image size)

For agent-side visual checks, send the **`*-viewport.png`** captures (one screen,
small). The vision subagent has an image token cap (~2048), so full-page PNGs
(hundreds/thousands of px tall) get truncated or rejected. Full-page files stay
in the archive and are meant for human review. `layout-audit.js` covers the
objective fallback (overflow, contrast, tap targets) when vision is unavailable.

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

## Out of date (archived by history)

The older docs (`OPERATIONS.md`, `CONNECTIVITY.md`, `EVOLUTION.md`, `PLAN.md`,
`the tunnel.js`/`run-audit.js`/`audit-pages.js` scripts) describe the older
localtunnel/cloudflared/SPA-era flows and are kept only for reference.
