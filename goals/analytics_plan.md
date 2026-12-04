# Analytics and Favicon Integration Plan

## 1. Umami Analytics Integration
**Objective:** Integrate Umami analytics to track website traffic.

### Tasks:
- [x] **Locate Base HTML:** Shared head partial at `views/partials/head.ejs` (used by `status.ejs`, `streamer-detail.ejs`, `message.ejs`, `discord-setup.ejs`) and `views/oauth-callback.ejs`.
- [x] **Inject Script:** The tracker script is injected in the `<head>` from the `umamiScriptUrl` local (default `https://beancounter.somewatson.com/script.js`) with `data-website-id`.
- [x] **Verify Integration:** The script loads in the browser and data is sent to the Umami dashboard. The website ID + script URL are centralized in `src/services/umami.service.ts` and shared with every render, so the browser tracker and server-side events can never drift apart.
- [x] **Event Tracking:** Client-side `umami.track()` calls in `views/partials/footer.ejs` (`Streamer Click`, `Watch Click`, `Link Click`, `Join Click`, `Discord Setup Click`) and `views/discord-setup.ejs` / `views/oauth-callback.ejs` (Discord auth funnel). Server-side events via `UmamiAnalytics.trackEvent()` for notifications and chat; all fire-and-forget with a bounded timeout.

### Notes (review findings, Dec 2026)
- Server-side events are attributed to honest page contexts (`/discord/notifications`, `/discord/broadcasts`, `/mattermost/chat`, `/discord/chat`) instead of faking `/admin`.
- The `Discord Chat` event only fires for bot-directed messages (prefix/mention) and reports the trigger word only — never full message content — matching the privacy guarantee on `/discord-setup`.
- Admin (Warden) pages use a separate head partial and intentionally do **not** load the public-site tracker.

## 2. Favicon Implementation
**Objective:** Set the website favicon to match washodo.tv.

### Tasks:
- [x] **Save Asset:** `public/favicon.png` served at `/favicon.png`; `/favicon.ico` redirects to it (browsers request `.ico` by default).
- [x] **Update HTML:** `<link rel="icon" type="image/png" href="/favicon.png">` in `views/partials/head.ejs`.
