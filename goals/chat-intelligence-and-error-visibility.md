# Chat Intelligence & Error Visibility (LLM chat analysis + MM moderation + error surfacing)

Goal: read every eligible channel's Twitch chat with a local LLM to produce per-window recaps and
moderation flags, run a **human-in-the-loop** review flow over Mattermost and the Warden panel
(verifier LLM used **only on demand**), surface the app's errors into a Mattermost channel of our
choice, and capture browser JS errors in Umami. All runtime configuration lives in the DB;
the only environment secrets are `LLM_API_KEY` and the existing `UMAMI_API_KEY`.

Feature owner: Some Watson / crew. Status: **implemented** (code + tests green; LLM features gated off until a `primary` endpoint is configured; awaiting Qwen bring-up + live verification).

## Analysis scope (fixed)

- Analyze **every tracked Twitch channel** that is `is_active = 1` **and** `show_on_page = 1`
  (any category) — hidden/inactive channels are never analyzed.
- Hidden/inactive channels stay passively captured by the chat runner (existing behaviour, unchanged).

## 1. Config & schema

- **`.env.example`**: add `LLM_API_KEY=` (placeholder). Secrets never live in the DB.
- **`llm_endpoints`** — one row per model endpoint (admin CRUD):
  `name` (PK), `base_url`, `model`, `api_key_env` (`'LLM_API_KEY'`, or empty = accepts any key),
  `max_concurrency`, `context_tokens`, `max_output_tokens`, `temperature`, `timeout_seconds`,
  `supports_images`, `enabled`.
  - Seeded (editable, not hard-coded): `primary` = `qwen4-35b-a3b` @ `http://192.168.1.71:8090/v1`,
    key from `LLM_API_KEY`, images, `temperature 0.2`, `max_output_tokens 2048`, `timeout 600`,
    `max_concurrency 3`, enabled; `verifier` = `deepseek-ai/DeepSeek-V4-Flash-0731` @
    `http://192.168.1.208:8000/v1`, no key, **manual use only**.
- **`channel_config`** — one row per eligible channel, auto-seeded with defaults on first run,
  editable in admin: `channel` (PK), `window_size` (minutes / max messages), `rules_text`,
  `emote_glossary` (JSON `emote → meaning`), `categories` (JSON; default: `on_topic,
  question_to_streamer, off_topic, self_promotion, spam_or_scam, harassment`), `enabled`.
- **`llm_requests`** — telemetry per request: endpoint, channel, window, `prompt_tokens`,
  `completion_tokens`, `prompt_per_second`, `predicted_per_second`, `duration_ms`, `status`.
- Output tables: **`chat_recaps`** (window summaries), **`chat_flags`** (channel, `msg_id`, user,
  category, `rule_violation`, `evidence`, `confidence`, verdict `pending|verified|dismissed|review`,
  `second_opinion` JSON), **`chat_channel_stats`** (daily aggregates), **`clip_entries`**
  (clip_id PK, title/url/thumbnail/creator/views, caption/tags, spike_hour).
- Feature gate: LLM-backed features are **disabled** unless an *enabled* endpoint exists *and* its
  key resolves. Admin shows a clear "LLM not configured — features disabled" notice + Test button
  (`GET {base_url}/health`). Sysadmin/user can set a custom `LLM_API_KEY` in `.env` **(admin can
  configure everything else)**.

## 2. LLM client (`llm.client.ts`, OpenAI-compatible llama.cpp)

- `POST {base_url}/chat/completions`, `GET {base_url}/models`, `GET {base_url}/health`.
- Bearer auth from the endpoint's `api_key_env`; **fail clearly** if the env key is missing.
- **Structured output always**: `response_format: {type: 'json_schema', ...}`.
- Thinking off by default; `chat_template_kwargs: {enable_thinking: true}` **only** for manual
  verifier calls. Images (base64 data URL) only when `supports_images`.
- **Concurrency**: per-endpoint queue honoring `max_concurrency` (server 4 slots; 1 kept free).
- Budget from the endpoint row; remember output is slow (~48 tok/s) → keep responses short.
- Repo resilience: 10s+ timeouts (endpoint row), capped exponential backoff, sequential batches,
  never awaited in critical paths.

## 3. Analysis job (cron; primary LLM only)

1. Read `llm_endpoints` + `channel_config` **at the start of each run** — never hard-coded.
2. Per eligible channel/window: pull messages from `chat_messages`, **number them**
   `[id] username: text`.
3. System prompt built from `channel_config` (rules + emote glossary + categories),
   **byte-identical across requests** for prefix-cache reuse; only the window varies.
4. Ask only for **notable/flagged messages** `{id, category, rule_violation, reason, evidence
   (exact quote), confidence}` + one **short per-window summary** — never a label per message.
5. **Validate in code**: every returned `id` exists in the window; every `evidence` quote appears
   verbatim in that message. Drop/re-check failures. **Counting/totals/trends in SQL/code, never
   in the model.**
6. **The verifier is never called automatically.** Flags are stored `pending`.
7. Log one `llm_requests` row per request (fire-and-forget).

## 4. Human-in-the-loop moderation (Mattermost + Warden)

- **MM alert (any category, to start)**: a new **`moderation`** action channel on the existing
  "Where messages go" manager (`/warden/mattermost`, `/api/admin/action-channels`) — we pick the
  channel. After each run, a **batched, throttled** alert:
  `⚠️ 3 new flags in #channelA, 1 in #channelB — reply with !mod or review at /warden`. No
  per-flag spam; min-interval per channel.
- **`!mod` commands** (Mattermost-only, wired into `InteractiveReceiver`):
  `!mod` / `!mod list`, `!mod show <id>`, `!mod accept <id>`, `!mod dismiss <id>`,
  `!mod verify <id>` (manual verifier 2nd opinion), `!mod status`.
  Restricted to the Warden admin/owner allowlist (default; flippable).
- **`!mod verify`**: only runs if a verifier endpoint is enabled; stores both answers; a
  disagreement marks the flag `verdict = review` (shown side-by-side, human decides).
- **`/warden` review inbox** mirrors everything (buttons: accept / dismiss / ask verifier).
- **The bot never auto-acts on a flag.** It reports, records, and lets humans decide.

## 5. Conversational features (consume window summaries)

- **`!recap`** — new shared-command, gated **Twitch-only** (`COMMANDS_BY_PLATFORM`); replies with
  the channel's latest recap as a short text teaser (500-char cap); "no recap yet" fallback.
- **Topic-aware 24/7 welcome flavor** — optional bot_settings flag appends one line from the
  channel's latest recap to the existing welcome ("chat's been deep in retro RPG replays lately").
  Cached; falls back to the plain welcome when LLM is off.
- **"Today in chat"** (optional flag) — daily crew-channel push of per-channel summaries.

## 6. Tier 0 analytics + clips

- Daily per-channel stats from SQL (`chat_channel_stats`: unique chatters, volume, top chatters,
  top emotes, peak hour) — the "counting in code/SQL" side.
- **Clips** (`TwitchClient.getClips`, Helix app token): daily crawl → `clip_entries`
  (dedupe by `clip_id`); captions/tags from the primary LLM (optional); chat-spike correlation
  (pure util: burst windows near the clip timestamp → `spike_hour`). UI: streamer-detail clip list
  + `/warden/clips` review + optional homepage "clip of the day".

## 7. Error visibility

### Mattermost error channel (our choice)
- New **`errors`** action channel on "Where messages go".
- **`ErrorReporter`** (new `services/error.reporter.ts`): central, **throttled, first-N-per-window**
  notifications to the errors channel for:
  - process-level hooks (`uncaughtException`, `unhandledRejection`) — none exist today;
  - Express error middleware (400/500s) in `server.ts`;
  - select `Logger.error` events from the chat-analysis/LLM path (LLM down, job aborts);
  - (option) extract a `report()` helper used by new catch blocks.
- Format: compact — `[<env>] <component> <shorted message> | <channel/window>` (env prefix
  per repo rule). Anti-storm: throttle + dedupe; never blocks the request path.

### Umami JS error tracking
- Add **`data-errors="true"`** + **`data-environment`** (APP_ENV) + **`data-release`** (version)
  to the tracker script in `views/partials/head.ejs` **and** `views/oauth-callback.ejs`
  (the only two places the script tag is emitted).
- Auto-captures uncaught exceptions + unhandled promise rejections → Umami **Errors** tab
  (grouped issues, filters by release/environment/browser/page).
- Optional: wire `umami.captureException()` into a global `window.addEventListener('error'/'unhandledrejection')`
  handler and for caught fetch failures, with `tags: {feature: ...}`; pause per `data-before-send`
  noise rules if needed. Requires an Umami install **≥ 3.5.0** (self-hosted beancounter) and the
  tracker present on the page (only public pages have it today — admin panel excluded).

### Backend errors → Umami? (recommendation)
- **Not now.** Recommendation: backend errors stay in **Docker logs + Mattermost** (real-time,
  actionable); Umami's Errors tab shines for **client-side** errors (per-visitor/browser grouping)
  which we otherwise can't see at all. If a backend-error *trend* chart becomes desirable, add a
  fire-and-forget `UmamiAnalytics.trackEvent('backend_error', {component, status})` mirror later —
  it is a one-line-at-call-site change and can be toggled per-component.

## 8. Admin panel

- **`/warden/llm`** (new): endpoints CRUD + per-row Test/health + last-status; channel_config
  editor (window, rules, glossary, categories, enable); LLM-features status banner; link to recaps.
- **`/warden/recaps`**: generated window summaries (read-only) per channel.
- **`/warden/clips`**: clip list with captions + spike correlation + "no caption (LLM off)".
- **Review inbox** (`/warden/moderation`): pending flags with evidence/confidence, accept /
  dismiss / **ask verifier** buttons, side-by-side second opinions, disagreement markers.
- **"Where messages go"**: add `moderation` and `errors` action-channel types.
- Umami settings page: note the error-tracking status; release/environment derivation.

## 9. Guardrails

- Channel-level only; no per-viewer personal data in prompts or storage.
- LLM output is crew-side / chat-reply text only; `!recap` + welcome flavor are cached/truncated;
  the bot never posts raw LLM text beyond the configured templates.
- No automatic moderation action, ever. No automatic verifier calls, ever.
- All external calls: timeout + backoff + isolation (LLM/Helix/MM failures never block the
  notification pipeline or chat).
- Error alerts + MM moderation alerts: throttled, deduped, env-prefixed, never block.

## 10. Build order

1. `.env.example` `LLM_API_KEY` + tables + repo CRUD + `llm.client` + `scripts/verify-llm.js`
   probe (health + one tiny JSON-schema request) → confirm llama.cpp text endpoint/model.
2. Analysis job + validation + `llm_requests` → recaps (`!recap`, welcome flavor) + flags.
3. MM: `moderation` + `errors` action channels, `!mod` commands, error hooks/`ErrorReporter`.
4. `/warden` pages (llm/recaps/clips/moderation) + Tier-0 stats + clip crawl/captions.
5. Umami `data-errors` + release/environment on the two script tags.

## 11. Verification

- `npm run lint` → `npm test` (new suites: llm.client mocks, chatAnalysis utils, recap builder
  validation, flags/repo round-trips, ErrorReporter throttling) → `npm run build`.
- `scripts/verify-llm.js` dry run before the first real cron tick; visual-loop captures of
  `/warden/llm`, `/warden/moderation`, `/warden/clips`.
- Live checks: a forced test error appears in the MM errors channel (throttled); a thrown JS
  error on `/status` shows under Umami Errors; `!mod list` works in the moderation channel.
