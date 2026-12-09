# Search & LLM machine surface — sitemap, robots, JSON-LD, llms.txt, feed polish

Status: Proposed → Implemented. Decision: **allow ALL crawlers (incl. AI
indexers)**; scope **A (SEO core) + B (LLM/discovery)**.

## Why

The site already serves `feed.xml` (RSS 2.0 of the activity feed) and public
JSON endpoints (`/api/feed`, `/api/streamers`, `/api/status/*`), but had no
`sitemap.xml`, `robots.txt`, structured data (JSON-LD) or an AI-crawler
manifest — the interfaces search engines and LLM crawlers actually look for.

## Scope A — SEO core

1. **`/sitemap.xml`** — dynamic: public HTML pages (`/`, `/feed`, `/chat`,
   `/digest`, `/pricing`, `/about`, `/privacy`, `/terms`) + every active,
   visible `/streamer/:username`. Generated from the DB so it stays accurate;
   public allow-list; `application/xml`.
2. **`/robots.txt`** — `User-agent: * → Allow: /` for everyone (per decision),
   plus `Sitemap:` pointer; `text/plain`.
3. **JSON-LD**:
   - `/streamer/:username` → `Person` (name, profile image, `sameAs` Twitch +
     YouTube URLs) — the entity any language model would want to cite.
   - `/pricing` → `FAQPage` (the page's FAQ, rendered from the same data to
     avoid drift; search engines also show it as rich FAQ results).

## Scope B — LLM / discovery

4. **`/llms.txt`** — markdown manifest: summary + every public page + the
   public JSON endpoints with one-line descriptions (llmstxt.org convention).
5. **Feed polish** (`/feed.xml`):
   - `?actor=` / `?type=` filters (per-streamer subscriptions);
   - `media:thumbnail` + per-item `<category>` + channel `lastBuildDate`/`ttl`;
   - limit raised 20 → 30.

## Guardrails

- Public data only: `show_on_page && is_active` streamers; hidden feed events
  excluded (feed repo handles); **no** warden/account paths, no PII, no token
  URLs (thumbnails point at our own `/api/thumbnail` proxy).
- All builders are pure utilities (`src/utils/`) with unit tests; routes are
  read-only and isolated.

## Decision log

- LLM crawler policy: **allow all** (content is public; no blocking).
- Channel points stay off public marketing (separate, admin-applied) — not
  affected by this work.

## Builders & tests

- `src/utils/feedRss.ts` — media thumbnail + categories, `lastBuildDate`/`ttl`
  (extend existing `tests/feedRss.test.ts`).
- `src/utils/siteDiscovery.ts` — `buildSitemapXml`, `buildRobotsTxt`,
  `buildLlmsTxt` + `tests/siteDiscovery.test.ts`.
- Render tests updated: `streamer-detail.ejs` (JSON-LD), `pricing.ejs`
  (FAQ loop + JSON-LD).

## Non-goals (future, not built)

- Digest RSS (`/digest.xml`), terms-of-use "automated access" clause,
  JSON-LD beyond Person/FAQPage (e.g. `WebSite`/`ItemList` on `/` and `/feed`),
  `<enclosure>` media (Media-RSS thumbnails chosen instead — no length needed).

## Status

- [x] Goal doc
- [x] A1 sitemap · A2 robots · A3 JSON-LD
- [x] B4 llms.txt · B5 feed polish
- [x] Maintenance: sitemap/robots/llms extracted to `src/routes/machine.routes.ts`
  (server.ts shrinks toward the 1,000-line cap; remaining status/feed/streamer
  route extraction is a dedicated follow-up)
- [ ] (optional, later) C list above
