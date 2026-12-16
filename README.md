# Washodo Ward

Washodo Ward is a Node.js/TypeScript service that powers the Washodo Friends community site **and** the stream-notification bot behind it. It monitors Twitch streamers (live / 24-7 / collab batches) and YouTube channels, pushes notifications out to Discord, Mattermost, webhooks, email and browser push, and serves the public site — live status page, streamer pages, activity feed, friend chat, and user accounts with email + OAuth sign-in.

**All dynamic configuration lives in the SQLite database**, managed from the Warden admin panel (`/warden`): tracked streamers, Discord guilds, Mattermost targets, webhooks, broadcasts, bot chat settings, email settings and Umami analytics. `.env` only holds credentials and secrets.

---

## 🏗 Architecture snapshot

| Process | Entrypoint | Port | Role |
| --- | --- | --- | --- |
| Web app | `src/index.ts` | `3000` (`PORT`) | Express server: public site, account/OAuth flows, cron scheduler, Warden panel |
| Discord bot runner | `src/services/discord/bot-runner.ts` | `3001` (`DISCORD_BOT_PORT`) | Owns the single `discord.js` gateway connection; the app talks to it over the internal API |
| Twitch chat runner | `src/services/twitch/chat-runner.ts` | `3002` (`TWITCH_CHAT_RUNNER_PORT`) | Owns the single `tmi.js` connection (chat capture + chatbot) |

State lives in **SQLite** at `DATABASE_PATH` (default `./data/streamers.db`), created and migrated automatically on first boot.

---

## 🚀 Get everything running

### 1. Prerequisites

- **Node.js 20+** (the Docker image builds on `node:22-alpine`), npm.
- *Optional:* Docker + Compose (recommended for deployment).
- API keys for the services you want to enable (Twitch is the only one needed for core functionality — see step 3).

### 2. Install

```bash
git clone <repo-url> friends.washodo.tv
cd friends.washodo.tv
npm install
```

### 3. Configure the environment

Copy the template and fill it in:

```bash
cp .env.example .env
```

Then verify nothing required is missing:

```bash
npm run env:check        # prints only KEY NAMES, never values
```

`env:check` compares `.env` to `.env.example` and reports keys that are **missing**, **blank** or **still a placeholder** (`your_..._here`, `password`). It exits `1` when something isn't set.

#### Required (core)

| Variable | Why |
| --- | --- |
| `APP_ENV` | `development` \| `staging` \| `production`. Non-production environments prefix outgoing notifications with `[DEV]` / `[STAGING]`. |
| `BASE_URL` | The public URL of the app (e.g. `https://friends.washodo.tv`). Used in OAuth redirects, message links and webhook URLs — **must match the redirect URIs you register in the Twitch/Discord/Google consoles**. |
| `API_KEY` | Secret for the `X-API-KEY` header on admin/status APIs. |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | Login for the Warden admin panel. |
| `DATABASE_PATH` | SQLite path. **In Docker this must resolve inside the mounted volume** — use `./data/streamers.db` (a path like `/data/...` is not mounted and is wiped on every container recreate). |
| `TWITCH_CLIENT_ID` / `TWITCH_CLIENT_SECRET` | Twitch API + the "Continue with Twitch" sign-in button. |
| `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` | Discord OAuth ("connect a server" for the bot) and the sign-in fallback. |
| `UID` / `GID` / `APP_PORT` *(Docker only)* | Container user and the published host port (defaults `1000:1000` / `3000`). |

#### Optional (gated features — leave blank to disable)

| Variable | Enables |
| --- | --- |
| `DISCORD_BOT_TOKEN` | **Legacy bootstrap fallback only.** Per-guild bot tokens are saved to the DB from Warden → Discord; this env value is used when a guild has no saved token. |
| `DISCORD_LOGIN_CLIENT_ID` / `DISCORD_LOGIN_CLIENT_SECRET` | Dedicated Discord sign-in app (falls back to `DISCORD_CLIENT_*` when empty). |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | "Continue with Google" sign-in. |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` | Transactional email (verification, password reset, digests). Host/port/user/from/cap are managed in the DB on Warden → System; **`SMTP_PASS` stays a `.env` secret**. Empty host = dev transport (emails are logged instead of sent). See `docs/resend-setup.md`. |
| `EMAIL_FROM` / `EMAIL_DAILY_CAP` | Legacy fallbacks — the DB values on Warden → System win. |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | Browser push notifications. Generate with `npx web-push generate-vapid-keys`. |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` / `STRIPE_PRICE_SUPPORTER` / `STRIPE_PRICE_VIP` | Paid tiers (supporter / VIP) via Stripe checkout. Without them upgrade buttons link to Ko-fi. |
| `KO_FI_WEBHOOK_TOKEN` | Ko-fi payment-webhook verification. |
| `YOUTUBE_API_KEY` | YouTube upload/live scanning + the YouTube digest. |
| `UMAMI_API_KEY` | Server-side Umami management (Warden → Umami). The site's tracker URL / website ID are DB-managed. |
| `CHECK_INTERVAL` / `METRICS_COLLECT_INTERVAL` / `YOUTUBE_CHECK_INTERVAL` | Cron schedules (defaults: 5 min / hourly / 30 min). |
| `SESSION_TTL_DAYS`, `LOG_LEVEL`, `LOG_DIR` | Session length, pino verbosity, log file directory. |
| `DISCORD_BOT_PORT` / `DISCORD_BOT_RUNNER_URL`, `TWITCH_CHAT_RUNNER_PORT` / `TWITCH_CHAT_RUNNER_URL` | Internal wiring between the app and the two runners. Docker Compose overrides the URLs with service names — leave the defaults for local runs. |

> **OAuth sign-in buttons** ("Continue with Twitch/Discord/Google") only appear on `/login` and `/signup` once that provider's client id **and** secret are set. Check the live status per provider (and run a real connectivity test) on **Warden → System → Account sign-in (OAuth)**.

### 4. Run

#### Option A: Local development

`npm run dev` starts all **three** processes (app + Discord runner + Twitch chat runner) with auto-reload:

```bash
npm run dev
```

Prefer process-managed runs (survive terminal close, restart on crash):

```bash
npm run dev:pm2          # start (pm2, auto-reloads on src/ changes)
npm run dev:pm2:logs     # follow logs
npm run dev:pm2:stop     # stop
```

For a compiled production run without Docker: `npm run build && npm run start:all`.

#### Option B: Docker Compose (recommended for deployment)

```bash
# 1. Create the bind-mount directories
mkdir -p data logs

# 2. Own them to match UID/GID in .env (default 1000:1000 — change if yours differ)
sudo chown -R 1000:1000 data logs
#    …or use your current user's ids:  sudo chown -R "$(id -u):$(id -g)" data logs

# 3. Build & start all three services
docker compose up -d --build
```

> [!TIP]
> Get the ownership right before the first `docker compose up`. Wrong ownership on `data/` breaks database writes; wrong ownership on `logs/` just disables file logging (the app still logs to stdout and the in-memory ring that powers the Warden "Logs" tab).

Compose runs three containers (`twitch-notifier`, `discord-bot`, `twitch-chat`) with healthchecks on the runner `/status` endpoints — the app waits for both runners to be healthy before starting.

### 5. First login: the Warden panel

1. Open `http://localhost:3000/warden-gate` (or your deployed URL).
2. Sign in with the `ADMIN_USERNAME` / `ADMIN_PASSWORD` from `.env`.

### 6. Configure via the panel

All of this is stored in the database — no env vars, no restarts:

| Task | Where |
| --- | --- |
| Track streamers (member / friend / 24-7) | Warden → Manage Streamers |
| Connect a Discord server (invites the bot, saves the per-guild channel + token) | Warden → Discord — see `docs/discord-setup.md` |
| Add Mattermost targets (bot accounts) | Warden → Mattermost — see `docs/mattermost-setup.md` |
| Add webhook targets (Discord webhooks, etc.) | Warden → Webhooks |
| Broadcasts / announcements + go-live batching / friends-digest cadence | Warden → Broadcasts, Warden → Bot → Live alert volume + 📡 Recap status |
| Chatbot greetings / chat-back rules (Twitch chat) | Warden → Bot |
| SMTP host/port/user/from + daily email cap | Warden → System → Email & billing (`SMTP_PASS` stays in `.env`) |
| OAuth sign-in status + per-provider testers | Warden → System → Account sign-in (OAuth) |
| YouTube channels + digest | Warden → YouTube |
| Umami analytics | Warden → Umami |
| User accounts / tiers | Warden → Users |

### 7. Verify it works

```bash
npm test            # test suite
npm run lint        # JS/CSS/HTML/TS lint
npm run build       # TypeScript compile
npm run verify      # deployment probe (VERIFY_API_URL / VERIFY_API_KEY, defaults localhost:3000 + API_KEY)
```

Check the status API (public, powers the status page):

```bash
curl http://localhost:3000/api/status/:username
```

```json
{ "username": "ninja", "isLive": true, "lastLive": "2026-12-10T07:00:00.000Z" }
```

---

## 🔌 API & Status Page

The app serves the public site (`/` live status, `/streamer/:username`, `/feed` activity feed, `/chat` friend chats, `/pricing`, `/digest`) plus a small JSON API:

| Endpoint | Auth |
| --- | --- |
| `GET /api/status/:username` · `GET /api/status/all` | Public (`/api/status/` is on the public allow-list) |
| `GET /api/streamers` | Public |
| `GET /api/feed`, `GET /api/thumbnail/:username`, `GET /api/analytics/...` | Public |
| Everything else under `/api/*` (admin APIs, etc.) | Requires the `X-API-KEY` header |
| Anything under `/api/admin/*` | Requires the `warden_auth` cookie (Warden login) |

## 🗄 Database

Config lives in SQLite — there is nothing to migrate from `.env` anymore. The file is created and migrated automatically on first boot. To back up or move the database between environments, use **Warden → System → Export/Import** or `scripts/db-portable.ts`. Note that Umami settings and SMTP settings are DB rows too — exporting the DB carries them along.

## 🧪 Development

```bash
npm run dev          # app + both runners, auto-reload (see npm run dev:pm2 for a resilient variant)
npm test             # Jest suite
npm run lint         # ESLint + stylelint + htmlhint
npm run build        # tsc → dist/
npm run env:check    # compare .env against .env.example
npm run verify       # deployment verification probe
```

## ⚠️ Operational notes

> [!IMPORTANT]
> **Avoid double-messaging across environments.** If you run multiple environments (e.g. Staging and Production), **do not use the same Discord bot token for both** — Discord delivers events to all active connections, so the bot would respond twice to every command. Create a separate bot application per environment.

> [!IMPORTANT]
> **Docker + database path.** `DATABASE_PATH` must resolve inside the mounted volume (e.g. `./data/streamers.db`). A path like `/data/...` is not mounted; SQLite then writes to the ephemeral container layer, which is **wiped on every container recreate**. The Warden System card shows the resolved path — note that "writable" does not mean "persistent".

## 📚 Setup guides

- [Discord integration](docs/discord-setup.md) — developer portal app, bot token, intents, OAuth redirects
- [Mattermost bot setup](docs/mattermost-setup.md) — bot accounts + outgoing webhooks
- [Email (Resend SMTP)](docs/resend-setup.md) — domain verification, SPF/DKIM/DMARC, daily cap
- [YouTube integration](docs/youtube-integration-setup.md) — Google Cloud project + API key

## 🤖 GitHub CI

The repo includes a GitHub Actions workflow that runs the build, lint and tests automatically. Push to GitHub to enable CI.

## 📜 Credits

This project was created by [Somewatson](https://somewatson.com), a member of [Washodo.tv](https://www.washodo.tv), with the assistance of [opencode](https://opencode.ai), an AI software engineering agent.

## 📄 License

This project is licensed under the MIT License.
