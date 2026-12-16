# Discord: staff-only channel lock, message deletion, yo-family greeting

Status: **Implemented** (2026-12-16; all three features shipped together, tests
green: 677 passing across 80 suites, lint + build clean). To activate on live
servers: flip the 🔒 Locked switch on `/warden/discord` (existing servers) — new
setups lock automatically.
Supersedes nothing — the two-channel split (`goals/discord-two-channels.md`) stays
as-is; this adds channel *permissions* on top of the same convergence points.

## Goal

Three small, independent improvements driven from the same bot/warden
infrastructure:

1. **🔒 Lock `📯-ward-live` + `📌-ward-digest` to staff + bot** — a random
   member can no longer post chatter into the announce channels. Applied as
   **Discord channel permission overrides** (enforced server-side by Discord, not
   by message-deletion), idempotent across every setup entry point.
2. **🗑 Delete channel messages from Warden** — view recent messages in the two
   channels and delete a bad post in one click (the bot has `Manage Messages`
   via its `Administrator` invite).
3. **👋 `yo`-family greeting** — `yo` with any number of trailing *o*s and any
   *mash* of `yo` blocks (`yoo`, `yooo`, `yoyo`, `yoyoyo`, `yoyoo`, …) triggers
   the chat-back greeting, not just the exact word `yo`.

## Current behavior (baseline)

- `reconcileChannels` (`src/services/discord/channel.setup.ts`) creates/renames
  the two channels with **no permission overwrites** — anyone can post.
  It is the single convergent function used by `!setup`, Warden "Set up
  channels", OAuth setup and Sync.
- Bot invite is `permissions=8` (**Administrator**) →
  - bypasses channel permission overrides (bot keeps posting when locked), and
  - includes `Manage Messages` (can delete any member's message; individual
    delete works at any age — only *bulk* delete is capped at 14 days).
- No message-*level* delete exists anywhere: the only delete in the runner is the
  whole-channel escape hatch (`/channel/:id/delete`).
- `discord_integrations` row per guild already carries `channel_id` (live),
  `announcements_channel_id` (digest), toggles (`is_active`, `notify_twitch`,
  `notify_youtube`, `notify_broadcasts`).
- Greeting matching is an exact `Set` lookup on the normalized first word
  (`GREETING_WORDS.has(first)` in `src/utils/smalltalk.ts`) → `yoo`/`yoyo`
  do not greet today. `normalizeSmalltalk` strips punctuation/mentions and
  lowercases, so `yoyo!` arrives as `yoyo`.

## Feature 1 — channel lock (permission overrides)

### Overrides applied per channel (live + digest)

| Target | Change |
|---|---|
| `@everyone` | ❌ deny `SendMessages`, `CreatePost` (announcement), `CreatePublicThreads`, `SendMessagesInThreads` |
| staff roles | ✅ allow `SendMessages` + the same post/thread perms |
| `ViewChannel` | untouched — everyone keeps reading |
| bot / server owner / `Administrator` roles | unaffected (bypass overrides by Discord semantics) |

- **Reactions stay open** for everyone (non-staff can still like messages).
- Staff = any guild role holding `Administrator` **or** `KickMembers` **or**
  `BanMembers` **or** `ModerateMembers` **or** `ManageGuild` (auto-detected at
  apply time — no config needed in a typical server) **plus** any explicit role
  IDs from Warden's `mod_role_ids` field (comma-separated; covers
  non-standard "mod" roles that hold no moderation permission).
- **Lock-by-default for NEW servers**: no `discord_integrations` row existed at
  setup time ⇒ row is created with `lock_channels = 1` and the lock is applied.
  Existing rows keep `lock_channels = 0` until the Warden toggle is flipped
  (no surprise locks on servers already running).
- **Unlock** removes the overrides for both channels (back to anyone-can-post);
  re-lock/re-setup re-applies idempotently (same fixed values → converges).

### Schema

```sql
ALTER TABLE discord_integrations ADD COLUMN lock_channels INTEGER DEFAULT 0;  -- 1 = locked
ALTER TABLE discord_integrations ADD COLUMN mod_role_ids TEXT;                -- '|' or ',' separated role ids
```

Both added in `init()` right after the table create (existing migration
pattern; ALTER before any index that would reference them — none do, but keep
the ordering rule). Migrations are `try { ALTER } catch { /* exists */ }`.

## Feature 2 — message deletion from Warden

- **Runner** `GET /channel/:id/messages?limit=N` (default 25, cap 50) →
  bounded `channel.messages.fetch`, map to
  `{ id, authorId, authorName, authorAvatar, content, sentAt, pinned, hasEmbeds }`
  (no raw message objects to the panel).
- **Runner** `POST /channel/:id/messages/:messageId/delete` →
  fetch + `delete()`; 404/403 surfaces the real reason. Never bulk.
- **Warden** per-server **💬 Messages** link → server-rendered page
  `views/admin/discord-messages.ejs` (`GET /warden/discord/messages?guild=…`)
  showing the last 25 from live + digest (two sections, empty states per
  channel) with a **🗑 Delete** button per message behind a `data-confirm`
  dialog (repo conventions: no `alert()`, in-page toasts, responsive layout,
  content escaped in EJS). Data is fetched server-side via the notifier at
  render time (no separate JSON API — same pattern as `discord-logs`).
- Everyone who can open `/warden/discord` (owner-gated panel) may delete — this
  is the owner's own surface, no extra permission gate.

## Feature 3 — yo-family greeting

In `src/utils/smalltalk.ts`:

```ts
const GREETING_WORD_PATTERNS: RegExp[] = [/^(yo+)+$/, /^eyo+$/];
// greeting check:
//   (first && (GREETING_WORDS.has(first) || GREETING_WORD_PATTERNS.some((re) => re.test(first)))) || …
```

- `^(yo+)+$` = y, then one-or-more `o`, repeated → covers `yo`, `yoo`, `yooo`,
  `yoyo`, `yoyoyo`, `yoyoyoyo`, `yoyoo`, `yooyo` — any number of *o*s per block
  and any mash of blocks. Anchored + whole-word → `yolo`, `yellow`, `yours`
  stay unmatched.
- `^eyo+$` keeps the existing `eyo` family's long-o form (`eyo`, `eyoo`, `eyooo`).
- Works on the **normalized first word** (same semantics as the exact-set
  check); punctuation already stripped by `normalizeSmalltalk`.
- Spam guard unchanged: `MAX_WORDS` (6) / `MAX_CHARS` (40) still drops a
  60-char yawn of *o*s — intentional.
- Shared util ⇒ Discord handler **and** Mattermost receiver (and anything else
  importing it) behave identically.

## Implementation by file

| File | Change |
|---|---|
| `src/streamerStateRepository.ts` | ALTERs in `init()`; `setDiscordLock(guildId, lock, roleIds)` upsert (new columns only — leave `saveDiscordIntegration` untouched for back-compat) |
| `src/services/discord/channel.setup.ts` | `SetupChannelProvider` gains `applyChannelLock(ids, allowRoleIds)` + `clearChannelLock(ids)`; `reconcileChannels` opts gain `{ lock?: { enabled, allowRoleIds } }`; apply/clear after both channels resolved; result reports whether lock is active |
| `src/services/discord/bot-runner.ts` | `/setup-channels`: read the row's lock state (no row ⇒ new guild ⇒ default ON, then persist); `/lock-channels` + `/unlock-channels`; `GET /channel/:id/messages`; `POST /channel/:id/messages/:msgId/delete` — all `withTimeout`d; role auto-detect helper (fetch roles, filter on the 5 moderation perms) |
| `src/services/discord/command.handler.ts` | `!setup`: read existing row's lock state (new guild ⇒ ON) and pass into `reconcileChannels`; persist lock after save |
| `src/routes/warden.routes.ts` | `POST /api/admin/discord/toggle-lock` (persist + apply/clear via runner); `POST /api/admin/discord/messages/delete`; `GET /warden/discord/messages` page route |
| `views/admin/discord.ejs` | per-server 🔒 `Locked` `.switch` toggle column + "Moderator role IDs" input + plain-text explainer box + **Messages** button per row |
| `views/admin/discord-messages.ejs` | new page (both channels, bounded listing, per-message Delete + `data-confirm`, empty states, escaped content, toasts via `window.notify`) |
| `src/utils/smalltalk.ts` | `GREETING_WORD_PATTERNS` + greeting check as above |
| `tests/` | see below |

## Tests

- **Lock**: reconcile with lock on → provider receives apply for both ids with
  the allow-list; reconcile with lock off → clear; new-row default ON; existing
  row with `lock_channels=0` stays unlocked; repeated apply converges
  (idempotent — apply called twice, no error, same overwrite set).
- **Toggle routes**: toggle-lock persists + calls runner lock/unlock with the
  right payload; role IDs round-trip.
- **Message delete**: runner endpoint deletes by id; 404 surfaces; messages
  fetch maps fields + respects `limit`.
- **Greeting** (`tests/smalltalk.test.ts`): `yo`, `yoo`, `yooo`, `yooooo!`,
  `yoyo`, `yoyoyo`, `yoyoyoyo`, `yoyoo`, `eyo`, `eyoo` → greeting reply;
  `yolo`, `yellow`, `yours`, `y` → no reply.
- Full `npm run lint`, `npm test`, `npm run build` green before commit.

## Non-goals

- Bulk/multi-select deletion (stalker-mode cleanup) — individual delete covers
  all ages; bulk can be a later milestone (14-day cap).
- A role *picker* in the panel — mod roles are text IDs (auto-detect covers the
  common case); a role dropdown needs role-list plumbing and is easy to add later.
- Deleting messages proactively (auto-moderation) — the lock is the
  enforcement; deletion is the clean-up.
- Changing the bot's permission model (stays `permissions=8`).
- Locking any channel other than the two announce channels.

## Decision log

- **Enforcement = Discord overrides, not message deletion.** Server-side,
  instant for the poster (they see the lock, no "why did my message vanish"),
  works even when the bot is offline.
- **Lock default ON for new guilds only; existing guilds opt in via toggle.**
  Protects running servers from surprise locks; new servers start clean.
- **Reactions stay open** — the announce channels get "read + react + staff
  post", not a read-only museum.
- **Mod roles auto-detected from moderation permissions + optional explicit
  IDs** — no per-server setup in typical cases, escape hatch for the rest.
- **Individual delete only** — works at any message age (bulk is 14-day-capped
  and not needed for a stray post).
- **`^(yo+)+$` single pattern** for both "long o" and "mashed yo" forms.
