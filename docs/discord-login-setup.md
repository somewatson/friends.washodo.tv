# Discord Login App Setup Guide

This guide explains how to set up the **Discord login app** — the OAuth2 application
that powers the *"Continue with Discord"* button on `/login` and `/signup`.

Read the "which app is which" section first: it is easy to confuse this with the
**main Discord bot app** (the bot that joins servers and posts alerts). They are
separate applications and serve different purposes.

---

## 🧭 Which app is which?

| | **Main Discord bot app** | **Discord login app** (this guide) |
| :--- | :--- | :--- |
| What it does | Joins servers, creates `#📯-ward-live` / `#📌-ward-digest` channels, posts live alerts & broadcasts (managed on Warden → `/warden/discord`) | Lets visitors sign in / create an account with *"Continue with Discord"* |
| Bot user | **Yes** — it has a Bot token (`DISCORD_BOT_TOKEN`, or per-guild tokens in the DB) | **No** — pure OAuth2, no bot user, no intents, nothing joins servers |
| Env keys | `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` (OAuth) + bot tokens | `DISCORD_LOGIN_CLIENT_ID` / `DISCORD_LOGIN_CLIENT_SECRET` |
| Where you manage it in the panel | Warden → **Discord** (`/warden/discord`) | Warden → **System** → *Account sign-in (OAuth)* card |
| Scopes it needs | `bot` + `applications.commands`, fine-grained permissions (`permissions=268528656`, no Administrator) on the invite | `identify` + `email` |

**Fallback:** if `DISCORD_LOGIN_CLIENT_ID/SECRET` are not set, the login flow silently
reuses the **main bot app's** credentials (`DISCORD_CLIENT_ID/SECRET`). That works, but
it couples the two features to one app — a dedicated login app is preferred so they can
be managed (and rotated) independently. The Warden System card shows **exactly which app
is in use** right now: look for the *"Which app signs users in?"* line on the Discord row
(💡 it shows a **fallback** pill when the main bot app is being reused).

---

## 🛠 Step 1: Create the application

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications).
2. Click **New Application** and name it (e.g. *"Washodo Ward — Sign in"*).
   Something that tells admins apart from the bot app at a glance.
3. You land on **General Information**. You do **not** need to create a Bot here —
   this app has no bot user.

> Reusing the *existing* bot app instead? Skip to Step 2 and use the same app's OAuth2
> tab — but a dedicated login app is recommended so sign-in and bot installs stay decoupled.

---

## 🔑 Step 2: OAuth2 configuration

In your application, open the **OAuth2** tab → **General**:

1. **Client Secret** — click *Reset Secret* if one isn't shown. Copy it now, you won't
   see it again.
   - ➜ this is your `DISCORD_LOGIN_CLIENT_SECRET`.
2. **Redirects** — click *Add Redirect* and paste **the callback URL shown in the admin
   panel** (Warden → System → *Account sign-in (OAuth)* → the Discord row, then *Copy
   callback URL*). It is always:
   ```
   https://your-public-base-url/api/auth/oauth/discord/callback
   ```
   The redirect must match your `BASE_URL` **exactly** — scheme, host, and **no trailing
   slash**. Do not confuse it with the bot's install callback (`/api/discord/callback`).
3. **Scopes** — for the *Default Authorization Link* (and to be explicit), select:
   - `identify` — username, avatar, id
   - `email` — email address + verified flag
   (The app's code requests these scopes itself on every authorize URL, so ticking them
   here is belt-and-braces rather than strictly required.)
4. Leave **Public Client** **OFF (unchecked)**. This is a confidential web app: the
   client secret is stored server-side in `.env` and is used for the token exchange. The
   *public client* mode is only for mobile/desktop apps that cannot keep a secret.
5. Click **Save Changes**.

---

## ⚙️ Step 3: Environment variables

Add to your `.env` (see `.env.example`):

| Variable | Source | Description |
| :--- | :--- | :--- |
| `DISCORD_LOGIN_CLIENT_ID` | General Information → Application ID | Public id of the login app |
| `DISCORD_LOGIN_CLIENT_SECRET` | OAuth2 → Client Secret | Private secret for the OAuth2 exchange |
| `BASE_URL` | Your server | Must match the registered redirect exactly |

```dotenv
DISCORD_LOGIN_CLIENT_ID=your_login_app_client_id_here
DISCORD_LOGIN_CLIENT_SECRET=your_login_app_client_secret_here
```

> 🚫 **Never** put `DISCORD_LOGIN_CLIENT_SECRET` in the frontend or in version control —
> it only ever lives in the gitignored `.env`.

OAuth keys are read from `.env` **at boot** — restart the app (or run
`npm run dev:pm2`'s reload) after changing them.

---

## ✅ Step 4: Verify

1. Open **Warden → System → Account sign-in (OAuth)**.
2. The Discord row shows the **app actually in use**:
   - 🟢 **dedicated login app** pill = using `DISCORD_LOGIN_CLIENT_ID/SECRET`.
   - 🟠 **fallback** pill = using the main bot app; set the `DISCORD_LOGIN_*` keys if you
     want a separate app.
3. Click **Test Discord** — it probes Discord's token endpoint with a deliberately-invalid
   code:
   - `invalid_grant` → credentials are accepted ✅ (the fake code was refused, as expected).
   - `invalid_client` / HTTP 401 → wrong client id/secret, or the app doesn't exist.
   - `redirect_uri_mismatch` → credentials OK but the redirect above isn't registered.
4. Finally, open `/login` in an incognito window and click **Continue with Discord**.

> **Email note:** the `email` scope returns an address only if the user's Discord account
> has a **verified email**; otherwise they still sign in, just without an email attached.
> Sign-in itself never requires email — it's only needed for email-based features.

---

## ❓ Troubleshooting

### `redirect_uri_mismatch` (or `invalid_oauth2_redirect_uri`)
The redirect registered in the Developer Portal does not byte-for-byte match the callback
the app redirects to. Check: exact `BASE_URL` (http vs https, no trailing slash), and that
you registered `/api/auth/oauth/discord/callback` — **not** the bot's `/api/discord/callback`.

### Login works but the System card still says "fallback"
`oauthProviders()` resolves the app purely from env state:
- Both `DISCORD_LOGIN_CLIENT_ID` **and** `DISCORD_LOGIN_CLIENT_SECRET` → dedicated app.
- Missing either one → falls back to the main bot app's credentials (per-field).

Set **both** keys and restart.

### "Continue with Discord" button is hidden entirely
The button only renders when a client id **and** secret resolve for the provider. If
neither the login keys nor `DISCORD_CLIENT_ID/SECRET` are set, the provider is hidden.
The same logic drives the `configured` pill in the System card.

### Users sign in but have no email
Their Discord account has no verified email, so the `email` scope returns nothing.
Nothing is misconfigured — the account is created without an email address.

### Rotating the secret
Click *Reset Secret* in the Portal, update `.env`, restart. The old redirect URI stays
valid; only the secret changes.
