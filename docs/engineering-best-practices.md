# Engineering best practices (learned from the Clips/Scribe/Moments work)

Condensed lessons from building the Scribe-clipper integration and the public
clip/moment features. These are practical, incident-backed rules — they apply to
any future external-worker integration, AI-generated content, or public UX work
in this repo.

## 1. Treat every external worker as a contract

- **Read before you delete.** The session's worst bug: `DELETE /v1/jobs/{id}`
  ran before `GET /v1/jobs/{id}/transcript` — Scribe's DELETE removes the
  job's local files, so the fetch always came back empty ("0 lines of speech"
  on audible audio). When you own a remote artifact, **consume it first, then
  garbage-collect**, and audit every delete path for a read-after-delete.
- **Don't fetch what the API says doesn't exist.** `transcribe:false` jobs
  have no transcript; reconciling them 404'd until we gated the fetch on the
  job result advertising one (`result.transcript` / a transcript-kind file).
  Ask the contract what it advertises, then fetch.
- **Spike the riskiest unknown on day one.** The Phase-0 spike (one real VOD
  download/cut) retired the biggest risk before any UI existed. Then make
  breakage *visible*: a nightly canary (a real 10s cut) + a status pill, so an
  upstream change is noticed within ~24h instead of on a user's request.
- **Ordered additive migrations.** In `init()`, ALTER new columns BEFORE
  creating indexes that reference them — an index on a not-yet-existing column
  fails before the ALTER can run, crash-looping every service that boots
  against an older DB (prod: `idx_internal_clips_public`).
- Verification habit: read the worker's API docs/contract as ground truth, and
  probe it (healthz, a tiny real job) rather than trusting assumptions.

## 2. Prompt discipline is a feature

- **Never feed prior output back in.** Re-captions that included the previous
  caption anchored on it ("too similar"). Fix: don't pass it (`differentFrom`
  is for *other clips in the stream*, not the same clip) and add an explicit
  RE-CAPTION MODE instruction to approach fresh.
- **State what the model must NOT infer.** Unknowns stay unknowns: no gendered
  pronouns for a streamer the model never met; no guessing names.
- **Ground ambiguity with data and an explicit rule.** Whisper transcribes the
  streamer *reading chat aloud* too. Give the model the transcript **and** the
  chat lines near that moment, and tell it: if a transcript line matches a chat
  message, that's reading-chat (credit the viewer); with no match, treat speech
  as unattributed (chat read aloud / Discord / game audio) rather than assuming
  the streamer said it.
- **Label output honestly and keep the label truthful.** "Hand reviewed" vs
  "AI generated"; a fresh AI re-caption resets the flag; "transcribed (0
  lines)" is distinct from "never transcribed".

## 3. UX parity = canonical patterns + shared primitives

- When a sibling surface exists (public clips page → moments page), **mirror
  its layout, its flow, and its JS**, don't invent a parallel pattern. Reusing
  one shared client (`clip-page.js` drives both pages via data-attributes)
  means parity can't drift.
- Establish a canonical implementation for common UI (the repo's whole-card
  multi-select picker is already formalized) and copy *that* structure.
- Watch the classics while mirroring: no interactive-elements-inside-
  interactive-elements (the nested `<a>` broke card navigation), and server-side
  templates must not call client-side helpers (an EJS page calling a `<script>`
  function as `fmtDur()` 500'd once real data existed).

## 4. Honest state machines and empty states

- Distinguish "feature broken" from "no data available" and say which:
  "no captured chat" is correct UI when capture simply didn't run for that
  window/channel — don't imply a bug.
- Expose state explicitly (pills, counts, "needs transcript / transcribed /
  quiet / public-ready" filters) so operators act on truth, not guesses.

## 5. Investigate with data before declaring a bug

- "Moments have no chat" was *the feature working*: ~11.8k captured messages
  existed, but the moments were cut from a stream that predated capture and a
  channel barely captured in dev. A 2-minute DB query (counts, min/max
  timestamps, runner `/status`) settled it.
- Validate on **real artifacts**, not just renders — the nested-link breakage
  and misattributed captions only surfaced when a real clip/moment was loaded.

## 6. Provenance and deep-links are UX

- Give every artifact a stable, shareable URL and cross-links: `${tv}/videos/<id>?t=…`
  to jump a VOD to the exact moment, streamer-profile links from every handle,
  and login CTAs that preserve the return path (`/login?next=<page>`).

---

**Checklist when touching these areas**

- [ ] Read-before-DELETE on remote artifacts; no fetch of what the API says isn't there
- [ ] Canary / status pill for any external dependency; fail-forward, never silent
- [ ] New SQLite columns: indexes referencing them are created AFTER the ALTERs
      (init must survive older DBs)
- [ ] Prompt: no prior-output anchoring; explicit "do not infer"; multi-source
      grounding; honest attribution
- [ ] Mirror the canonical sibling page (markup + shared JS), no nested
      interactive elements, no server-side calls of client helpers
- [ ] Truthful state: flags reset when the truth changes; empty states distinguish
      "no data" from "broken"
- [ ] Stable shareable URLs + profile cross-links + login return-paths
