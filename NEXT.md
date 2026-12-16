# NEXT — Where we are and what's next (write-up for resume)

_Saved 2026-12-03 (late). Pick up here tomorrow._

## 0. Do this first: push + deploy
We are several commits **ahead of `origin`** (push is blocked in the agent sandbox):
```bash
git push          # sync everything to origin
bash re.sh        # staging deploy (pull + docker compose up -d --build)
```
Then sanity-click staging: `/streamer/somewatson`, `/streamer/puddotv`, `/warden/system`.

### Staging env one-liner (from the data-loss investigation) — highest priority
In the staging `.env`:
```bash
DATABASE_PATH=./data/streamers.db    # MUST live on the mounted volume; /data is ephemeral
# and if host data/ ownership mismatches compose's ${UID}:${GID}:
sudo chown -R <UID>:<GID> data logs
```
Verify after deploy: Warden → System shows `…/app/data/streamers.db` + green; add a link, `docker compose up -d` (recreate, not just restart), confirm it persists.

## 1. Shipped and committed recently (feature recap)
- Link **previews** for Other Links: metadata (OG/title/desc + favicon), **og:image**-first card image, admin **↻ Refresh**; cached ≤24h in `streamer_links`.
- Profile **YouTube card**: channel header + **Subscribe** button (`?sub_confirmation=1`), **newest upload** (420px thumb, skips shorts **and lives**, only API-confirmed videos), **shorts shelf** = 5 tiles pulled from the channel's **`/shorts` tab** (heuristic ≤3min fallback), **view counts** on everything.
- Profile header: **pills only** (Twitch + YouTube) under the username; network **stats-bar removed** from profile.
- **Follow on Twitch** button next to Watch (deep link; true 1-click follow needs the Twitch embed/auth — documented).
- YouTube notification improvements: `YOUTUBE_CHECK_INTERVAL`, admin **⚡ Check now**, lives echoed to Twitch chat.
- Warden extras: **System DB health card** (writable vs mounted semantics), **YouTube API-key status** box, `check-env` script, visual-loop cleanup (stale scripts/docs deleted), stats-bar order (⋆ Twitch → YouTube → Discord).
- **Moderation: raid hype is no longer flagged as spam** — the chat-runner records every raid notice (tmi `raided` = `USERNOTICE msg-id=raid`) into `chat_raid_events`; spam-category flags whose message lands inside the configurable **raid-hype window** (default 5 min, `raid_hype_window_minutes` on `/warden/llm`) are dropped with a logged reason. New 🤖 Recent raids readout on `/warden/llm`; full contract in `docs/chat-moderation.md`.
- Twitch chat: **`gn` added as a goodnight alias** (shared bye rule — works on Twitch/Discord/Mattermost; whole-word anchored, tests added).

## 2. Suggested next items (ranked)

### Quality / tooling
1. **Unit tests** for the new logic (they lock behavior):
   - `link-metadata` parsing (quote-tolerant content, og:image resolution, cross-origin handling).
   - `getLatestVideoAndShorts` shorts/lives/skip logic with mocked axios (50-upload + tab fallback).
   - `check-env` basic cases.
2. **`npm run env:check` in the loop** (run on deploy or CI) so missing template keys surface early.
3. **Vision sign-off** on the finished profile/homepage using `*-viewport.png` shots (image cap ≤2048 → viewport only).
4. **Shorts source indicator** (optional): tiny "from /shorts tab" vs "±180s estimate" note on the profile for debugging.

### Product / UX
5. **YouTube per-channel controls**: reuse "Check now" per channel + show `last_notified_video_id`/last-check on the streamer-detail page (visibility like the API-key box).
6. **Subscribe/Follow CTAs on homepage cards** (mirror the profile buttons; cards already carry the icon row).
7. **Link preview extras**: show cached title/desc in the **admin** links table (so Refresh has feedback), and a `:last refreshed` column.
8. **`like_count`/`comment_count`** on newest upload/shorts (API has them; add to summaries) — cheap, nice.
9. **Metrics staleness on profile**: show "updated X ago" next to the pill/card numbers (the 157→1,349 confusion was cache-age).

### Stability / ops
10. **Deploy docs**: AGENTS/README already cover `DATABASE_PATH`; add `git push` to the deploy checklist (blocked in agent sandbox).
11. **Log storm guard**: the YouTube scan logs per channel; ensure throttled/summarized logs stay (AGENTS rule).
12. **Quota/latency watch**: `/shorts` tab scrape fetches ~1MB/page per channel per refresh (10-min TTL) — fine at this scale; revisit if channels grow.

## 3. Known open items
- Staging `.env` `DATABASE_PATH` change (see §0) — the recurring "data disappeared on deploy" cause.
- App/others: unaffected; all 16 suites / 70 tests green locally.
