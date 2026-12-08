# User Accounts, Tiers, Notifications, Posts & Digests — Plan

Status: **Implemented (M0–M5)** · M6 (mobile) deferred by design.
Last audited: 2026-12-08 — every milestone point cross-checked against the repo.

Commits: M0 `da6a6a5` · M1 `6a08add` · M2 `f62ec02` · M3 `5c6e55b` · M4 `b2e901d`
· M5 `ea36cfc` · (link-preview enrichment `(follow-up)`).

## ✅ Completion audit (2026-12-08)

Everything below is in the tree, covered by jest tests (suite: 306 passing),
with `npm run build` + `npm run lint` green.

| Milestone | Status | Evidence |
| --- | --- | --- |
| **M0** Account foundation | ✅ | `userRepository.ts` (users / user_sessions / auth_tokens), argon2id (`utils/password.ts`), `auth.service.ts` (register/login/logout/verify/reset/change), session middleware + CSRF (`auth.middleware.ts`), rate limiter, `/login /signup /verify-email /reset-password[/confirm] /account`, cleanup cron |
| **M1** Easy signup (Twitch/Discord/Google) | ✅ | `oauth.service.ts` (Twitch OIDC id_token claims; Discord `/users/@me`; Google userinfo), `oauth.routes.ts` (state cookie + callback, sign-in or link), email-collation + linking, connected-methods UI on `/account` |
| **M2** Notifications | ✅ | `push.service.ts` (web-push, VAPID, stale-sub cleanup) + `public/sw.js`, email live alerts, `user_follows`, `notification.dispatch.ts` fan-out hooked into `runCheck` + YouTube lives, per-user dedup, test-notification, follows UI on `/account` |
| **M3** Posts & tiers | ✅ | `postRepository.ts` (`tiers` seeded free/supporter/vip, `posts`), `post.service.ts` (UTC-day live limit + digest queue), `post.routes.ts` composer + `/api/posts/limit`, `member_post` feed events (incl. async link previews), `/warden/users` manual tier setter |
| **M4** Member digest | ✅ | `member_digest_settings` + `member_digest_log`, `member.digest.service.ts` (cron → email; feed section is derived), `scheduleMemberDigest()`, "From the community" section on `/feed`, Warden digest card + "Send digest now" |
| **M5** Tier grants | ✅ | `grantRepository.ts` (tier_grants / ko_fi_rewards / channel_point_rewards / channel_point_redemptions / pending_grants), `grant.service.ts` (effective-tier engine, manual override, renewal extension, expiry sweep), Ko-fi webhook (`/api/webhooks/ko-fi`, timing-safe token, subs + shop orders, pending queue), chat-runner `reward-redeemed` capture + 2-min processor, Stripe (`stripe.service.ts` + `billing.routes.ts`: checkout/portal/webhook → ledger), pending-claims queue + reward mapping adders on `/warden/users` |
| **M6** Mobile-ready | ⏸ **Deferred** (not built) | `user_api_tokens` table, `mobile_push` channel/FCM relay, Sign in with Apple — planned for the mobile-app milestone |

The warden/manual path the user requested ("I can manually mark it in admin")
is the tier setter on `/warden/users`, which records as a `manual` grant the
engine respects even when automated grants expire.

### Deliberate deviations from the plan (all equivalent-or-simpler)

- **Google login** uses the plain OAuth2 userinfo endpoint (no `openid-client`
  dep) — same verified-email result, one less dependency.
- **Twitch login** reads the profile from the OIDC `id_token` claims
  (`sub`, `preferred_username`, `email`, `picture`) instead of a `/helix/users`
  round-trip; the login is stored as the identity's `display_name` and is what
  channel-point matching uses.
- **`SESSION_SECRET` / `TWITCH_USER_CLIENT_ID*` env vars were not added**:
  CSRF uses a double-submit random cookie (no secret needed) and Twitch login
  reuses `TWITCH_CLIENT_ID/SECRET` with extra registered redirect URIs.
- **Stripe price IDs are env-configured** (`STRIPE_PRICE_SUPPORTER/VIP`) rather
  than editable in the Warden UI.
- **Member-post link previews** fetch `link-metadata` asynchronously after the
  event is recorded, so publishing never waits on the network.

### Open (tracked elsewhere)

- M6: `user_api_tokens` (mobile app auth), `mobile_push` relay (FCM),
  Sign in with Apple.
- Passkeys/WebAuthn (optional — same session layer, no rework).
- Backfilling `join_requests` emails into accounts (invite-to-claim, optional).
- Real-key smoke tests + browserless visual-loop captures of the new pages
  (postponed until the operator wires live SMTP/VAPID/Ko-fi/Stripe keys).

## 0. Baseline (state of the repo when planning, 2026-12-07)

| Piece | In repo today |
| --- | --- |
| Users / auth / sessions | ❌ None (`users`, `user_sessions`, tokens — no tables, no code) |
| OAuth user login | ⚠️ Partial plumbing only: `TwitchChatbotService` + `/api/twitch/callback` (bot account, `chat:read chat:edit`) |
| Email / browser push | ❌ None (no nodemailer, no web-push, no VAPID, no service worker) |
| Posts / tiers / grants | ❌ None (`feed_events` has `admin_post` only) |
| Ko-fi | ⚠️ Marketing links only (commit 746abfd) — **no webhook** |
| Channel points | ❌ None (no `reward-redeemed` code anywhere) |
| Stripe | ❌ None |
| Twitch Chat Runner | ✅ `src/services/twitch/chat-runner.ts` — decoupled tmi.js process (port 3002), single connection, joins **all** tracked Twitch chats, captures `chat_messages` (msg_id dedupe, 30-day retention), tracks `mod_status`, internal API `/send /broadcast /reload /status` |
| Digest surface | ✅ Public **YouTube** digest: `/digest` page, top-nav item, homepage strip, `!digest` command (renders `youtube_digest_log`) |
| Streamer/broadcast pipeline | ✅ `runCheck()` cron + `notification_log` cooldown/most dedup, Discord bot-runner, Mattermost, `Promise.allSettled` isolation |

Conclusion: the whole account/post/tier/notification engine is still net-new;
only three plan sections needed updating (Twitch OAuth builder, channel-point
capture location, digest reuse) — incorporated below.

## 1. Tier model

Config-driven `tiers` table (editable in Warden — limits change without deploys).
"Per day" = **UTC** (repo convention), reset 00:00 UTC.

| Tier | Monthly price | Live posts/day | Overflow posts | Digest | Pin eligible |
| --- | --- | --- | --- | --- | --- |
| `free` | $0 | 0 (read + notify only) | — | read-only | — |
| `supporter` (tier 1) | $5 | 1 | Unlimited → next-day digest | Yes | No |
| `vip` (tier 2) | $10 | 5 | Unlimited → always in digest | Yes | Yes |
| `admin` | — | Unlimited | — | — | Yes |

Grants (how someone *becomes* a tier) are separate from tier definition — see §5.

## 2. Accounts & auth

**Primary: email + password** (`argon2id` via `argon2`). Sessions are opaque
random tokens stored **hashed** in `user_sessions` (httpOnly + Secure +
SameSite=Lax cookie, expiry + revocation). Email verification + password reset
via expiring one-time links (`auth_tokens`, `purpose = email_verification |
password_reset`). CSRF on all cookie-authed state changes (the current warden
cookie has none — new code does this properly).

**Third-party login (easy signup)** — all link to one account via
`user_oauth_identities`:

- **Twitch — primary / most-promoted.** Doubles as the identity layer for
  channel-point grants (redeemer login → linked identity).
  **Reuses the existing chatbot OAuth plumbing** (`TwitchChatbotService`,
  `/api/twitch/callback` pattern): code exchange + refresh + token-store;
  user scopes `openid user:read:email`. Login + user-id + email come from the
  OIDC `id_token` claims (`preferred_username`/`sub`/`email`); the login is
  stored as the identity's display name and is what channel-point matching uses.
- **Discord** — audience fit; existing bot-install OAuth in `server.ts`
  is a template but must add `state` + PKCE (don't copy its statelessness).
- **Google** — OIDC via `openid-client` (universal fallback).
- **Apple** — deferred to the mobile milestone (required once an iOS app ships
  social login). **Passkeys/WebAuthn** — optional later, same session layer.

Account linking rule: same verified email or matching OAuth provider subject →
same account.

## 3. Notifications

**Channel abstraction** (`notification_channels`: `email` | `browser_push` |
`mobile_push`-future). The mobile-app bet: the app later adds a `mobile_push`
channel (FCM relay) with zero redesign.

- **Browser push**: `web-push` + VAPID keys in env; `public/sw.js` service
  worker; subscribe via `POST /api/notifications/push/subscribe` (endpoint +
  p256dh + auth stored in `push_subscriptions`); dead-subscription cleanup cron.
- **Email**: `nodemailer` + SMTP env. Verification, reset, instant live alerts,
  daily digest email. All sends fire-and-forget (never in a critical path).
- **Follows** (`user_follows`): follow a streamer, per-follow toggles for
  Twitch/YouTube notify (mirrors `notification_log`-style opt-outs).
- **Fan-out**: `NotificationDispatch` service hooked into `runCheck()`'s
  live-transition branch and the YouTube notification service (upload/live).
  Per-user dedup via `user_notification_log (user_id, event_type, event_key)`;
  isolation + `Promise.allSettled` — never blocks the poll loop. Batch sends,
  respect the repo's anti-spam/rate-limit DB stores.
- Account page: per-follow toggles, email toggle, push toggle, "send me a test
  notification" button (doubles as the Web Push permission prompt). Toggles not
  checkboxes; in-page toasts (no `alert()`).

## 4. Posts & digest

- `posts` table (`status = live | digest`); live posts also emit a
  `member_post` feed event (extends `FEED_TYPES` in `server.ts` and the Warden
  feed) so the existing feed UI, RSS, and moderation keep working.
- **Enforcement at creation** (`POST /api/posts`): count the user's `live`
  posts for the UTC day vs `tiers.daily_post_limit`; over-limit posts insert as
  `status='digest'`, `digest_date = next UTC day`, with a toast to the author.
- **Member digest cron** (~00:05 UTC, DB-stored schedule like the YouTube
  digest): rolls up `digest_date = today` into
  1. a **"From the community" section on `/feed`** (lighter weight than live
     posts), and
  2. an **email digest** to opted-in users.
  The existing `/digest` page + homepage strip + nav item are **YouTube**-specific
  (`youtube_digest_log`); keep them, and follow their *surface conventions*
  (nav positioning, strip-card pattern) for the member digest rather than mixing
  content models. The member digest is a separate section/page or feed section.
- Moderation in Warden: hide / pin / delete with confirmation dialogs.
- Posts = text + optional link (link previews via `link-metadata.service`).
  No images / comments / upvotes in this pass.

## 5. Tier entitlements — the grants engine

One `tier_grants` ledger, many sources. `users.tier` + `users.tier_expires_at`
are the denormalized effective tier; grants are the audit trail. Every grant
stores a unique `source_ref` → duplicate webhooks/redemptions can't double-grant.

| Source | Trigger | Identification | Expiry |
| --- | --- | --- | --- |
| **Ko-fi subscription** | Payment webhook (`type: Subscription`, incl. renewals) | payer email → user email | +1 month per payment; lapses to free if renewals stop |
| **Ko-fi shop reward** | Payment webhook (`type: Shop Order`) | payer email | fixed days (config per reward) |
| **Twitch channel points** | chat-runner hears `reward-redeemed` | redeemer login → linked Twitch identity | 30 days per redemption (configurable) |
| **Manual** | `/warden/users` button | admin picks account | optional end date / indefinite |
| **Stripe** (kept) | Checkout + webhook | Stripe customer → user | subscription period; portal for cancel/switch |

**Ko-fi webhook** — `POST /api/webhooks/ko-fi` (public allow-list, like
`/mattermost/webhook`): verify `verification_token`, map
`ko_fi_rewards.ko_fi_identifier` → tier + days, grant/renew. No public Ko-fi
REST API exists; the Payment webhook is the integration point.

**Channel-point capture — lives in the chat-runner** (updated to the new
architecture): add a `reward-redeemed` listener to
`src/services/twitch/chat-runner.ts` (tmi.js emits it per redemption; works
anonymously and does **not** require the bot to be modded). The runner persists
raw redemptions to a `channel_point_redemptions` table (mirroring how it writes
`chat_messages`) with the idempotency key = reward id + user + redemption/tmi
msg id. The **main app** consumes: match `channel_point_rewards.reward_id/title`
→ tier + days, resolve the redeemer's user via their linked Twitch identity,
insert a `tier_grants` row. The runner already joins **all** tracked Twitch
chats, so rewards redeemed in any tracked channel are visible; members should
still set the "Upgrade to Tier 1" reward in their own channels (per the decided
placement).

**Pending-claims queue** — unmatched webhooks/redemptions (email or Twitch
login not linked to an account) land in `pending_grants` for manual assignment
in Warden. Auto-matching handles the norm; this is the structured fallback.

## 6. Schema (net-new; owned by new `userRepository` + grant logic)

```sql
users(id PK, email UNIQUE, password_hash, display_name, avatar_url,
      tier DEFAULT 'free', tier_expires_at, email_verified, is_admin,
      created_at, updated_at)
user_sessions(token_hash PK, user_id FK, created_at, expires_at, last_seen_at,
              user_agent, revoked)
user_oauth_identities(id PK, user_id FK, provider, provider_user_id,
                      provider_email, access_token, refresh_token,
                      token_expires_at, UNIQUE(provider, provider_user_id))
auth_tokens(token_hash PK, user_id FK, purpose, expires_at, used_at)
notification_channels(id PK, user_id FK, channel_type, identifier,
                      is_active, verified_at, created_at,
                      UNIQUE(user_id, channel_type, identifier))
push_subscriptions(endpoint PK, user_id FK, p256dh, auth, user_agent,
                   created_at, last_active_at)
user_follows(user_id FK, streamer_username FK→tracked_entities,
             notify_twitch, notify_youtube, created_at,
             PK(user_id, streamer_username))
tiers(slug PK, name, price_cents, daily_post_limit, digest_enabled,
      pin_eligible, sort_order)                       -- seeded free/supporter/vip
posts(id PK, user_id FK, body, status, digest_date, hidden, created_at)
       + idx (status, created_at DESC), idx (digest_date)
tier_grants(id PK, user_id FK, source, source_ref, tier, granted_at,
            expires_at, UNIQUE(source, source_ref))
ko_fi_rewards(id PK, ko_fi_identifier, tier, days, is_active)
channel_point_rewards(id PK, reward_title, reward_id, twitch_channel, tier,
                      days DEFAULT 30, is_active)
channel_point_redemptions(id PK, msg_id, channel, user_id, username,
                          reward_id, reward_title, redeemed_at, processed,
                          created_at)                  -- written by chat-runner
pending_grants(id PK, source, source_ref, payload_json, email,
               twitch_username, tier, status DEFAULT 'pending', created_at)
user_notification_log(user_id, event_type, event_key, sent_at,
                      PK(user_id, event_type, event_key))
user_api_tokens(token_hash PK, user_id FK, label, created_at, last_used_at)
                  -- future mobile-app auth
```

Refactor note: `src/server.ts` is well over the 1,000-line cap already — keep
all new routes in router modules (`user.routes.ts`, `post.routes.ts`,
`notification.routes.ts`, `grants.routes.ts`, `billing.routes.ts`) and new
schema in a new `src/repositories/userRepository.ts`.

## 7. Frontend & routing

- Pages: `/login`, `/signup`, `/account` (profile, follows, notification prefs,
  upgrade), verify/reset pages; composer + "From the community" section on
  `/feed`; sign-in chip in header. Dark Warden theme (purple `#a970ff`,
  blue `#38bdf8`).
- Header capacity: the top nav now carries Chat + Digest + (soon) account.
  Follow the existing compact-mobile-header pattern (items hidden ≤600px) when
  adding Login/Signup/account links.
- Public-route allow-list update (`server.ts` `PUBLIC_ROUTES` /
  `PUBLIC_PREFIXES`): add `/login`, `/signup`, `/reset-password`,
  `/verify-email`, `/api/auth/*`, `/api/webhooks/*`, `/api/posts` (read),
  `/api/feed/digest`. Session-guarded (new middleware): `/account*`,
  `POST /api/posts`, `/api/notifications/*`, `/api/billing/*`, `/api/grants/*`.

## 8. Warden admin

New `/warden/users`: accounts list (email, tier, expiry, grant sources),
manual grant/revoke (confirmation dialog), pending-claims queue, Ko-fi +
channel-point reward config, Stripe price IDs. Follows existing admin UI
conventions (toggles, tables, in-page notifications).

## 9. Security & ops

- argon2id; hashed session tokens; expiring resets; CSRF; OAuth `state` + PKCE;
  `email_verified` gate before sending any notification; `zod` input validation
  (already a dep); rate limiting on `/api/auth/*`.
- Retention: cleanup crons for expired sessions/tokens/stale push subs.
- Multi-process wiring: the app now runs Discord bot-runner + Twitch chat-runner
  as decoupled processes; any new long-lived worker (digest/notification or
  redemption processing) follows the same `docker-compose.yml` /
  `ecosystem.config.cjs` / package.json pattern. Redemption processing itself
  can live in the main app's cron (no new process needed).
- Env additions (all in `.env.example`): `SMTP_HOST/PORT/USER/PASS`, `EMAIL_FROM`,
  `SESSION_TTL_DAYS`, `VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY/VAPID_SUBJECT`,
  `KO_FI_WEBHOOK_TOKEN`, `DISCORD_LOGIN_CLIENT_ID/SECRET`,
  `GOOGLE_CLIENT_ID/SECRET`, `STRIPE_SECRET_KEY/STRIPE_WEBHOOK_SECRET/`,
  `STRIPE_PRICE_SUPPORTER/STRIPE_PRICE_VIP`. (`SESSION_SECRET` was not needed —
  CSRF uses a double-submit cookie; Twitch reuses `TWITCH_CLIENT_ID/SECRET`.)

## 10. Milestones

| # | Deliverable | New deps |
| --- | --- | --- |
| **M0** | Account foundation: schema, argon2, sessions, signup/login/logout, email verify + reset, account page, session guard, cleanup crons, tests | `argon2`, `nodemailer` |
| **M1** | Easy signup: Twitch (primary, reusing chatbot OAuth plumbing) + Discord + Google OAuth, account linking | `openid-client` |
| **M2** | Notifications: channels + follows, Web Push (`web-push`, `sw.js`), email alerts, fan-out on live events, dedup, test-notification, tests | `web-push` |
| **M3** | Posts + tiers: composer (paid), daily-limit enforcement, `member_post` on feed, Warden moderation | — |
| **M4** | Member digest: cron → feed section + email, overflow routing, DB settings | — |
| **M5** | Grants: `tier_grants` engine, Ko-fi webhook (subs + shop rewards), channel-point capture in chat-runner + processing, `/warden/users` + pending claims, **Stripe** checkout/webhook/portal | `stripe` |
| **M6** | Mobile-ready (deferred): `mobile_push` relay (FCM), `user_api_tokens`, Sign in with Apple | deferred |

Each milestone ends lint + build green with jest tests beside it (current suite
stays green).

## 11. Locked-in decisions

- Free tier = follow streamers + browser push & email notifications (follows
  drive notifications, not global alerts).
- OAuth: Twitch (promoted) + Discord + Google; Apple deferred to mobile;
  passkeys optional later.
- Two paid tiers, DB-driven limits: supporter 1 live post/day; VIP 5 + pin.
- Digest = feed section + email; posts are text + optional link.
- Grants: Ko-fi (subscriptions **and** shop rewards) + Twitch channel points
  (members' own channels; 30 days per redemption) + manual Warden fallback +
  Stripe (kept).
- Channel-point capture lives in the Twitch chat-runner (single connection,
  already in every tracked chat); main app does matching + granting.
- UTC days; toggles/no-`alert()` UI; new router modules; public allow-list
  updated for auth/webhook routes.
