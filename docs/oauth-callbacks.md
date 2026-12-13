# OAuth callback URLs

Every redirect URI this app needs registered in a provider developer console,
in one place. The **single source of truth in code** is
`src/config/oauth-callbacks.ts` — the Warden page **🔐 OAuth Callbacks**
(`/warden/oauth-callbacks`) renders the same list with click-to-copy buttons.
Keep this doc in sync with that file.

Every URI is `BASE_URL + path`. `BASE_URL` must be the instance's **public
https:// URL** (production: `https://friends.washodo.tv`), and the value you
register in a console must match it **exactly** — scheme, host, path,
case-sensitive. If `BASE_URL` changes, re-register the affected URIs.

The Warden page also carries the **Account sign-in (OAuth)** card (moved from
`/warden/system`): per-provider configured status + a live self-test button for
the provider consoles.

| Env | Resolves to |
|---|---|
| `BASE_URL` | `https://friends.washodo.tv` |

---

## Twitch

Console: **Twitch Developer Console** → dev.twitch.tv/console/apps → your app →
**OAuth → Redirect URLs**.

All Twitch callbacks go in the **same application**, because every Twitch flow
uses the same `TWITCH_CLIENT_ID` / `TWITCH_CLIENT_SECRET`.

| Flow | Redirect URI to register | Scopes | Where the flow starts |
|---|---|---|---|
| Twitch chatbot | `https://friends.washodo.tv/api/twitch/callback` | `chat:read chat:edit user:read:moderated_channels` | Warden → Bot |
| Clip downloads | `https://friends.washodo.tv/api/twitch/clips-callback` | `clips:edit` | Warden → Clips → “connect one now” |
| Sign-in / link (member accounts) | `https://friends.washodo.tv/api/auth/oauth/twitch/callback` | `openid user:read:email` | Login / Account pages |

Copy-paste block (one per line):

```
https://friends.washodo.tv/api/twitch/callback
https://friends.washodo.tv/api/twitch/clips-callback
https://friends.washodo.tv/api/auth/oauth/twitch/callback
```

Notes:

- The chatbot and clip-download accounts are separate Twitch **users** but share
  the same Twitch **application** (client id). Registering all three URIs under
  that one app is all the console needs.
- With the localhost default (`BASE_URL` unset) the URIs are
  `http://localhost:3000/...` — fine for local OAuth testing only; register the
  public `https://` values for real use.

---

## Discord / Google (coming next)

Discord and Google callbacks exist in the app already (`/api/discord/callback` —
Discord guild setup, and `/api/auth/oauth/{discord,google}/callback` — sign-in).
They'll be added to `src/config/oauth-callbacks.ts`, this doc, and the Warden
page as part of the same single-list structure.
