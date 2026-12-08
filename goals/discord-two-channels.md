# Discord two-channel split — live alerts vs announcements/digest

Status: **Implemented** (committed with the two-channel split + `!setup`
reconciliation + allowlist). Design decisions locked 2026-12-08.
Owner allowlist default: `767984586826448906` (somewatson).

## Goal

Split each Discord server's notifications into **two channels**:

1. **`📯-ward-live`** — live alerts (Twitch go-live, YouTube live/upload) — this
   is a **rename of the current `📯-ward-bot` channel** (ID + history preserved).
2. **`📌-ward-digest`** — community broadcasts + the daily digest — a **new**
   channel created per server.

Three channels may make sense later (live / broadcast / digest); the routing table
below already anticipates it, but this milestone ships two.

## Current behavior (baseline)

- `discord_integrations` has ONE `channel_id` per guild + toggles
  (`notify_twitch`, `notify_youtube`, `notify_broadcasts`).
- Every message type (live embeds, broadcasts, digest) goes to that single
  channel; toggles only switch types on/off, never choose a channel.
- `!setup` (Discord command) **blindly creates** `📯-ward-bot` every run — no
  find-existing guard, no permission check, can duplicate channels and overwrite
  `channel_id`. (To be fixed here.)
- Bot invite uses `permissions=8` (**Administrator**) → full rename/create/delete
  rights already; the gate we add is purely "who may trigger".

## Schema

```sql
ALTER TABLE discord_integrations ADD COLUMN announcements_channel_id TEXT;
-- NULL ⇒ everything goes to channel_id (exact current behavior; split is opt-in)

-- Audit log for !setup / channel-setup runs (also feeds the "add last !setup user" button)
CREATE TABLE IF NOT EXISTS discord_setup_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    username TEXT,
    channel_id TEXT,
    action TEXT NOT NULL,          -- created | renamed | reused | denied
    passed_via TEXT,               -- allowlist | manage_channels
    created_at TEXT NOT NULL
);
```

## Routing (DiscordNotifier)

- Config gains `liveChannelId` (= existing `channel_id`) and
  `announcementsChannelId` (**fallback**: live channel when NULL).
- `notify()` (TWITCH_LIVE / YOUTUBE_VIDEO embeds) → `liveChannelId`.
- `broadcast()` + `sendYoutubeDigest()` → `announcementsChannelId`.
- Toggles unchanged (they gate whether a type is sent at all).

## Channel creation / reconciliation (the idempotent core)

Every entry point (`!setup`, Warden "Set up channels", OAuth setup) uses the
same convergent helpers. **Idempotency invariants:**

1. **At most one `📯-ward-live` and one `📌-ward-digest` per guild.** Every
   creation path first finds by name and **returns the existing id — never
   creates a duplicate** (the runner's `/create-channel` already does this;
   it gains a `name`/`topic` param instead of hard-coding `📯-ward-bot`).
2. **Channel creation type**: announcement channel (type 5) with fallback to
   text channel (type 0), preserved.
3. **Resolution order in `!setup`** — deterministic, never guesses:
   a. guild's stored `channel_id` (rename/use that one — rename by **ID**);
   b. else a channel literally named `📯-ward-bot` (rename it);
   c. else create `📯-ward-live`.
   Then: create `📌-ward-digest` (find-by-name first). Re-running converges to
   the same state — same IDs, no new channels, one `discord_integrations` row.
4. **One row per guild** via upsert (`saveDiscordIntegration` also upserts
   `announcements_channel_id`).
5. **Rename is a no-op** when the name already matches (skip the API call).
6. **Deletion is never part of setup.** A Warden escape hatch (owner-only,
   strong confirm) deletes surplus channels a human points at.

## `!setup` behavior (rewritten)

```
⚙️ Setting up…
→ qualify author: allowlist OR Manage Channels (owner allowlist bypasses)
→ resolve live channel (stored id → by-name → create), rename to 📯-ward-live
→ create 📌-ward-digest (find-by-name first)
→ save integration (live = resolved id, announcements = digest id)
→ log to discord_setup_log (guild, author, username, action, passed_via)
→ reply ✅ with <#live> + <#digest>
```

- Rename-by-ID-then-by-name keeps it safe for servers that re-pointed manually.
- Denial reply mentions why (allowlist / permissions) without leaking details.

## Owner allowlist (DB-driven, not env)

- **`bot_settings` key `discord_setup_owner_ids`** — comma-separated Discord
  user IDs. **Code default when unset: `767984586826448906`** (works out of the
  box).
- Read **per `!setup` invocation** (one SELECT, no cache → admin edits are
  instant).
- Allowlist bypasses the mod check for `!setup` + renames. **Deleting** is
  strict allowlist-only, never "has Manage Channels".

## Admin panel — `/warden/discord` "Setup permissions" card

Plain-text docs (no hover hints), per repo convention:

- Allowlist field (comma-separated IDs), prefilled with the default.
- **"Add from my Discord login"** — pulls `provider_user_id` from the signed-in
  site account's `user_oauth_identities` (authoritative — Discord returned it).
- **"Add the last `!setup` user"** — reads `discord_setup_log` (id + resolved
  username) and appends.
- **"Resolve"** — sends a stored/entered ID to the bot-runner → returns the
  username from Discord, so the panel itself confirms
  `767984586826448906 → @somewatson`.
- Per-server section: live channel + announcements channel controls (picker fed
  by the runner's guild-channel list + "create" buttons) with the "Set up
  channels" action (runs the same convergent helper; idempotent).

## Bot-runner additions

- `POST /create-channel` — accept `{ guildId, name, topic }` (defaults to the
  live channel's behavior for back-compat).
- `POST /channel/:id/rename { name }`.
- `POST /channel/:id/delete` — escape hatch (Warden calls it only after owner
  confirmation).
- (Existing `GET /guild/:guildId` already lists channels for the picker.)

## Tests

- `!setup` twice on same guild → same ids, 1 live + 1 digest channel,
  1 integration row (idempotency).
- Pre-existing `📯-ward-bot` → renamed (id preserved), no second channel created.
- Store-id precedence beats by-name; stray extra `📯-ward-bot` does not get
  touched by setup (surfaced to the human).
- Owner allowlist can run `!setup` w/o Manage Channels; random member denied;
  member with Manage Channels allowed; delete stays owner-only.
- Routing: notify → live channel, broadcast/digest → announcements channel,
  NULL announcements → live fallback.
- `discord_setup_log` records every run (allowlist or Manage Channels).

## New-setup flow

- `/discord-setup` + Warden sync: create `📯-ward-live` (+ invite step for
  `📌-ward-digest`, checkbox, **default on**).

## Non-goals

- A guild member-browser picker (Discord doesn't expose member lists to bots
  reliably — allowlist entry uses the two grab-methods above).
- A third channel / renaming beyond the pair.
- Changing the bot's permission model (stays `permissions=8`; the gate is
  who-triggers).

## Decision log

- Names: `📯-ward-live` (rename of ward-bot) + `📌-ward-digest` (new).
- Existing servers: **opt-in** per server (NULL announcements = fall back to
  live; zero behavior change until they run "Set up channels").
- Allowlist: **DB-driven** (`bot_settings`), default = somewatson
  (`767984586826448906`), panel-managed, documented in the UI.
- Deletion: owner-only escape hatch, never part of setup.
