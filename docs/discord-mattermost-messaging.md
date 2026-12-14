# Discord & Mattermost messaging best practices

> How we send chat messages that people actually read: use **embeds (Discord)** and
> **attachments (Mattermost)** to turn a wall of text into a scannable card, and keep
> the conventions below so every alert looks like it came from the same bot.

Applies to: the Discord bot-runner (`src/services/discord/bot-runner.ts`), the Mattermost
notifier (`src/services/mattermost.notifier.ts`), the chat-intelligence pipeline
(moderation / error / test alerts), broadcasts, and the YouTube digest.
**Twitch chat is excluded** — Twitch has no embeds; it stays plain text (see AGENTS.md).

---

## 1. The rules in one breath

1. **Plain text for tiny asides, a card for anything with 2+ facts.**
2. One card = one message: a short envelope line, a title, a labeled summary,
   `fields` for the details, one color that says what it is.
3. Color means severity → use the semantic map (below), never a random color.
4. Put URLs in fields/links, never naked wall-of-text URLs.
5. Respect the length limits; keep the envelope under 4 lines.
6. Keep the env tag (`[DEV]`/`[STAGING]`) on the top text, **outside** the card title.
7. Never `await` analytics in the card path; alerts are throttled + fire-and-forget.

---

## 2. Plain text vs a card

Use **plain text** when the message is one line or a single sentence that is the whole
point (“Re-authorize the Twitch chatbot”, the collab-check yes/no reply).

Use a **card (embed/attachment)** when the message has ≥2 of:

- a *subject* (who/what) and a *state* (went live / failed / flagged),
- somewhere to click (watch link, digest item, review page),
- secondary facts (title, views, counts, server, channel).

> The moderation alert is the model to copy:
> `Title: Moderation flags` · `color: red` · `text: #channelA (3), #channelB (1)` —
> with the pointer to `/warden/moderation` in the envelope, not crammed into fields.

---

## 3. Anatomy of a good card

```
[envelope] 1 short line of plain text (env prefix lives here)

┌ title ..................................... ← what happened, ≤ 4 words
│
│ text ...................................... ← the one sentence that explains it
│
│ field │ Title      │ Live now              │
│ field │ Link       │ Watch on Twitch       │   ← one fact per field
│ field │ Streamer   │ @someone              │
│
│ ◀ color .................................... ← the side bar says the severity
└
```

- **Title:** the subject + state, short. No emoji spam; one leading emoji max.
- **Text:** the summary sentence (keep ≤ 280 chars; the rest goes to fields).
- **Fields:** one fact each, `title` = label, `value` = the fact (or a link). 3–5 fields;
  “short” fields only when they genuinely sit on one line (name + value both tiny).
- **Color:** severity (section 4).
- **Envelope:** the `message` above the card — env prefix + one line. Do **not** duplicate
  the card content in the envelope (the card is the content).

---

## 4. Semantic color map

| Color | Hex | Meaning | Used by |
|---|---|---|---|
| Red | `#dc2626` | live alert / go-live, error, outage | live alerts, error alerts, moderation flags |
| Amber | `#d97706` | warning / still-alive / needs attention | still-live recap, paused states |
| Green | `#16a34a` | success / recovered / healthy | test alert ok, “LLM configured” |
| Blue | `#38bdf8` | informational / digest / status | YouTube digest, system notices |
| Purple | `#a970ff` | community / brand / announcements | community broadcasts (Washodo purple) |
| Teal | `#0d9488` | secondary/system | diagnostics (send test alert) |

Use the constants, never raw hex at the call site: Discord green is `0x16a34a`,
Mattermost strings come from `mmColor(...)`.

---

## 5. Limits (they bite)

**Discord embeds** (discord.js → bot-runner `/send`):
- title ≤ 256 · description ≤ 4096 · **25 fields max** · field name ≤ 256 · field value ≤ 1024
- footer ≤ 2048 · one thumbnail + one image · total payload soft-limit 6000 chars
- Bot-runner `/send` maps the full anatomy: `{ color, title, description, url, thumbnail,
  image:{url}, author:{name,iconURL}, footer:{text,iconURL}, fields:[{name,value,inline}] }`
  (values are sliced to the caps above) — one choke point, no per-caller embed code.

**Mattermost attachments** (props.attachments, via `postRaw`):
- the top `message` is capped at **4000** (notifier slices it)
- keep each attachment `text` ≤ ~3800; use multiple attachments sparingly
- use the builders in `src/utils/mattermostAttachments.ts` — never hand-roll the payload:
  - `mmAttachments({ title, text, color, fields })` → the `props.attachments` array
  - `mmField(label, value, short?)`, `mmColor('red' | 'amber' | …)`, `mmShortTitle(text)`

**Both:** a card is not the place for a 500-line log. If the message is bigger than one
card, link to the page (Chat LLM recaps, /warden/moderation, the digest) instead.

---

## 6. Worked examples

```ts
// Mattermost (from the notifier / pipeline)
import { mmAttachments, mmColor, mmField } from '../utils/mattermostAttachments';

await notifier.postToAction('moderation', `${getEnvPrefix()}⚠️ 2 channels flagged`, mmAttachments({
    color: mmColor('red'),
    title: 'Moderation flags',
    text: '#channelA (3), #channelB (1)',
    fields: [
        mmField('Review', '/warden/moderation', false),
        mmField('Match', `${now.toISOString()}`, true),
    ],
}));
```

```ts
// Discord (via bot-runner /send — the runner turns this into an embed)
await axios.post(`${DISCORD_BOT_URL}/send`, {
    token, channelId,
    embed: {
        color: 0xdc2626,                 // red = live/error (semantic map)
        title: `${streamer} is now LIVE!`,
        description: 'Streamer went live — come hang out.',
        thumbnail: streamer.thumbnail_url,
    },
});
```

---

## 7. Conventions that apply here (from AGENTS.md, abbreviated)

- **Env tagging:** every outgoing notification is prefixed `[DEV]`/`[STAGING]` when not
  production — always on the top envelope line, **never** inside the card title.
- **Resilience:** 10s timeouts, exponential backoff, no unbounded `Promise.all`; alert
  posting is fire-and-forget (`.catch`) — an unreachable Mattermost server must never
  block the thing that produced the alert.
- **Throttling:** errors + moderation alerts are throttled/deduped (see
  `ErrorReporter`/`ChatIntelligence`) — don't add new per-message alert paths that skip
  the throttle.
- **One message = one purpose.** Separating “went live” from “still live” from “digest”
  happens through action channels (`live`, `youtube`, `moderation`, `errors`), not by
  stuffing everything into one card.
- **Never make a spam link clickable.** Chat quotes in moderation cards (single flags
  *and* spam-batch cards) run through `mmEscapeLinks` — URLs render as inline code
  (`` `https://…` ``), never as auto-linked hyperlinks a reviewer could fat-finger.
  The same raw text stays intact in SQLite + the warden UI.
- **Twitch stays plain text** — never send embeds/attachments syntax into Twitch chat.

---

## 8. Review checklist before you ship a new message

- [ ] ≥ 2 facts → used a card (embed / attachment), else plain text
- [ ] color came from the semantic map
- [ ] env prefix on the envelope, not the title
- [ ] fields: one fact each, ≤ 5, links in values
- [ ] under the platform length limits
- [ ] goes through the shared builders / the bot-runner single choke point
- [ ] fire-and-forget + throttled (no new unthrottled alert path)
- [ ] **Mattermost command hints** (Mattermost only): every command a user should
      type is written as `@wardbot !cmd` (mention included — the outgoing webhook
      needs the bot addressed), and card actions (`!safe` / `!dismiss` / `!review` /
      `!rescan` / `!retry`) are mentioned **only in the card's thread reply**, never
      on the main card. The `!help` menu gets the mention automatically via
      `botMention('mattermost')` in `command.responder.ts`.
