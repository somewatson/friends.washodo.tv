# Washodo Ward

Washodo Ward is a lightweight Node.js/TypeScript hybrid service that monitors Twitch streamers, notifies multiple webhook endpoints or Mattermost Bot accounts when they go live, and provides a secure API for external websites (e.g., www.washodo.tv) to check streamer status and current uptime.

## 🚀 Quick Start Guide

To get Washodo Ward running, follow these simple steps:

### 1. Obtain Twitch API Keys
1. Go to the [Twitch Developer Console](https://dev.twitch.tv/console).
2. Register a new Application.
3. Set the OAuth Redirect URL to `http://localhost`.
4. Copy your **Client ID** and **Client Secret**.

### 2. Configure Notifications

#### Option A: Standard Webhooks
1. Open your webhook provider (e.g., Mattermost, Discord).
2. Go to **Main Menu** $\rightarrow$ **Integrations** $\rightarrow$ **Incoming Webhooks**.
3. Click **Add Incoming Webhook**, select the channel, and copy the **Webhook URL**.

#### Option B: Mattermost Bot Accounts (Advanced)
Bot accounts allow for more robust integration and multi-server support.
1. Go to **System Console** $\rightarrow$ **Integrations** $\rightarrow$ **Bot Accounts** and enable bot account creation.
2. Create a bot account, copy the **Access Token**, and invite the bot to your desired channels.
3. Note the **Channel ID** of the channel where the bot should post.

### 3. Configure Environment
Create a file named `.env` in the root directory (use `.env.example` as a template). After creating it, verify you've set everything:

```bash
npm run env:check        # or: node scripts/check-env.js
```

It compares `.env` to `.env.example` and reports any keys that are **missing**, **blank**, or **still a placeholder** (e.g. `your_..._here`, `password`), plus informational "extra" keys. It only prints **key names, never values**, and exits `1` if anything isn't set.

```env
# Twitch API Credentials
TWITCH_CLIENT_ID=your_client_id_here
TWITCH_CLIENT_SECRET=your_client_secret_here

# Database Path (for persistent state)
DATABASE_PATH=./data/streamers.db

# API Security
API_KEY=generate_a_long_random_string_here

# Bot Settings
CHECK_INTERVAL=*/5 * * * *

# API Server Port
PORT=3000
```

> **All dynamic configuration lives in the SQLite database**, managed from the Warden admin panel (`/warden`): tracked streamers, Mattermost targets, Discord guilds, and webhooks. The legacy `WEBHOOK_URLS` / `MATTERMOST_BOTS` / `DISCORD_BOTS` / `WASHODO_MEMBERS` / `WASHODO_FRIENDS` / `TRACKED_STREAMERS` env vars have been removed — see `.env.example` for the full, current list.

## 🛠 Installation & Running

### Docker Compose (Recommended)
Washodo Ward is optimized for ARM64 and x86. 
```bash
docker-compose up -d
```
*This will build the image, persist the streamer state in a local `./data` volume, and start the service.*

### Host directory permissions (important before first deploy)

The containers run as `user: "${UID}:${GID}"` from your `.env` (defaults `1000:1000`). The bind-mounted host directories — `./data` (SQLite database) and `./logs` (persisted log files) — must be **owned by that same UID:GID**, or the app cannot write to them (the logger will then fall back to stdout only).

```bash
# 1. Create the bind-mount directories
mkdir -p data logs

# 2. Set their owner to match UID/GID in .env (change 1000:1000 if yours differ)
sudo chown -R 1000:1000 data logs

# 3. Deploy
docker compose up -d --build
```

Alternatively, use your current user's ids (only if they match what's in `.env`):
```bash
sudo chown -R "$(id -u):$(id -g)" data logs
```

> [!TIP]
> Get this right before the first `docker compose up -d`. Wrong ownership on `data/` breaks database writes; wrong ownership on `logs/` just disables file logging (the app still logs to stdout and the in-memory ring that powers the Warden "Logs" tab).

> [!IMPORTANT]
> **Avoid Double-Messaging**: If you run multiple environments (e.g., Staging and Production), **do not use the same Discord Bot Token** for both. Discord will deliver events to all active connections, causing the bot to respond twice to every command. Create a separate Bot Application in the [Discord Developer Portal](https://discord.com/developers/applications) for each environment.

### Local Development
```bash
npm install
npm test          # Run the test suite
npm run build     # Compile TypeScript
npm start         # Start the service
```

### 🗄 Database Migration
Config now lives in the SQLite database — there is nothing to migrate from `.env` anymore. To back up or move the database between environments, use the Warden panel (System → Database, export/import) or `scripts/db-portable.ts`.

### 🗂 Streamer Categories

Tracked streamers are grouped by `category` (stored in `tracked_entities`):

| Category | Meaning |
| --- | --- |
| `member` | Washodo Members tier (public homepage) |
| `friend` | Washodo Friends tier (public homepage) |
| `247` | 24/7 / always-on streamer — own row on the public homepage |
| `streamer` | Other tracked streamer (not shown in a public row) |

**24/7 streamers** (`247`) are effectively always live, so their notifications are capped at **once per 24h** instead of the regular recurring interval. The cap applies to the first ping too — the 24/7 cap and the recurring "STILL LIVE" cadence are tunable per environment from **Warden → Bot → Live alert volume** (stored in the database). You can add/manage streamers from the Warden admin panel at **Warden → Manage Streamers** (category "24/7 Streamer").

## 🔌 API & Status Page

Washodo Ward provides a status page and a secure API to check if a user is live.

**Endpoint:** `GET /api/status/:username`
**Authentication:** Must include the `X-API-KEY` header.

The status page now includes **Real-time Uptime**, calculating exactly how long a streamer has been live based on Twitch's broadcast start time.

### Example Response:
```json
{
  "username": "ninja",
  "isLive": true,
  "uptime": "2h 15m"
}
```

## 🤖 GitHub CI Setup

This project includes a GitHub Actions workflow to automatically test and verify your code. Push to GitHub to enable CI.

## 📜 Credits

This project was created by [Somewatson](https://somewatson.com), a member of [Washodo.tv](https://www.washodo.tv), with the assistance of [opencode](https://opencode.ai), an AI software engineering agent.

## 📄 License

This project is licensed under the MIT License.
