# Feed ("For You") — implementation record

_Status: shipped (2026-12-04). Plan → this doc while in Plan mode; implemented in Build mode._

## What was decided
- **Pure community feed** — no accounts, no per-user personalization. "For You" = curated timeline of all tracked streamer activity + a **Live now** strip + filter chips.
- Tracked activity (v1): **Twitch** go-live / go-offline, **YouTube** new uploads (videos/shorts) and lives, **milestones** (Twitch followers / YouTube subs crossing round numbers).
- Explicitly **not** in v1: Discord/Mattermost chat logs (server-specific, privacy), announcements (broadcasts, not streamer activity).

## Storage
New SQLite table `feed_events` (created by `src/feedRepository.ts`):

```sql
CREATE TABLE IF NOT EXISTS feed_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,          -- twitch_live | twitch_offline | youtube_live | youtube_upload | milestone
    actor TEXT NOT NULL,         -- streamer username (lowercased)
    payload TEXT NOT NULL,       -- JSON (type-specific fields)
    occurred_at TEXT NOT NULL,   -- ISO 8601 event time
    dedup_key TEXT NOT NULL,     -- natural idempotency key
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (type, actor, dedup_key)
);
```

- **Idempotency**: `INSERT OR IGNORE` + unique key. Dedup keys: Twitch `stream.id` (live), `live_since` (offline), YouTube `video_id`, milestone `source:rung`.
- **Retention**: prunes to newest 2,000 rows on insert (mirrors log tables).
- **Milestone ladder**: 100/250/500/1k/2.5k/5k/10k/25k/50k/100k; records the highest rung ≤ current count that hasn't been recorded yet (`highestMilestone`).
- Live start times are derived from the **feed itself** (`getLatestEvent(actor, 'twitch_live')`) — the legacy `streamer_status.live_since` column is no longer written by the current pipeline.

## Wiring
- `FeedRepository` created in `bootstrap` (`src/index.ts`), attached to the app as `this.feedRepo`.
- `runCheck`: records `twitch_live` (go-live, dedup `stream.id`) and `twitch_offline` (dedup live_since; computes duration from the recorded go-live event). Fire-and-forget with `.catch` — feed writes never break the status check/notification pipeline.
- `YouTubeNotificationService`: new optional `feedRepo` ctor param; `checkChannel` records `youtube_live`/`youtube_upload` (dedup `video_id`) for both the immediate-live and digest-candidate paths.
- `MetricsCollector`: new optional `feedRepo` ctor param; records milestones after Twitch follower / YouTube subscriber collection.

## API / pages
- `GET /feed` — server-rendered `views/feed.ejs` (light rice-paper theme), handshake `data-loaded="true" data-route="feed"`, `activeNav: 'feed'` highlights the header link.
- `GET /api/feed?limit=&before=&type=&actor=` — cursor-paginated JSON (`{ items, nextBefore }`); items pre-shaped with `relative`, `day`, `displayName`, `profilePic`, `thumb`.
- Public bypass: `'/feed'` added to `PUBLIC_ROUTES`, `'/api/feed'` to `PUBLIC_PREFIXES`.
- Header: `views/partials/header.ejs` gains a **Feed** link; both links respect `activeNav` (guarded with `typeof` for templates that include the partial without locals).

## UI
- **Live now strip**: horizontal scroll of currently-live streamers (avatar + pulsing dot, name, title) → links to profile.
- **Timeline**: day-grouped cards ("Today / Yesterday / date"), each card = avatar → profile, actor name, event badge (LIVE / VIDEO / SHORT / MILESTONE / ENDED), relative time, type-specific body (Twitch thumb + title + game + viewers; YouTube thumb + title + views; milestone one-liner; ended + duration).
- **Filter chips**: All / Live / Videos / Milestones (server-tied; `?type=` deep link).
- **Load more**: cursor pagination; button disabled when no older page.
- **Auto-refresh**: `public/js/feed.js` polls `/api/feed` every 60s and prepends new items (deduped by event id) into the correct day group; silent failure on network error.
- CSS appended to `public/css/style.css` (`.feed-*` classes, theme tokens).

## Tests
- `tests/feedRepository.test.ts`: milestone ladder, dedup idempotency, empty-actor/key guards, cursor pagination, type/actor filters, limit cap, retention pruning.
- `tests/youtube.notification.service.test.ts`: +4 cases — `youtube_upload` event for digest candidates, `youtube_live` for immediate-live and "all"-channel lives, and no feed wiring → existing behavior intact.
- `tests/views.render.test.ts`: +`feed.ejs` render smoke test (route handshake, live strip, cards, milestones, feed.js include).
- Full suite green (135/135), `npm run lint` and `npm run build` clean.

## Future (deferred)
- Accounts/auth → true per-user "For You", follows, read/unread.
- Twitch clips & VODs as feed items; announcements/community sections; expanded per-event interactions.

## Iteration 2 — moderation + milestone baseline + filter fixes (same day)
- **Admin moderation** (`/warden/feed`, `views/admin/feed.ejs` + `src/routes/warden.routes.ts`):
  - `GET /warden/feed` — paginated table (newest 100/page, `?before=` cursor) of ALL events incl. hidden; stats cards (total / visible / hidden); dual-zone timestamps; `hasBefore`/`currentUrl` locals so delete/hide actions reload back to the same page position.
  - `GET /api/admin/feed`, `POST /api/admin/feed/:id/hide`, `DELETE /api/admin/feed/:id`, `POST /api/admin/feed/clear` (all behind the `warden_auth` cookie guard).
  - Nav item under Streamers & Notifications; `warden-feed` added to the visual-loop `WARDEN_ROUTES`.
- **Hidden flag**: `feed_events.hidden` (0/1, migrated via ALTER). `getFeed` excludes hidden by default (`hidden = 0`); admin passes `includeHidden: true` so hidden rows can be un-hidden. Hide toggle = the standard admin `.switch` (`data-change-action`), delete = `btn-danger` + `data-confirm`.
- **Milestone baseline** (fixes "10+ milestones on first activation"): new `feed_milestone_state` table `(actor, source, last_rung)`. The FIRST observation of an actor+source silently records the current highest rung and emits NOTHING; milestones are only emitted when a later count CROSSES a higher rung. Historic follower/subscriber counts can never flood the feed on activation, and clearing/deleting milestone events does not re-trigger them (baselines persist). Dedup key stays `source:rung`.
- **Filter fixes** (`/feed` + `public/js/feed.js`):
  - The `/feed` page now renders `?type=` server-side (`activeFilter`), so deep links load pre-filtered instead of flashing the full feed; `feed.js` no longer re-fetches on load (it just syncs `state.type` + the active chip from the URL).
  - Chip semantics: **Live** = `twitch_live,youtube_live` (no more "Ended stream" cards under "Live"); **Videos** = `youtube_upload`; **Milestones** = `milestone`; ended streams appear only under **All**.
- Tests: milestone baseline cases (historic-count silence, sub-rung baseline, source independence), limit cap 200, `admin/feed.ejs` render test. Suite is 138/138, lint + build clean.

## Iteration 3 — admin docs, avatar fix, refresh, admin posts (same day)
- **"What's tracked" documentation** on `/warden/feed`: a plain-text card explaining every event type in the feed (Live / Ended / Video / Short / Milestone / Note), where events come from (Twitch 5-min poll, YouTube 30-min scan, hourly metrics), dedup keys, the 2,000-event retention cap, milestone-baseline semantics, and what Hide vs Delete do — per the repo's "documentation in the UI, not tooltips" convention.
- **Avatar fix (filter regression)**: client-side re-renders (`feed.js`) lost real avatars after filtering because the JSON API only carries the avatar embedded in twitch_live payloads. The `/feed` page now embeds the full actor→avatar map (`window.FEED_AVATARS`, `</script>`-safe) built from the Twitch users lookup; `feed.js` falls back to it (then dicebear) per card.
- **Refresh button** on `/warden/feed`: `⟳ Refresh` reloads the current page (preserves `?before=` pagination).
- **Admin posts**: new `admin_post` event type (`📣 Note`). `POST /api/admin/feed/post` validates required text (≤1,000 chars) + optional `http(s)` URL, records as a normal feed event (dedup key `post:<ts>:<rand>`) so it gets the full moderation treatment (hide/delete/pagination) like anything else. Public cards render as a magenta-accented "NOTE" card (📣 avatar, `Washodo Ward` byline, pre-wrap text, optional "Open link"). No notifications are sent for posts (feed-only, v1).
- Tests: repository admin_post record/filter case; public feed.ejs renders a post card + `FEED_AVATARS` embed; admin/feed.ejs asserts tracked-docs, post form (`name="text"`/`name="url"`), and refresh. Suite 139/139, lint + build clean.

## Iteration 4 — admin post link previews + @mentions (same day)
- **Link previews on admin posts**: `POST /api/admin/feed/post` now fetches OG/title/desc/icon metadata via `fetchLinkMetadata` (new optional `timeoutMs` param; posts use a 5s bound, isolated so a slow/unreachable target never blocks posting). The payload stores `meta`; post cards render it as the same `social-link-card` preview used by streamer profile links (icon + title + description + host), falling back to the plain "Open link ↗" button when metadata can't be fetched.
- **@mentions**: new `src/utils/feedText.ts` — `escapeHtml`, `extractMentions`, `linkifyMentions`. The post route extracts `@username` tokens, keeps only ones matching **tracked streamers**, and stores the validated list in the payload (`mentions`). Rendering (SSR via `decorateFeedItem.textHtml`, and the client via `/api/feed`) escapes the whole text first, then links each validated mention to `/streamer/:username` — a negative lookbehind keeps emails like `a@somewatson.com` unlinked, and unvalidated mentions stay plain text. No HTML injection is possible (usernames are `[a-z0-9_]`, everything else escaped).
- **Mentions autocomplete**: the post form textarea (`#feed-post-text`) gets `@`-triggered picker in `admin.js` (`initMentionsPicker`) backed by `window.FEED_STREAMERS` (active tracked streamers embedded by the `/warden/feed` route). Click, or ArrowUp/Down + Enter/Tab inserts `@username `; Esc closes. The form shows a plain-text tip: "type @ to mention a streamer."
- Tests: new `tests/feedText.test.ts` (extract/linkify/escape incl. email no-false-positive + injection safety); feed render test asserts a mention link + preview card; admin render test asserts the textarea id, tip, and `FEED_STREAMERS` embed. Suite 147/147, lint + build clean.

## Iteration 5 — autocomplete ordering fix + preview backfill (same day)
- **@-autocomplete not showing (fixed)**: `window.FEED_STREAMERS` was embedded *after* the admin footer, so `admin.js` (synchronous) loaded first and captured an empty list. Fix: the embed now runs **before** the footer, and `initMentionsPicker` additionally reads `window.FEED_STREAMERS` **lazily on every render** — the picker works regardless of script order.
- **Old posts without a preview**: they were never broken — a post with a URL but no `meta` renders the "Open link ↗" fallback. No need to delete. Added a **backfill**: `FeedRepository.getEventById` + `updateEventPayload` (merges a patch into the JSON payload) and `POST /api/admin/feed/:id/refresh` (re-fetches `fetchLinkMetadata` at a 5s bound for the post's URL and stores it). The moderation table shows a **🔎 Fetch preview** button on any admin post that has a URL but no metadata yet. Tests: `getEventById`/`updateEventPayload` (incl. payload-merge preserves sibling fields) and the Fetch-preview button render. Suite 148/148, lint + build clean.

## Iteration 6 — improvement batch (user-selected, same day)
- **New-items pill + live-now refresh**: the 60s auto-refresh no longer prepends cards silently — it buffers fresh events and shows an in-page "⬆ N new items — load" pill (`.feed-new-pill`); clicking renders them. `/api/feed?live=1` now also returns the current live-now strip, and `feed.js` refreshes it in place (creating/removing the section as people go on/offline).
- **Per-streamer feed filter**: avatars now link to `/feed?actor=<username>` (title "View X's activity"); `/feed` SSR honors `?actor=` (combined with `?type=`), shows a "Showing activity for @x — Clear" banner; `/api/feed` already filtered by actor, and `feed.js` passes `state.actor` through filters/load-more/refresh.
- **Pin + edit admin posts**: `feed_events.pinned` (migrated), `FeedRepository.setPinned`, `pinnedOnly` query, `POST /api/admin/feed/:id/pin`; pinned posts render in a "📌 Pinned" section above the timeline (visible-only; hidden pins stay hidden). `POST /api/admin/feed/:id/edit` re-validates text/URL, re-extracts mentions, re-fetches the preview (bounded; keeps old meta if unchanged URL fails); the moderation table gets Pin/Unpin + ✏️ inline edit rows (`initFeedPostEdit` in admin.js).
- **Broadcasts in the feed**: active `/warden/broadcasts` announcements render as a "📢 Community" strip under Live now (plain-text cards, escaped).
- **Umami tracking**: footer click handler now tracks feed interactions — Feed Watch Click (platform twitch/youtube), Feed Streamer Click, Feed Actor Filter, Feed Mention Click, Feed Live Strip Click, Feed Link Click — using the new `data-actor` on cards.
- **RSS**: `src/utils/feedRss.ts` (pure XML builder + RFC 822 date, unit-tested) and `GET /feed.xml` (public) mirroring the newest 20 events; "RSS" link added to the feed toolbar.
- Tests: repo pinned cases (default, pinnedOnly, toggle, hidden interplay), `feedRss.test.ts`, render tests updated (community strip, new-items pill, RSS link, pin/edit buttons, pinned pill). Suite 155/155, lint + build clean.
