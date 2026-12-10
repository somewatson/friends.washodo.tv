# Ko-fi Webhooks (staging / prod / dev)

How Ko-fi payments reach the app, and how to watch those flows on every
environment — staging, prod, and dev — from one canonical webhook.

## The constraint

Ko-fi lets you configure **one payment webhook URL** per account. The app's
webhook is `{BASE_URL}/api/webhooks/ko-fi` — public by design (Ko-fi can't send
an `X-API-KEY` header), so authenticity comes entirely from the payload's
`verification_token`, which must match `KO_FI_WEBHOOK_TOKEN` in `.env`.

The practical consequence of a single URL: **prod is the only environment that
points at the real Ko-fi account.** Staging/dev never register their own URLs
with Ko-fi — they receive copies instead (see Forwarding below).

## Prod setup

1. Ko-fi → **Settings → Payment webhooks** → enable, URL =
   `https://your-prod-domain/api/webhooks/ko-fi`. Copy the verification token.
2. Prod `.env`: `KO_FI_WEBHOOK_TOKEN=<exactly what Ko-fi shows>`.
3. Restart. Real subscriptions / shop orders now grant tiers (via the
   identifier → tier mappings on Warden → Users → tier grants).

The Warden → System → **Payments (Ko-fi)** card shows this instance's webhook
URL, whether the token is set, the current mappings, and the forward targets.

## Forwarding to staging / dev (multi-target fan-out)

From **Warden → System → Payments (Ko-fi) → "Forward verified webhooks to
other environments"** you can add any number of forward targets (e.g.
`staging`, `dev`), each with:

- a **label**,
- the target's webhook URL (`https://staging…/api/webhooks/ko-fi`), and
- a **token sent to that target** — i.e. *that environment's*
  `KO_FI_WEBHOOK_TOKEN`.

Every time prod verifies a real payload, it re-delivers it to each **active**
target with that target's own token. Design points:

- **The real Ko-fi token never leaves prod** — each target gets its own
  rewritten `verification_token`.
- **Failures are isolated and non-blocking** — the prod response returns
  immediately (200 → Ko-fi stops retrying); a down staging box never delays it.
- **No loops** — a target equal to this instance's own webhook URL is refused
  in the panel and ignored at delivery time.
- **Replays are refused by design** — because every environment keeps a
  distinct token, re-sending a captured payload at the wrong URL is a 403.
- The **Test** button sends a Donation-type probe (grants nothing) to prove
  reachability + token acceptance; HTTP 403 in the result means the target's
  token doesn't match its `KO_FI_WEBHOOK_TOKEN`.

Targets are stored in the SQLite database (`ko_fi_forwards`), managed entirely
from the panel — no `.env` entries needed.

## Why not let staging receive real webhooks directly?

If you switch Ko-fi's single URL to staging and set staging's token to the real
one, staging *will* process real payments — grants land in the staging DB
(harmless), but you're now depending on toggling the Ko-fi console back and
forth and you risk a real payment being processed by the wrong environment.
Forwarding keeps prod authoritative and every environment permanently testable.

## Telling users how to link a payment (public help box)

Grants are matched to the **email on the Ko-fi payment**. When a payer uses a
different email than their account email, the webhook parks a **pending claim**
(Warden → Users → tier grants → Resolve, picking the account) and nothing is
granted until an admin links it.

So supporters need a way to reach you. From **Warden → System → Payments
(Ko-fi)** you can set two **support contact channels**, stored in the DB
(`ko_fi_settings`, no env side):

- **Support email** — e.g. `support@washodo.tv`
- **Discord invite URL** — e.g. `https://discord.gg/…`

A "☕ Ko-fi payment made with a different email?" box showing both channels is
then rendered on **`/signup`**, **`/account`** and **`/pricing`** (the box only
appears when at least one channel is set; empty = hidden). Saving applies
immediately — no restart.

### Does Resend give you the inbox too?

**Yes, as of 2026.** Resend isn't send-only anymore:

- **Receiving** (since 2025): add an MX record for your domain and any address
  at it is received — view it in the dashboard's Emails → Receiving tab, or
  wire an `email.received` webhook. Note the webhook carries metadata only
  (you fetch content via the Received Emails API), and received mail is stored
  ~30 days before purge.
- **Inboxes** (Oct 2026): create a real shared inbox at `support@washodo.tv` on
  your verified domain — receive, reply in threads, forward, assign to
  teammates, all from the dashboard/API; replies go out from the same address.

So the simplest setup: verify `washodo.tv` in Resend (SPF/DKIM — this is
already done for transactional mail, see `docs/resend-setup.md`), add the **MX
record**, create an **Inbox** at `support@washodo.tv`, and put that address in
the panel field above. Alternatively use any mailbox provider (Google
Workspace, Zoho…) — the inbox itself never needs to live in Resend.
