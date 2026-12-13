# Moderation: Notable Chats vs Flags, cleaner thread replies, deep links

Goal: rework the chat-recap moderation cards + queue so that
1. the act-in-thread commands move **out of the main Mattermost message** into a
   terse thread reply,
2. non-violation items are presented as **✨ Notable Chat** (positive wording +
   color) instead of `🛡️ Flag #N — #channel`,
3. cards link **deep** to a per-flag detail page (`/warden/moderation/flag/:id`)
   where the flagged chat message can be managed instead of the generic
   `/warden/moderation`,
4. the Moderation page is split into two clearly separated, independently
   sortable/filterable sections: **🚩 Flags** and **✨ Noteworthy Chats**.

Decisions (confirmed with crew): cards say **Notable Chat**; the page section is
headed **Noteworthy Chats**; the notable thread title mirrors the flag one
(`Notable internals — #N`); the detail page shows the **surrounding chat
context** (±5 messages) pulled from `chat_messages`.

## Context / what exists today

- **Single posting path**: `ChatIntelligenceService.postFlagCard()` in
  `src/services/chat.intelligence.ts` (~L481) posts every flag to the MM
  'moderation' action, threaded via `notifier.postToActionThreaded(...)`.
  - Main message: `🛡️ Flag #N — #channel` (env-prefixed); attachment text ends
    with a code block containing `MGMT_FOOTER_FLAG` (the `@wardbot !safe /
    !dismiss / !review / !rescan` instructions) — L476/493.
  - Thread reply: `Flag internals — #N` + the same commands italicized — L507.
  - Color: red if `rule_violation` else blue — L485.
  - Links: a single generic `mmField('Queue', BASE_URL/warden/moderation)` — L500.
- **Data already supports the split**: `chat_flags.rule_violation` stores 0/1.
  Existing columns: `verdict` (pending|review|verified|dismissed),
  `second_opinion`, `review_reason/reviewed_by/reviewed_at`, `mm_post` (thread
  pointer). `chat_messages.msg_id` is the PK, indexed on `(channel, rowid)`.
- **Moderation page**: `views/admin/moderation.ejs` renders ONE flat list,
  filtered only by `verdict` (`src/routes/warden.routes.ts` L737).
  `listFlags()` in `src/repositories/llmRepository.ts` supports only
  `limit/channel/verdict`.
- **Reusable APIs**: verdict update `POST /api/admin/llm/flags/:id/verdict`;
  per-channel re-scan `POST /api/admin/llm/analysis/:channel`.

## 1. Rework the flag / notable card + thread (`src/services/chat.intelligence.ts`)

- **Main message**: drop the `MGMT_FOOTER_FLAG` code block from the attachment
  text. Kind-aware header + color:
  - violation (`rule_violation = 1`): `🛡️ Flag #N — #channel`, red `#dc2626`
    (unchanged behavior).
  - notable (`rule_violation = 0`): `✨ Notable Chat #N — #channel`, green
    `#16a34a`; description phrased positively ("notable moment in chat — no rule
    violation"), not as a flag.
- **Thread reply** (both kinds): `Flag internals — #N` / `Notable internals —
  #N` (the latter when `rule_violation = 0`), followed by
  `_(reply in this thread with !safe / !dismiss / !review / !rescan)_`.
- **Fields**: replace the `Queue` field with
  `Manage → {BASE_URL}/warden/moderation/flag/{id}`; keep a secondary `Queue`
  back-link field.
- Remove the now-unused `MGMT_FOOTER_FLAG` constant. The recap card keeps its own
  `MGMT_FOOTER_RECAP` footer unchanged (out of scope).
- `updateFlagVerdict()` (~L555): make the in-thread verdict line kind-aware —
  `✅ Flag #N marked …` vs `✨ Notable #N marked …`.

## 2. Deep-link detail view (per-flag management page)

### 2a. Repository (`src/repositories/llmRepository.ts`, backward-compatible)
- Extend `listFlags(opts)` with:
  - `kind: 'flags' | 'notable'` → `rule_violation = 1` / `rule_violation = 0`;
  - `sort` whitelist (no user SQL): `newest` (default, `id DESC`), `oldest`
    (`id ASC`), `confidence` (`confidence DESC`), `channel` (`channel COLLATE
    NOCASE ASC`);
  - `search` → `(username LIKE ? OR message LIKE ? OR category LIKE ?)`.
- Add `chatContextAround(channel, msgId, radius = 5)`: find the row in
  `chat_messages` by `msg_id`, select the ±`radius` neighbours by `rowid` (uses
  the existing `(channel, rowid)` index), oldest→newest. Return `[]` + a hint
  when the message aged out of the 30-day window (or `msg_id` is null) — the
  detail page hides the block in that case.

### 2b. Route (`src/routes/warden.routes.ts`)
- `GET /warden/moderation/flag/:id` (requireAuth): `llmRepo.getFlag(id)`; 404
  when missing (render a 404/not-found state); pass the flag + `chatContextAround`
  result to the template.

### 2c. View (`views/admin/flag-detail.ejs`, new)
- `data-loaded="true" data-route="warden-moderation-flag"` (+ add to the
  visual-loop route map in `src/server.ts`).
- Header: kind-aware title (`🛡️ Flag #N` / `✨ Notable Chat #N`) · `#channel` ·
  `@username` · verdict pill · back link to `/warden/moderation`.
- Meta grid: channel, user id, msg id, created_at (`data-utc` localized),
  category, confidence, verdict, reviewed by/at/reason (when set).
- Message quote, evidence, why (reason), verifier `second_opinion` block.
- **Surrounding chat context** block: chronological neighbour messages with the
  flagged line highlighted; hidden when unavailable.
- Management: verdict form reusing `POST /api/admin/llm/flags/:id/verdict`
  (`data-form`, redirects back to the same detail page); "Re-scan channel"
  button (`POST /api/admin/llm/analysis/:channel`).

## 3. Two-section Moderation page (`views/admin/moderation.ejs` + route)

- **Route** reads per-section filter params and renders both lists in one pass:
  - Flags card: `fv` (verdict) · `fs` (sort) · `fch` (channel) · `fq` (search)
  - Noteworthy card: `nv` · `ns` · `nch` · `nq`
  - defaults: `pending`, `newest`, all channels, no search.
- **Page** becomes two clearly separated cards:
  - **🚩 Flags** — `rule_violation = 1`, red accent, existing "rule violation"
    pill.
  - **✨ Noteworthy Chats** — `rule_violation = 0`, green accent, positive copy
    (empty state: "no noteworthy chats" rather than "no flags").
  - Each card has its own filter bar: verdict `<select>`, channel `<select>`
    (from the existing `distinctChannels()` helper), sort `<select>`, search
    `<input>`, plus a Reset link; wraps on narrow screens (no horizontal scroll).
  - Each row keeps the inline verdict form (redirect preserves that section's
    filters) and gains an **Open → `/warden/moderation/flag/{id}`** link.
- Update the page-header description to explain the two kinds and the deep links.

## 4. Consistency polish

- `src/services/interactive.receiver.ts` (~L291): make the verdict reply
  kind-aware (`✅ Flag #N …` vs `✨ Notable #N …`) by loading the flag row.
- `views/admin/mattermost.ejs` (~L89): update the "Moderation & recaps" channel
  description — two kinds of cards, in-thread commands, deep link to
  `/warden/moderation/flag/…`.

## 5. Tests & verification

- Add/extend tests:
  - `tests/llmRepository.test.ts`: `listFlags` `kind`/`sort`/`search`;
    `chatContextAround` neighbours + miss case.
  - `tests/clipCrawlAndFrames.test.ts`: notable-card wording + mirror-thread
    reply in `updateFlagVerdict`.
- Run `npm run lint` → `npm run build` → `npm test` (suite must stay green).
- Dev check via `npm run dev:pm2` (chat-intelligence changes live under `src/`):
  trigger an analysis run, confirm the card has no command footer, the thread
  reply reads `Flag internals — #N / (reply in this thread with !safe / !dismiss
  / !review / !rescan)`, notable items render `✨ Notable Chat` in green, and the
  `Manage` field deep-links to the detail page where the verdict form + chat
  context work.
- Visual loop: `/warden/moderation` (both sections + filter states) and
  `/warden/moderation/flag/:id` (desktop + mobile), vision pass over the
  `*-viewport.png`/`-1024.png` copies per `visual-loop/README.md`.
