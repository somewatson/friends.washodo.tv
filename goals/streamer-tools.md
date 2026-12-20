# Streamer Tools: verified streamers get their own scoped panel

Status: **Implemented** (2026-12-18; Tier 1 shipped — verification via self-claim + admin
confirm, `/tools` surface for links/YouTube/clips/moments/chat, tests green: 719 passing across
83 suites, lint + build clean).

Implementation notes (deviations from this plan are recorded in the Decision log below;
the gist: the two big Warden list pages — `clips.ejs` / `vod-clips.ejs` — were **not**
parameterized into tools mode; tools got dedicated lean list pages instead, while the small
shared pages (clip-edit, moment-edit, moment-editor, chat-history) and the links/YouTube
cards were reused via `apiBase` / `toolsMode` locals. The Warden pages render byte-identical.)

Build plan for exposing a subset of the Warden admin panel to streamers themselves. A streamer
signs into the public site via Twitch OAuth; an admin confirms they are the real streamer
(the owner of a tracked channel); the streamer then gets a scoped **Tools** surface covering
only their own channel's content. Written after the design discussion — decisions recorded in
the Decision log below.

## Scope (decided)

1. **Tier 1 only** for the first version — pure self-content, zero network blast radius:
   profile/links/YouTube channels, Clips, Moments, Chat history.
2. **Self-claim + admin approve** verification (mirrors the existing `pending_grants` flow).
3. **Self-publish** — streamers toggle their own clips/moments public without admin sign-off.
4. **N pages per user** — a verified user may own more than one streamer page.

Explicit **non-goals** for v1 (see Non-goals): moderation verdicts, recap re-runs, bot
interaction logs, analytics dashboards, and every network-behaviour/global-config surface.

## Current behavior (baseline)

- The Warden panel (`/warden/*`, `/api/admin/*`) has **zero per-user scoping** — one global
  admin credential (`warden_auth` cookie + `X-API-KEY`) sees the whole network
  (`src/routes/warden.routes.ts:192-197`). No per-streamer or per-role gating anywhere.
- Anyone can sign in on the public site with Twitch OAuth. Twitch identity lives in
  `user_oauth_identities` (`userRepository.ts:124-138`): `provider='twitch'`,
  `provider_user_id` = the OIDC `sub` (the Twitch numeric user id), `display_name` = the Twitch
  login, `email`/`avatar_url` from the id_token. **Access tokens are intentionally not stored.**
- **No ownership model exists**: nothing links a site user to a `tracked_entities.username`.
  The only precedents are `user_follows` (follower semantics, not ownership) and
  `getUserByTwitchLogin(login)` — a Twitch-login match used for channel-point redemptions
  (`userRepository.ts:346-354`).
- All content tables are keyed by lowercased streamer username — `clip_entries.channel`,
  `internal_clips.channel` (Moments), `chat_messages.channel`, `chat_flags.channel`,
  `chat_recaps.channel`, `twitch_bot_interactions.channel`, plus `streamer_links` and
  `youtube_channels.streamer_id`. Scoping "my tools" is therefore mostly
  `WHERE channel = <me>`, plus a resolver that *derives* `<me>` from the session server-side.
- `tracked_entities` columns (the per-streamer roster): `username`, `platform`, `category`
  (`member`/`friend`/`247`/`streamer`), `is_active`, `notify_enabled`, `show_on_page`,
  `order_index`, `chat_bot`, `mod_status`, `mod_checked_at`, `mod_override`.
- API-key bypass precedent for signed-in browser surfaces: `/account` + `/api/account` are in
  `PUBLIC_ROUTES`/`PUBLIC_PREFIXES` with session + CSRF guards inside the router
  (`src/server.ts:303-364`) — the pattern `/tools` copies.

## 1. Data model

New repository `src/repositories/streamerAccessRepository.ts` (inline-schema style):

```sql
CREATE TABLE IF NOT EXISTS streamer_claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,                     -- tracked_entities.username (lowercased)
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',     -- pending | approved | denied
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_streamer_claims_user ON streamer_claims (user_id);
CREATE INDEX IF NOT EXISTS idx_streamer_claims_username ON streamer_claims (username, status);

CREATE TABLE IF NOT EXISTS streamer_verifications (
  username TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  verified_by TEXT NOT NULL,                  -- warden operator username
  verified_at TEXT NOT NULL,
  PRIMARY KEY (username, user_id)
);
```

- One active `pending` claim per `(username, user_id)` (app-level check on insert).
- Add both tables to the System-page DB export and `scripts/db-portable.ts` so verifications
  survive export/import (the export currently lists specific core tables — extend that list).

## 2. Verification flow (claim → confirm)

**Public / session side**
- `POST /api/tools/claim` `{ username }` — `requireUserApi` + CSRF. Validates: signed-in
  user; `username` is a tracked **Twitch** entity (`stateRepo.getStreamers`); the user has a
  Twitch oauth identity; no existing verification; no existing pending claim. Creates the
  pending claim.
- Claim card data (for the admin): claimant display name, Twitch login, site email, and an
  **id-match** indicator — claimant `provider_user_id` (Twitch `sub`) vs the streamer's real
  Twitch user id resolved via `twitch.getUsers([username])` (same call the clips importer
  uses). A `✓ match` is the strongest proof (same Twitch account, cryptographically);
  `getUserByTwitchLogin()`/display-name match is the fallback hint.

**Warden side** — new **Creator tools** card on `/warden/streamers/:username` (and a read-only
summary on `/warden/users` rows):
- `POST /api/admin/streamers/:username/verify` `{ userId }` → upsert verification
  (`verified_by` = operator, `verified_at` = now), mark the open claim `approved`.
- `POST /api/admin/streamers/:username/claims/:id/deny` → mark `denied` (streamer may re-claim
  later).
- Both require the existing `requireAuth` (warden_auth) — nothing changes for admins.

## 3. The `/tools` surface

New `src/routes/tools.routes.ts` mounted app-wide. Guard chain per request:
`sessionMiddleware` (existing) → `csrfMiddleware` (existing, POSTs only) →
`requireUserPage`/`requireUserApi` → `resolveVerifiedStreamer` (loads the user's
`streamer_verifications`; zero → 403 + a plain "not verified" info page with the claim CTA).

- `src/server.ts`: add `/tools` (page) to the bypass lists exactly like `/account` —
  `/tools` in `PUBLIC_ROUTES`, `/tools/` + `/api/tools` in `PUBLIC_PREFIXES`. Session + CSRF
  guards live inside the router.
- All `/api/tools/*` mutations **derive `channel` server-side** from the verified session;
  a client-supplied `channel`/`streamer` param is never trusted. Content-id endpoints
  re-check `row.channel === me` before acting.
- `GET /tools` dashboard: per-channel cards (owned pages + streamer switcher when N > 1):
  follower count (`reach_metrics.twitch:<login>`), public moments count, clips needing
  captions, chat-capture pill, and "manage" links to each area.
- Every operation logs `[Tools] <op> | Context: { user, streamer, … }`; denials log at INFO
  (anti-silent-failure). No log storms: aggregates, no per-item spam in loops.

**View reuse, don't fork.** The existing warden views gain two locals with defaults kept
unchanged so Warden renders identically:
- `apiBase` (default `/api/admin`) — templates emit `data-url="<%= apiBase %>/..."`,
  `data-action="post"`, etc. so toggles/forms/buttons point at the right namespace.
- `toolsScope` / `toolsMode` — when set: force the channel filter to a static "you" badge
  (hide channel selects), and hide infrastructure cards (Copyparty config, ffmpeg/browserless/
  editors pills, clips-authorize URL, the global transcript toggle, crawls/health strips).
- The YouTube + Links cards in `views/admin/streamer-detail.ejs` are extracted into shared
  partials (`views/admin/partials/`) used by both the warden detail page and the tools pages;
  in tools mode the profile card stays (harmless, own follower count), while live-preview,
  "⚡ Check now", the ytApiStatus banner and the Danger Zone are hidden.

## 4. Tier 1 page map

| Tools route | Renders | Scoped actions |
|---|---|---|
| `/tools` | new `views/tools/dashboard.ejs` | Per-channel status cards + owned-page switcher + claim CTA when unverified |
| `/tools/:streamer/links` · `/tools/:streamer/youtube` | streamer-detail partials | Add/remove/reorder links (+ ↻ preview refresh); add/remove YouTube channels; toggle **Visible** (`is_visible`) + **Notify** (`notifications_enabled`); reorder. `:streamer` must equal a verified username (else 403) |
| `/tools/:streamer/clips` (+ import, caption-missing, clip edit) | `clips.ejs` / `clips-import.ejs` / `clips-caption-missing.ejs` / `clip-edit.ejs` | Browse own clips; edit title/caption/description/tags; toggle **public visibility** (`public_visible`); import own Twitch clips (streamer forced to self); re-caption + revert to saved edit; bulk "caption missing" scoped to own channel. Mutations check `clip_entries.channel === me` |
| `/tools/:streamer/moments` (+ editor + edit) | `vod-clips.ejs` / `moment-editor.ejs` / `moment-edit.ejs` | Cut moments from own VODs (Scribe), recut/cancel, edit title/caption/description, transcribe/retranscribe, toggle **public** (self-publish), delete own moment with `data-confirm`. Mutations check `internal_clips.channel === me` |
| `/tools/:streamer/chat` | `chat-history.ejs` | Read-only captured chat for own channel (channel chips forced to self); existing "✂ cut here" → moment editor |

Mirror endpoints (scoped, no API key, session + ownership):
- `POST/GET` links CRUD, `POST` link refresh/move — mirror `/api/admin/streamers/:username/links…` (`warden.routes.ts:2655-2715`).
- YouTube add/remove/visibility/notify/move — mirror the per-streamer youtube routes (`youtube.routes.ts:358-503`).
- Clip edit/visibility/revert/caption + Twitch import — mirror `:1058,1084,1095,1243` + `:912,:958` (streamer forced to self).
- Moment cut/recut/cancel/public/edit/delete/transcribe/caption — mirror `vodclips.routes.ts:498-668` (channel forced to self).
- Chat is read-only: `getChatMessages({ channel: me })` — no new mutation surface.

**Scribe guardrail** (from AGENTS.md): never assume a cut failed without trying; sub-only/
not-found/region are expected codes that hand off to Twitch clipping. The editor's disabled
state must be explainable (show the Scribe health line, same as warden).

## 5. Security invariants (checklist)

- Channel is **derived from the verified session** on every mutation; a client channel param
  is ignored or must equal the verified one (else 400 + INFO log).
- Every content-id mutation re-checks `row.channel === me` server-side before write
  (clips, moments, links, youtube channels).
- CSRF enforced on all tools POSTs (existing `csrfMiddleware`).
- `/api/tools` reachable from the browser **without** `X-API-KEY` (bypass list), guarded by
  session + entitlement inside the router — `/api/admin/*` semantics untouched.
- Warden verify/deny endpoints keep `requireAuth`; nothing in `/api/admin/*` changes.
- Admin surfaces excluded from tools entirely (see Non-goals) — no code path in tools can
  reach global config or other channels.
- Destructive actions keep the `data-confirm` dialog pattern; toggles stay `.switch`/`.slider`.

## 6. Implementation by file

| File | Change |
|---|---|
| `src/repositories/streamerAccessRepository.ts` | new — `streamer_claims` + `streamer_verifications` tables, CRUD: `createClaim`, `getPendingClaim(user,username)`, `getClaimsForStreamer`, `getClaimsForUser`, `verify(username,userId,by)` (upsert + approve claim), `denyClaim(id,by)`, `getVerificationsForUser`, `getVerificationsForStreamer` |
| `src/routes/tools.routes.ts` | new — `/tools` pages + `/api/tools/*` scoped endpoints; `resolveVerifiedStreamer` middleware; dashboard; mirrors the four Tier-1 areas |
| `src/routes/warden.routes.ts` | creator-tools card data on `/warden/streamers/:username`; `POST /api/admin/streamers/:username/verify`; `POST /api/admin/streamers/:username/claims/:id/deny`; summary on `/warden/users` |
| `src/server.ts` | mount tools router; add `/tools` (exact) + `/tools/` + `/api/tools` to the bypass lists; wire the new repo into `mainApp` |
| `views/tools/dashboard.ejs` | new — status cards, owned-page switcher, claim CTA ("not verified" state) |
| `views/admin/streamer-detail.ejs` | extract YouTube + Links cards into partials; honor `toolsMode` (hide live-preview / Check now / ytApiStatus / Danger Zone) |
| `views/admin/partials/youtube-channels-card.ejs` · `links-card.ejs` | new shared partials (warden + tools render the same markup) |
| `views/admin/{clips,clips-import,clips-caption-missing,clip-edit,vod-clips,moment-editor,moment-edit,chat-history}.ejs` | `apiBase` + `toolsScope`/`toolsMode` locals; hide infra in tools mode; force channel filter to self |
| `views/account.ejs` | Creator tools card: owned pages + claim CTA for tracked streamers whose Twitch login matches a connected identity |
| `views/streamer-detail.ejs` (public) | "Manage this page" when verified; "This is your channel? Verify" CTA when signed in and unverified |
| `src/server.ts` export card + `scripts/db-portable.ts` | include the two new tables in export/import |
| `tests/` | see below |

## 7. Tests

- **Resolver**: verified user → their username(s); unverified → 403; multi-page user returns all
  owned pages.
- **Claim lifecycle**: create → duplicate pending rejected → admin verify approves + inserts
  verification → re-claim after verify rejected → deny → re-claim allowed.
- **Ownership checks**: a mutation on someone else's clip/moment/link/youtube channel returns
  403/400 and never writes; a client-supplied `channel` param cannot widen scope.
- **Verify endpoints**: `requireAuth` enforced; verified_by/verified_at recorded; claim status
  transitions.
- **View locals**: warden renders byte-identical with defaults (apiBase default, no
  toolsScope) — guard against regressions from the partial extraction.
- Full `npm run lint`, `npm test`, `npm run build` green before commit.

## 8. Non-goals (v1)

- Moderation (flags/noteworthy verdicts), recap re-run/transcribe, bot-interaction logs,
  per-streamer analytics/status dashboards — Tier 2, deliberately out.
- Network-behaviour toggles: `notify_enabled`, `chat_bot`, `mod_override`, roster
  order/category — stay admin-only (they affect followers/network, not just the streamer's page).
- Global surfaces: Broadcasts, Feed digest runs, Posts & Comments, YouTube network page,
  Streamers roster, Discord/Mattermost/Webhooks/LLM/System/Users/Logs/Umami/Join/OAuth-callbacks.
- Self-service re-verification or voter-based confirmation; multi-owner of a single page
  (one confirmed owner per page in v1, enforced by the PK; an N-page *owner* is supported).
- Admin approval of public visibility (decided: self-publish).

## 9. Decision log

- **Tier 1 only for v1.** Every surface is unambiguously the streamer's own content with zero
  blast radius beyond their page; Tier 2 (verdicts, recaps, bot logs) involves viewer-facing
  judgment or network state and gets a deliberate pass later.
- **Self-claim + admin approve.** Mirrors the existing `pending_grants` flow the crew already
  knows; the id-match check (claimant `sub` vs the streamer's Twitch user id) makes approval
  near-mechanical.
- **Self-publish without sign-off.** It is their content; admin keeps the global
  moderation/hide surfaces as the backstop.
- **N pages per user.** `streamer_verifications` is `(username, user_id)` — a user verified on
  several channels gets a switcher on `/tools`; no schema pain to relax later.
- **New `/tools` namespace instead of reusing `/warden`.** The warden surface is
  global-cookie + API-key gated with no user concept; session+CSRF+gated `/tools` with scoped
  endpoints keeps the two security domains cleanly separate.
- **View reuse via locals, not forks.** `apiBase` + `toolsScope` with warden-default locals
  gives one implementation for both surfaces (repo convention); partial extraction for the
  links/YouTube cards keeps the warden page identical.
- **Channel always derived server-side.** The strongest invariant — a tools request can never
  read or write another channel even with a forged body/query.

## Implementation log (post-build decisions)

- **Lean list pages, not parameterized giants.** Parameterizing the 916-line `clips.ejs` and
  567-line `vod-clips.ejs` with tools-mode branches risked silently changing the Warden pages.
  Shipped: dedicated `views/tools/clips.ejs` + `views/tools/moments.ejs` (compact, scoped to
  self) plus `views/tools/{dashboard,links,youtube,clips-import,need-verify}.ejs`. The **small**
  shared pages WERE reused via locals: `admin/clip-edit.ejs`, `admin/moment-edit.ejs`,
  `admin/moment-editor.ejs`, `admin/chat-history.ejs` (each gains an `apiBase`/`toolsMode`
  local; their inline JS or shared JS reads the API root from a window config), and the
  links/YouTube cards were extracted into `admin/partials/{links,youtube-channels}-card.ejs`
  with warden-default locals (renders identical).
- **`tools.js` carries the CSRF token** (double-submit cookie) because `/api/tools` is NOT
  exempted like `/api/admin`. It mirrors the generic `data-action`/`data-change-action`/
  `data-form`/`data-resolve-channel` behaviours admin.js provides for Warden.
- **Cut origin hardened**: the tools cut endpoint verifies the target VOD actually belongs to
  the caller's channel (`getVideosById` → `user_login`) before submitting to Scribe — stronger
  than the Warden surface (which trusts the channel param).
- **DB portability**: `streamer_claims` / `streamer_verifications` added to the Warden export
  (+ `importData`) and `scripts/db-portable.ts`, so verified ownership survives a DB move.
- **Entry points**: `/tools` (dashboard/claim), a Creator tools card on `/account`, and a
  "Manage this page"/"This is your channel? Verify" CTA on the public `/streamer/:username`
  page.
- **Tests**: `tests/streamerAccess.test.ts` (repo claim lifecycle + supertest ownership/claim
  route tests) and `tests/tools.pages.render.test.ts` (EJS render of every tools page + the
  parameterized shared pages in tools mode). Full suite: 719 tests / 83 suites green.
