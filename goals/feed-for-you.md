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
