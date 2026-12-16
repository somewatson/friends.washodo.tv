# Chat intelligence & moderation — how it works

The Twitch chat-runner captures every message; the main app's **chat-intelligence**
job (`src/services/chat.intelligence.ts`, cron `CHAT_ANALYSIS_INTERVAL`, default
every 30 min) summarizes each tracked channel ("recap") and raises **moderation
flags** for the crew. This document is the behavior contract — keep the code and
this file in sync. Settings live on `/warden/llm`; flags are reviewed on
`/warden/moderation`.

## 1. What gets into the analysis window

- Per channel: the newest `llm_max_messages` (default 150) messages within
  `llm_window_minutes` (default 60).
- Excluded **up front** (so the LLM and the crew never waste a slot on noise the
  stream already handled):
  - messages the channel's mods already deleted (`drop_deleted_flags`, default on)
  - messages from moderators / the broadcaster / Twitch staff (`exempt_mods`, default on)
  - known moderator-bot accounts (`exempt_bot_usernames` — default suite:
    nightbot, sery_bot, moobot, streamlabs, streamelements, fossabot, wizebot,
    own3d, pretzelrocks, snipbot)
- A channel with fewer than the minimum message count is skipped entirely.

## 2. Flags

- The primary LLM classifies each window message into `channel_categories`
  (default: `on_topic`, `question_to_streamer`, `off_topic`,
  `self_promotion`, `spam_or_scam`, `harassment`) with a reason, confidence and
  evidence.
- **Never-flag** categories (`non_flag_categories`, default `question_to_streamer`)
  are enforced in **code** — a model slip can't re-flag them.
- Each candidate flag is re-checked before insert, so the truth stays current.
  A flag is **dropped** (logged at DEBUG + counted in the run's `droppedFlags`)
  when any of these holds:
  1. never-flag category
  2. the message was deleted in the meantime (a re-check on `deleted_at`)
  3. the author is an exempt bot
  4. **raid-hype window** → spam-category only (below)
- Otherwise, a duplicate (same channel + message + category already pending from
  an earlier run of the same window) is skipped idempotently. Nothing disappears
  silently.

## 3. Spam batching

- Categories in `flag_batch_categories` (default `spam_or_scam`) do **not** post
  an instant card: they accumulate into **one** "Spam batch — #channel" card.
- A channel's batch flushes when its timer elapsed (`flag_batch_minutes`, default
  30) **or** it reached `flag_batch_max` flags (default 12 → immediate flush — a
  raid surfaces fast instead of waiting out the window).
- At flush time, flags whose message was deleted during the wait are dropped from
  the card and auto-dismissed (the stream's mods already handled them).
- Every other category posts an instant card immediately.

## 4. Raid hype is not spam (raid-hype window)

- The chat-runner records every raid notice (tmi `raided` =
  `USERNOTICE msg-id=raid`; delivered to every viewer, no mod/identity needed)
  into `chat_raid_events`: channel, raider, viewer count, time (48h prune).
- The analysis **drops any spam-category flag whose message landed within
  `raid_hype_window_minutes` (default 5, range 0–60) after the channel's most
  recent raid** — a raider POG-flurry is hype, not spam.
- Why this is trustworthy:
  - the raid notice **precedes** the hype flurry, so genuine pre-raid spam still
    flags;
  - non-spam categories (harassment, etc.) still flag normally — a raid grants
    **no immunity** for real offenses;
  - there is no flush-time re-drop, so a spam flag created *before* the raid
    stays in its batch.
- Visibility: `/warden/llm → 🤖 Recent raids` lists every captured raid (24h,
  channel / raider / viewers / when); the "Raid-hype window (minutes)" input
  tunes the window; `0` disables the suppression.

## 5. Where everything lives

| Concern | Code | Retention |
|---|---|---|
| Capture, raid recording, deletion stamps | `src/services/twitch/chat-runner.ts` | `chat_messages` 30d · `chat_raid_events` 48h |
| Analysis orchestration (windows → LLM → flags) | `src/services/chat.intelligence.ts` | flags ~180d |
| Prompt + response validation | `src/utils/chatAnalysis.ts` | — |
| Raid-window predicate | `src/utils/raidHype.ts` | — |
| Settings (`bot_settings`, `/warden/llm`) | `analysisSettings()` in `chat.intelligence.ts` | — |

Settings keys: `llm_window_minutes`, `llm_max_messages`, `channel_categories`,
`non_flag_categories`, `channel_emote_glossary`, `exempt_mods`,
`exempt_bot_usernames`, `drop_deleted_flags`, `flag_batch_categories`,
`flag_batch_minutes`, `flag_batch_max`, `raid_hype_window_minutes`.
