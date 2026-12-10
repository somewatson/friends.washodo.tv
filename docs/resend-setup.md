# Resend (SMTP) Setup Guide

This guide wires outbound transactional email (verification, password reset,
invites, live alerts, digests) to **Resend** via plain SMTP. The app already
speaks SMTP (nodemailer) — nothing changes in code; the transport is `.env` +
DNS.

## 1. Prerequisites

- A Resend account (free tier: **100 emails/day**, 3,000/month).
- Control of the **domain** you want to send from — either `washodo.tv` itself
  or a subdomain like `send.washodo.tv` (recommended: keeps your root-domain
  SPF clean and gives Resend its own reputation space).

## 2. Add & verify your domain in Resend

1. Resend → **Domains** → **Add Domain**, enter `washodo.tv` (or
   `send.washodo.tv`).
2. Resend shows three DNS records to add at your DNS provider:
   - **SPF** — a `TXT` record containing `v=spf1 include:amazonses.com ~all`
     (Resend presents the exact values; copy them verbatim).
   - **DKIM** — one or more `TXT` records (Resend gives the selector names).
   - **DMARC** — optional but recommended: a `TXT` at `_dmarc.<domain>` like
     `v=DMARC1; p=quarantine; rua=mailto:dmarc@washodo.tv`.
3. Click **Verify**. Sending appears when DNS propagates (usually minutes, can
   be an hour or two).
4. Set the **From address** in `.env` to a mailbox on the verified domain
   (the default `no-reply@washodo.tv` is fine once `washodo.tv` is verified).

> If you verify a subdomain (`send.…`), the default `EMAIL_FROM` must become
> `Washodo Friends <no-reply@send.washodo.tv>`.

## 3. Create an API key

1. Resend → **API Keys** → **Create API Key**.
2. Copy the value (shown once).
3. Put it in `.env` — the password is a **secret and always stays here**:

   ```dotenv
   SMTP_PASS=re_your_resend_api_key_here    # ← your real key (required)
   ```

4. Open **Warden → System → Email & billing** and set the non-secret fields
   there (saved to the database — no restart needed):

   - **SMTP host**: `smtp.resend.com`
   - **Port**: `587`
   - **SMTP user**: `resend`
   - **From**: `Washodo Friends <no-reply@washodo.tv>` (or `…@send.washodo.tv` if you verified that subdomain)
   - **Daily email cap**: `100` (free tier; this is what the budget card monitors)

The SMTP user is always the literal string `resend`; the password is the API
key. Port 587 uses STARTTLS (the app picks that up automatically). The old
`SMTP_HOST`/`SMTP_PORT`/`SMTP_USER`/`EMAIL_FROM`/`EMAIL_DAILY_CAP` env vars
still work as **legacy fallbacks** — the panel settings (DB row) win when set.

## 4. Verify it works

1. Open **Warden → System → Email & billing → Send test email**.
2. The pill under "Email & billing" should read **SMTP configured**.
3. Check the recipient's inbox *and* Resend → **Logs** for the send event.

## 5. Stay inside the free tier

The free tier is **100 emails/day, 3,000/month** (per recipient counts as one).
Watch it on **Warden → System → Email budget**, which shows today's sends vs.
the cap (`EMAIL_DAILY_CAP`, default 100), a per-email-kind breakdown, and the
most recent sends. The card only monitors — it never blocks sending.

Resend stops accepting mail past the day's cap (HTTP `429 daily_quota_exceeded`
/ SMTP rejection) — the app logs the failure. When you're routinely near the
cap, raise `EMAIL_DAILY_CAP` to your paid-tier limit, upgrade Resend, or enable
the batching/rollup work designed for this app. Sending from the free tier is
fine for a friends-community volume of verification + digests.

## 6. Notes on deliverability

- Deliverability is mostly DNS + content, not the provider: SPF **and** DKIM
  **and** DMARC (`p=quarantine`) are the part that matters. A missing DMARC
  policy is the classic reason automated mail lands in spam.
- Never send from an unverified domain — Resend will refuse, and impersonating
  `friends.washodo.tv` would poison the domain's reputation.
- Emails now optionally carry **Umami tracking pixels** per email kind
  (Warden → Umami), so open rates are visible in Resend **and** in Umami.
