# Agent Instructions: Washodo Ward

Compact guide for OpenCode agents to avoid common pitfalls and ramp up quickly in this repository.

## 🛠 Developer Commands
- **Dev Server**: `npm run dev` (uses `nodemon` on `src/index.ts`).
- **Dev Server (resilient)**: `npm run dev:pm2` — runs the app + Discord bot-runner under **pm2** (`ecosystem.config.cjs`): auto-reloads on `src/` changes, restarts on crash, survives terminal close. Plain `npm run dev` can leave an **orphaned `ts-node src/index.ts`** (bare ts-node does NOT auto-reload) if the `concurrently`/`nodemon` parents die — if the app ignores changes, check for that orphan (`ps \| grep ts-node`) and restart.
- **Build**: `npm run build` (compiles TS to `dist/`)
- **Start**: `npm start` (runs `node dist/index.js`)
- **Test**: `npm test` (runs `jest`)
- **Env check**: `npm run env:check` (`node scripts/check-env.js`) — compares `.env` to `.env.example` and reports MISSING / EMPTY / PLACEHOLDER / EXTRA keys (names only, never values); exits 1 if anything isn't set.
- **Deployment Verify**: `npm run verify` (runs `scripts/verify-deploy.ts`)
- **Lint Assets**: `npm run lint` (checks HTML, CSS, JS, and TS in `public/` and `src/`)
- **Build & Verify**: Always run `npm run lint` followed by `npm run build` before committing.

## 🖥 Shell & Permissions (OpenCode)
The Shell tool enforces an allow-list (see `/config/.config/opencode/opencode.json`). **Any command outside that allow-list triggers a permission prompt** — the user has to approve it every time, which slows the loop down. Follow these rules:

- **Run one command per Shell call.** Compound commands (`cmd1 && cmd2`, `cmd1 | cmd2`, `;` chains) are checked **piece by piece**, and if *any* piece is not allow-listed the whole command prompts. Avoid chaining in the first place; grab output with a single allow-listed filter (`grep *`, `head *`, `tail *`) attached to an allowed command only.
- **Allowed without prompting**: `git status/diff/log/branch/show/rev-parse/remote/ls-files`, `npm run build`, `npm run lint*`, `npm test`, `npx stylelint *`, `npx eslint *`, `npx htmlhint *`, and read-only inspection: `ls`, `cat`, `head`, `tail`, `wc`, `grep`, `rg`, `tree`, `which`, `du`, `df`, `pwd`, `sort`, `uniq`, `cut`, `tr`, `column`, `jq`, `stat`, `file`, `realpath`, `dirname`, `basename`, `sed -n`, `cd`.
- **Will prompt (avoid or expect confirmation)**: `node ...`, `npx jest ...`, `echo`, `rm`, `mkdir`, `touch`, `curl`/`wget`, `pkill`/`kill`/`sleep`, `npm run <anything else>`, and any `git push`/`sudo` (denied outright).
- **Testing**: use `npm test` for the whole suite (allowed). To diagnose a single suite, **read the test file and its target source** rather than running `npx jest <file>` (not allowed). The suite runs green — if a test *you* touched fails, it's yours; the known-green baseline is the last full `npm test` run.
- **Filesystem work** should go through the dedicated tools (`read`, `edit`, `write`, `glob`, `grep`) instead of shell `cat`/`sed`/`rm`.
- Do **not** try to loosen permissions by editing `opencode.json` or `.env` files — the config prompts on those paths by design. If a specific command is needed routinely, ask the user to add it to the allow-list.

## 🏗 Architecture & Flow
- **Hybrid Nature**: Node.js/TypeScript. Source in `src/`, builds to `dist/`.
- **Main Loop**: `src/index.ts` bootstraps the app and schedules a `node-cron` job based on `CHECK_INTERVAL`.
- **Persistence**: 
  - **CRITICAL**: Use SQLite (`data/streamers.db`) for all persistent state.
  - **Forbidden**: Do not use `state.json` or other loose JSON files for application state.
  - **Boolean Handling**: SQLite does not have a native Boolean type. When updating boolean flags (e.g., `is_active`, `discord_enabled`) via API, ensure the frontend sends `1` or `0` instead of `true`/`false` to avoid persistence issues.
  - **Entity Handling**: When retrieving lists of streamers/entities from the repository, always ensure they are sanitized into strings (checking for `.username` properties) before passing them to external APIs or string methods (like `.toLowerCase()`) to avoid `TypeError` crashes.
  - **Portability**: Use `scripts/db-portable.ts` for importing/exporting the database. All dynamic configuration (Mattermost targets, Discord guilds, tracked streamers) must reside in the database, not in `.env`.
  - **Docker**: `DATABASE_PATH` must resolve **inside the mounted volume** (`/app/data`) — e.g. `./data/streamers.db` or `/app/data/streamers.db`. A path like `/data/...` is *not* mounted; SQLite writes to the ephemeral container layer, which is **wiped on every container recreate** (`docker compose up` after a change). The Warden System DB card shows the resolved path — note that "writable" does **not** mean "persistent".
  - **Migrations (SQLite)**: In `init()`, ALTER new columns BEFORE creating indexes that reference them — an index on a not-yet-existing column fails before the ALTER can run and crash-loops services against older DBs (prod crash-loop: `idx_internal_clips_public`).
- **Async API Handlers**: Many service methods (especially in `DiscordNotifier` and `StateRepository`) are `async`. When calling these inside Express route handlers in `src/server.ts`, **always** `await` the result before passing it to `res.json()`. Failure to do so will send a serialized Promise (empty object `{}`) to the frontend, leading to incorrect UI states (e.g., "Disconnected" status).
- **Visual Automation (Ready Signal & Handshake)**: To prevent blank screenshots or incorrect route captures in the visual loop, the Admin Panel uses a `data-loaded="true"` attribute on the `<body>` tag to indicate the page is ready, and a `data-route` attribute to identify the specific route rendered. Automation tools (Playwright) should wait for `body[data-loaded="true"]` and verify that `body[data-route]` matches the expected route before taking screenshots.
- **Viewport emulation (browserless gotcha)**: On the CDP-connected browser, a viewport takes **two** settings — `page.setViewportSize()` (sizes Playwright's screenshots) **plus** `Emulation.setDeviceMetricsOverride({ mobile, width, height })` (actually narrows the CSS layout viewport so the `≤768px`/`≤640px` media queries apply; a `device-width` meta does not do it on a non-mobile context). With `setViewportSize` alone the page keeps laying out at the window width (~800) and "mobile" captures render the **desktop** layout squeezed into 375px (see `applyViewport` in `visual-loop/local-capture.js` / `layout-audit.js`).
- **Discord Integration**: 
- **Single Source of Truth**: All Discord bot operations are handled by a decoupled **Bot Runner** process and managed via `DiscordNotifier` in `src/services/discord.notifier.ts`.
  - **Decoupled Architecture**: To prevent frequent re-logins and rate limits during development (especially during visual loop iterations), Discord clients run in a separate process. The main application communicates with this runner via an internal API.
  - **Bot Runner**: The dedicated process in `src/services/discord/bot-runner.ts` handles all Gateway connections and `discord.js` client lifecycles. It stays alive even when the main application restarts.
  - **Twitch Chat Runner**: A parallel decoupled process in `src/services/twitch/chat-runner.ts` owns the single `tmi.js` connection (identity = the Twitch chatbot from the `twitch_chatbot` row, else anonymous). It captures chat into `chat_messages` (30-day retention, shared-chat dedupe via `msg_id`) and chats ONLY where the bot is modded (`tracked_entities.chat_bot` + `mod_status`) — no in-chat "ask to mod". Internal API on port 3002 (`TWITCH_CHAT_RUNNER_PORT`/`URL`): `/send`, `/broadcast`, `/reload`, `/mod-check`, `/status`. `TwitchChatClient` is a thin proxy (like `DiscordNotifier`).
  - **Twitch mod status authority (do not regress)**: the in-memory `modStates` map gates every outbound Twitch chat path via `canChatIn()` (`src/services/twitch/chat-runner.ts`). It is re-derived **only from the Helix API** (`/helix/moderation/channels`, the bot's own user token) inside `refreshModState()` — at boot, after every reconnect (incl. token refreshes), every **10 minutes**, and on demand via the `/warden/bot` "Re-check mod status" button. tmi USERSTATE `mod` tags are only received on JOIN / in response to the bot's own PRIVMSG and are **not trustworthy for downgrades**: `applyUserStateMod()` (`src/utils/twitchChat.ts`) lets a truthy reading upgrade a room to modded, but a falsy/missing reading can never flip a modded room to silent — it used to permanently mute the bot (the silence suppressed the correcting USERSTATE until a manual re-check). Never "fix" this by trusting USERSTATE to downgrade. State flips are logged as `Mod refresh changed:` (INFO) / `USERSTATE reported NOT-mod … ignored` (DEBUG) lines — a quiet bot with no such lines means something else (identity, connection), not a dodgy mod read.
  - **Community Chat + Chatbot UI**: `/chat` (top nav) shows a combined grid of up to 12 friend chats, shareable via `?channels=` and persisted in the `wardo_chat` cookie; co-streamers in the same Twitch Shared Chat merge into one panel (`/helix/shared_chat/session`, app token, batched + 60s cache). The chatbot is connected via OAuth on `/warden/bot` (`chat:read chat:edit`; callback `/api/twitch/callback`); "/warden/streamers" has the per-streamer "Bot chats here" toggle + mod pill; broadcasts default Twitch-only (hourly seed) and the runner only delivers to modded chats.
  - **DiscordNotifier Proxy**: The `DiscordNotifier` class acts as a proxy, sending requests to the Bot Runner rather than interacting with the Discord API directly.
  - **Rate Limit Compliance**: Login attempts are governed by a cooldown period (`COOLDOWN_PERIOD`) after repeated failures.
  - **Chat behaviour**: The bot only responds to messages that address it (a `!` command, or a mention of the bot by its user ID) plus short greetings. Greeting/chat-back rules (enabled, where to chat, pleasantries, cooldown) are editable on `/warden/bot` and persisted in the `bot_settings` table. Shared rules live in `src/utils/smalltalk.ts`, used by both the Discord command handler and the Mattermost interactive receiver. General conversation and `@everyone`/`@here` are ignored and never logged.
  - All Discord interactions are handled via the `discord.js` library to ensure proper rate limiting and type safety.
- **Scribe (clip/VOD cutter + whisper worker, on the LAN arm server)**: the app **never runs ffmpeg/yt-dlp** — Scribe downloads/cuts VOD sections and pushes the finished files straight to Copyparty. Config: `SCRIBE_URL` / `SCRIBE_API_KEY` / `SCRIBE_WEBHOOK_SECRET` (`/hooks/scribe`) / `SCRIBE_UPLOAD_PREFIX` (Copyparty folder prefix, e.g. `Dev`). Jobs are polled via `/api/admin/vod-clips/jobs/:id`; webhooks are only a hint. Cuts default to transcribe-on; transcripts are copied into the DB (Scribe's DELETE removes its own files — read before delete). Recap/clip speech is bounded (≤10 min of audio per hour).

## 🧠 Chat Intelligence & Moderation
- The chat-intelligence job (main app cron `CHAT_ANALYSIS_INTERVAL`, default every 30 min) recaps each tracked channel and raises moderation flags from a **clean window**: already-deleted messages, mod/staff messages (`exempt_mods`), and known moderator bots (`exempt_bot_usernames`) are excluded up front; "never-flag" categories (`non_flag_categories`, default `question_to_streamer`) are enforced in code.
- Spam categories (`flag_batch_categories`, default `spam_or_scam`) batch into **one** "Spam batch — #channel" card (flush after `flag_batch_minutes` or at `flag_batch_max`); all other categories post an instant card.
- **Raid hype ≠ spam**: the chat-runner records every raid notice (tmi `raided` = `USERNOTICE msg-id=raid`) into `chat_raid_events` (48h prune); spam-category flags whose message lands within `raid_hype_window_minutes` (default 5, 0–60) after a raid are **dropped** with a logged reason. A raid grants no immunity for non-spam offenses, and real pre-raid spam still flags.
- Every dropped flag is logged at DEBUG and counted in the run's `droppedFlags` — no silent skips. Full behavior contract: `docs/chat-moderation.md`. Tune on `/warden/llm` (incl. the 🤖 Recent raids readout); review on `/warden/moderation` (`!safe` / `!dismiss` / `!review` in threads).


- **Network Resilience**: 
  - All HTTP calls **must** have explicit timeouts (default 10s).
  - Use exponential backoff for retries to avoid hammering unreachable servers.
  - Avoid unbounded `Promise.all()` on network requests; use batching or sequential processing.
  - **Isolation**: Ensure failures in one external service (e.g., Mattermost) do not block or cancel requests to others (e.g., Discord).
  - **Analytics Isolation**: Analytics tracking (e.g., Umami) must be treated as a non-critical side effect. Never `await` analytics calls inside critical paths (especially inside retry loops), as analytics downtime should not trigger retries of primary actions or delay the main execution flow. Use the "fire-and-forget" pattern with a `.catch()` block to handle potential failures silently.
  - **Proactive Rate Limiting**: Before making requests to external APIs (especially Discord), check for known rate-limit state in the database. If a rate limit is active, skip the request and return a fallback/cached value instead of triggering further API errors.
- **Observability & I/O**:
  - **Avoid log storms**: Do not log every single failure in tight loops. Implement throttled, deduplicated, or summarized logging to prevent disk I/O spikes that can trigger filesystem read-only locks.
  - **Anti-Silent-Failure**: Every `if` condition that results in a `return` or `continue` (especially in the notification pipeline) must be logged at the `DEBUG` or `INFO` level. This ensures that "skipped" actions are traceable.
  - **Log Formatting**: Use structured prefixes: `[COMPONENT] Message | Context: { key: value }`. Example: `[DiscordNotifier] Skipping inactive config for channel 12345`.
- **Notifications**: 
  - **Environment Tagging**: All outgoing notifications (Discord, Mattermost, etc.) **must** be prefixed with the current environment if it is not `production` (e.g., `[STAGING]`, `[DEV]`). This prevents confusion between test and live notifications.
  - **Broadcasts vs Live Alerts**: "Broadcast messages" (scheduled global announcements) are a distinct concept from "Live Streamer announcements" (triggered by Twitch status). The broadcast preview should only display global broadcast messages.
  - **Go-live / still-live invariants (2026-12)**: go-lives batch per platform; the open batch is persisted (`live_batch_state`) and restored at boot, a LONE streamer flushes after the solo grace (`live_batch_solo_grace_min`, default 3m), a 2+ batch holds the full window. The friends digest is **change-driven** (`recap_state.last_snapshot`): it only sends when the live set changed (new go-live or title/game change) after the per-target floor (`friends_digest_minutes`, default 60) and at least once per heartbeat (`friends_digest_heartbeat_minutes`, default 1440) — **never** fixed-timer identical repeats; a streamer whose go-live a target just announced skips the "NOW LIVE" section for the quiet window (`go_live_pings`, `friends_digest_quiet_minutes`). Offline transitions wait for the blip-debounce window (continuous offline observations). First pings are **per-target** (`getAnnouncedTargets` + notifier target filter), so a server/channel added mid-stream still gets "now LIVE!". Troubleshoot via the 📡 Recap status card on `/warden/bot` (`getRecapOverview`), not logs.
- **Entrypoints**:
  - `src/index.ts`: Application bootstrap and cron scheduler.
  - `src/server.ts`: API server for external status checks and admin interface.
  - `src/clients/twitch.client.ts`: Wrapper for Twitch API interactions.

- **Route Authentication & Browser Access**:
  - **API Routes**: Most `/api/*` routes require the `X-API-KEY` header for authentication.
  - **Browser Routes**: Routes intended to be accessed directly via a browser (e.g., `/`, `/warden-gate`, `/warden/*`, `/discord-setup`) must be added to the bypass list in the API Key Middleware in `src/server.ts`. To maintain readability and avoid errors, use the "Allow-List" pattern: define separate arrays for exact matches (`PUBLIC_ROUTES`) and prefix matches (`PUBLIC_PREFIXES`) rather than a single long boolean expression. Otherwise, the server will return a `401 Unauthorized` error because browsers do not send the required `X-API-KEY` header.
  - **Warden Auth**: The `/warden/*` panel uses a separate cookie-based authentication flow (`warden_auth`) which is checked *after* the API Key bypass.
  - **Catch-all Routes (Express 5)**: Due to breaking changes in `path-to-regexp` v8 (used by Express 5), unnamed wildcards like `*` or `(.*)` in route strings cause `PathError`. For catch-all routes (e.g., the Warden SPA), use a native JavaScript Regular Expression object directly in the route definition: `app.get(/^\/warden\/.*/, ...)` instead of a string.

## ⚙️ Configuration & Env
- **Env Template**: `.env.example`
- **Key Variables**:
  - `TWITCH_CLIENT_ID` / `TWITCH_CLIENT_SECRET`: Required for Twitch API.
  - `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET`: Required for Discord OAuth2 flow.
  - `DISCORD_BOT_TOKEN`: Primary token for bot operations (creating channels, etc.).
  - `APP_ENV`: The current environment (`production`, `staging`, `development`). Used to prefix notifications in non-prod.
  - `API_KEY`: Used for `X-API-KEY` header authentication on admin and status endpoints.
  - `BASE_URL`: The public URL of the bot (required for OAuth2 callbacks). Must match the Redirect URIs configured in the Discord Developer Portal.
  - `ADMIN_USERNAME`: Username for the Warden admin panel.
  - `ADMIN_PASSWORD`: Password for the Warden admin panel.
  - `SCRIBE_URL` / `SCRIBE_API_KEY` / `SCRIBE_WEBHOOK_SECRET` / `SCRIBE_UPLOAD_PREFIX`: the Scribe worker (clip/VOD cutter + whisper). `SCRIBE_UPLOAD_PREFIX` is the Copyparty folder prefix the app sends per job (`Dev` → `…/Washodobot/Dev/…`).
  - *Note: Tracked streamers and notification targets have been migrated to the SQLite database.*

## 🧪 Testing Quirks
- **Framework**: `jest` with `ts-jest`.
- **Location**: Tests are in `tests/`.
- **Verification**: Use `npm run verify` to check deployment status via the helper script.
- **Suite is currently green**: `npm test` (full suite, ~600+ tests, ~12s) passes — keep it that way; the last full green run is the baseline to compare against. Console ERROR/stack lines during the run are *expected* — several tests deliberately trigger error paths (unauthorized webhooks, rate limits, failed YouTube fetches) to assert handling. If a test fails, read the test + its target source to diagnose; don't run `npx jest <file>` (not allow-listed in the permission config).
- **Mocking note**: `TwitchClient.request()` calls axios **functionally** (`axios({ url, ... })`), not `axios.get()`/`axios.post()` — mock the callable `mockedAxios.mockResolvedValueOnce(...)` for endpoint responses and `mockedAxios.post` only for the OAuth token call. Also remember `getLiveStreamers()` issues *two* requests: `/helix/streams` then `/helix/users`.

## 🌐 Visual Loop — Browserless & ngrok (best practices)
- **Browserless** = `http://192.168.1.166:3500` (Docker on the LAN server, token in `.env`). Reach it **directly over the LAN — never through ngrok**.
- **ngrok is metered** (bandwidth + connection caps on free plans). Treat tunnel traffic as precious:
  - Prefer non-tunnel targets: deployed staging (`https://washodofriends.somewatson.com`) or browserless→app over the LAN. Only use the ngrok tunnel when the target is a local-only instance unreachable any other way.
  - Batch audits into a single run; **never poll or loop** screenshots/requests. Keep the visual-loop's retry caps low.
  - Reuse **one long-lived tunnel** (ideally a stable reserved domain) instead of spinning one up per run; tear it down when done.
  - Always send `ngrok-skip-browser-warning: true` so captures hit the app, not ngrok's interstitial (also avoids loading its assets).
- **Audits**: `node visual-loop/verify-connection.js [--login]` to probe the chain; `node visual-loop/local-capture.js [route]` for captures (route discovery via `/api/visual-loop/routes`). Full details + current env keys in `visual-loop/README.md`.
- **Login gotcha (don't re-debug a working login)**: `POST /api/admin/login` succeeds with a 302 + `warden_auth` cookie. A plain HTTP probe that follows redirects without a cookie jar lands back on `/warden-gate` (200) — that looks like failure but is success. Verify with `_redirected`/raw 302 headers, or the real browser scripts. No code path renders `warden-gate` for a POST. See `visual-loop/README.md`.
- **Vision reviews**: the vision subagent reads images as tokens (~`(w/28)×(h/28)` per image for Qwen-VL); the llama.cpp vision server caps this with `IMAGE_MAX_TOKENS=4096`. For visual checks pass the **`*-viewport.png`** captures (one screen, small). For **full-page** checks, do **not** pass the archive PNG — pass the auto-generated **`*-1024.png`** variant: `local-capture.js` writes it next to any full-page shot wider than 1024px (downscaled by `visual-loop/resize-png.js`, a dependency-free zlib-based resampler). The original full-page PNG stays archive/human-review only. To compress any existing screenshot on demand: `node visual-loop/resize-png.js <src> <out> [maxWidth]`.
- **No private info in the repo**: secrets (tokens, credentials) only ever live in the gitignored `.env`. Docs may reference **RFC 1918 LAN IPs** (e.g. `192.168.1.166` — private, fine) and the team's own public domain, but **never public IPs, live/ephemeral tunnel URLs, or captured pages**. If a doc needs a tunnel URL, use a placeholder like `<your-tunnel>.ngrok-free.dev`.

## 🎨 Style & Conventions
- **Environment Variables**: Do not inject environment variables directly into shell commands (e.g., `VAR=value node script.js`). This is an anti-pattern. Rely on `.env` files or system-level environment configuration.
- **UI Controls — toggles are the default**: Toggle switches are the default interface for **every boolean setting** across the Admin Panel and the public site — never raw checkboxes for on/off state. Checkboxes are reserved for genuine multi-select pickers (e.g. "choose which of these N items apply"). Use the existing styled components: `.switch` + `.slider` (`public/admin.css` — the Warden surface) and `.toggle` + `.toggle-slider` (the public stylesheet). These are styled in the same stylesheet the page loads — a Warden page only loads `admin.css`, so `.toggle`-classed controls there render as plain checkboxes (this exact bug hit `/warden/llm`); when adding the public stylesheet's component to a Warden page, use `.switch`/`.slider` instead.
- **Multi-select pickers — whole-item cards, never visible checkboxes**: When a control means "pick N of these items" (not a single boolean), render each item as a **whole clickable card** that toggles on click — never a row of raw checkboxes. **Canonical implementation: `views/admin/clips-caption-missing.ejs`** (the `.cm-card` / `.cm-selected` / `.cm-ring` styles plus the `toggleCard()` handler) — copy that structure for any new picker. The standard rules:
  1. **Click anywhere on the item toggles it** (thumbnail, title, meta — the whole card is the hit target). No per-item click targets.
  2. **State is always visible**: selected = accent border (Washodo Purple `#a970ff`) + a soft tint/glow + the corner badge fills with a **✓**; unselected = the same badge shows a **hollow dot**, so every card reads "on" or "off" at a glance without interaction.
  3. **Keep the semantics**: a real `<input type="checkbox">` stays in the card (visually hidden with `opacity:0; width:0; height:0; pointer-events:none;`), the toggle surface gets `role="checkbox"` + live `aria-checked`, and `tabindex="0"` so Tab → Enter/Space toggles it too (keyboard + screen-reader friendly).
  4. **Inner links keep their own behaviour**: links/actions inside the card (e.g. "▶ Twitch") must open their target and never trigger the toggle.
  5. **Batch affordances**: "Select all / none" shortcuts and a live "N of M selected" counter (rows/cards re-render with the selection applied).
- **Discord Messaging**: For multi-line messages in `discord.js`, prefer using template literals (backticks) with actual line breaks in the source code rather than `\n` characters. This improves readability and prevents accidental double-escaping (`\\n`).
- **Chat messaging (Discord embeddings / Mattermost attachments)**: Send alerts as **embeds (Discord)** / **attachments (Mattermost)** — a short plain-text envelope (env prefix) + a title, one summary line, labelled `fields`, and the semantic color (red=live/error · amber=still-live/warning · green=ok · blue=digest/info · purple=community/brand · teal=diagnostics). Use the shared builders (`mmAttachments`/`mmColor`/`mmField` in `src/utils/mattermostAttachments.ts`; the bot-runner’s single `embed` choke point for Discord). Length limits + worked examples + the review checklist live in `docs/discord-mattermost-messaging.md` — follow it for any new outgoing message. **Twitch chat stays plain text** (no embeds).
- **File Edits**: Always read the file in its entirety (or the relevant section) immediately before performing any edit to ensure context is current and minimize errors.
- **Forbidden**: Do not "monkey-patch" existing methods, classes, or prototype objects. If a change is needed in a service or library, modify the source code directly or use proper inheritance/composition.
- **File Size Limit**: Cap source code files at 1,000 lines. When a file exceeds this limit, reorganize and break it into smaller files based on responsibility (e.g., extract logic into services, move types to a dedicated file, or use feature-based folder structures).
- **UI/UX**: Follow `washodo_style_guide.md` for the status page (Dark Mode, Washodo Purple `#a970ff`, Sky Blue `#38bdf8`).
- **Documentation in UX**: Avoid using tooltips, hover-states, or "subtle" hints for critical system explanations. Instead, provide explicit, plain-text documentation directly in the UI (e.g., using informative status boxes, comparison lists, or dedicated info sections) so that the state and its meaning are immediately obvious to the user without interaction.
- **Admin UI**: Maintain consistent table layouts. Use `.col-toggle` and `.text-center` for toggle columns to prevent layout shifting. Ensure layouts are responsive and prevent horizontal scrolling, especially in the admin panel.
- **Destructive Actions**: All destructive actions (e.g., "Remove" or "Delete" buttons) must be preceded by a confirmation dialog to prevent accidental data loss.
- **Notifications**: Do not use browser `alert()` calls to notify users. Use in-page, stylized notification elements (toasts, banners, or status messages) to provide feedback.
- **Modals**: Avoid using modals for complex forms or previews. Prefer dedicated pages or in-page expandable sections to improve accessibility, readability, and maintainability. Modals should be dismissible by clicking on the backdrop.
- **Interactions**: Avoid browser `prompt()` and `alert()` dialogs. Use in-place editing (e.g., switching between text and input fields) for simple property updates to maintain a seamless UX.
- **Timezone Handling**:
  - **Source of Truth**: All schedules (cron) are processed and stored in UTC.
  - **Admin UI**: Always provide "Dual-Context Visibility". When displaying or configuring UTC times, explicitly show the equivalent local time for the user. Never force the user to perform mental timezone calculations.
  - **Formatting**: Use UTC strings for server-side anchors and provide clear local translations in the frontend.

## 🎥 Clips, Moments & Scribe guardrails

Hard rules from the clips/Moments/Scribe work — these regress silently if missed; see `docs/engineering-best-practices.md` for the rationale + checklist and read it before touching this area.

- **External worker artifacts (Scribe):**
  - **Read before delete.** Scribe's `DELETE /v1/jobs/{id}` removes the job's local files (transcript.json included) — always fetch/store what you need BEFORE deleting, and audit any delete path for a read-after-delete.
  - **Don't fetch what the API says doesn't exist.** `transcribe:false` jobs have no transcript; gate `fetchTranscript` on the job result advertising one (transcript file/kind) instead of 404-ing at reconcile.
  - **Bounded + visible.** Keep a health pill/canary for Scribe and never assume a failed cut without trying — sub-only/not-found/region are expected codes that hand off to Twitch's own clipping.
- **AI captions / speech:**
  - **Never feed the previous caption/note back into a re-run** — it anchors the output (re-captions copied the old hook). Re-capture fresh (`differentFrom` is for OTHER clips in the stream), and a fresh AI re-caption must **reset `hand_reviewed` to "AI"**.
  - **State what the model must NOT infer**: no gendered pronouns/names for the streamer; unknowns stay unknown.
  - **Ground with both lists + an explicit rule**: whisper transcribes chat the streamer reads aloud — when a transcript line matches a chat message (same wording), phrase it as *reading chat* and credit the user; with no matching chat, treat speech as **unattributed** (chat read aloud / Discord / game audio), never assign it to the streamer.
  - **Speak on budget**: recap/clip speech is capped (≤10 min of audio per hour); pad/moment configs are clamped in code.
- **Public UX parity (clips ↔ moments):**
  - Mirror the canonical sibling page (layout, comment/thread flow, hint reveal, edit-page flow) and **share one client JS** where possible (e.g. `clip-page.js` drives both pages via data-attributes).
  - **No interactive elements nested inside interactive elements** (a `<a>` inside a card `<a>` breaks navigation — put inner links outside the main anchor or use `div[role=button]`); templates must not call client-side helpers server-side.
  - Public artifacts get stable shareable URLs (`?t=`-style deep links, profile cross-links) and login CTAs preserve the return path (`/login?next=…`).
- **State truthfulness:** pills and empty states distinguish "no data available" from "broken" ("no captured chat" ≠ a bug), and flags reset when the truth changes. Investigate with data (DB counts, service `/status`) before declaring a feature broken.
