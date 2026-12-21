/* Shared combined-chat feed component — used by the public /chat page and the
   Warden admin chat viewer so they render identically. Owns: per-channel
   message cache, newest-at-bottom rendering, auto-follow scroll, a 7s live
   poll (pausable), client-side filter, and "load older" paging back through
   the 30-day window — all against /api/chat/messages. Pages supply the
   widgets via options and call refresh() when the channel set changes. */
(function () {
    'use strict';
    var POLL_MS = 7000;
    var LIMIT = 100;

    function apiUrl(chs, extra) {
        var q = new URLSearchParams();
        q.set('channels', chs.join(','));
        q.set('limit', String(extra.limit || LIMIT));
        if (extra.after) q.set('after', String(extra.after));
        if (extra.before) q.set('before', String(extra.before));
        return '/api/chat/messages?' + q.toString();
    }

    function rel(ts) {
        if (!ts) return '';
        var mins = Math.floor((Date.now() - Number(ts)) / 60000);
        if (mins < 1) return 'just now';
        if (mins < 60) return mins + 'm ago';
        var hrs = Math.floor(mins / 60);
        if (hrs < 24) return hrs + 'h ago';
        return Math.floor(hrs / 24) + 'd ago';
    }

    // Stable per-channel hue so each chat's "\u25CF #channel" chip keeps one
    // color: you can spot which chat a message came from without reading it.
    function channelHue(name) {
        var h = 0;
        var s = String(name || '');
        for (var i = 0; i < s.length; i++) h = ((h * 31) + s.charCodeAt(i)) >>> 0;
        return h % 360;
    }

    function escapes(s) {
        return String(s == null ? '' : s);
    }

    // Browser mirror of src/utils/twitchChat.ts buildEmoteOccurrences: parse a
    // stored emote tag { "<id>": ["0-4", ...] | [{start,end}, ...] } into
    // sorted, non-overlapping spans (with the chat's text code for alt/fallback).
    function emoteSpans(message, emotesJson) {
        var text = escapes(message);
        var out = [];
        if (!text || !emotesJson) return out;
        var parsed = null;
        try { parsed = JSON.parse(emotesJson); } catch (e) { return out; }
        if (!parsed || typeof parsed !== 'object') return out;
        var occ = [];
        Object.keys(parsed).forEach(function (id) {
            var ranges = parsed[id];
            if (!Array.isArray(ranges)) return;
            ranges.forEach(function (r) {
                var start = -1, end = -1;
                if (r && typeof r === 'object' && r.start !== undefined && r.end !== undefined) {
                    start = Number(r.start); end = Number(r.end);
                } else if (typeof r === 'string') {
                    var mm = String(r).match(/^(\d+)-(\d+)$/);
                    if (mm) { start = Number(mm[1]); end = Number(mm[2]); }
                }
                if (!isFinite(start) || !isFinite(end) || start < 0 || end < start) return;
                occ.push({ id: String(id), start: start, end: end });
            });
        });
        occ.sort(function (a, b) { return a.start - b.start || (a.end - b.end); });
        var covered = [];
        occ.forEach(function (o) {
            for (var i = 0; i < covered.length; i++) {
                if (o.start <= covered[i].end && o.end >= covered[i].start) return; // overlap — drop
            }
            var code = text.slice(o.start, o.end + 1);
            if (!code) return;
            covered.push({ start: o.start, end: o.end });
            out.push({ id: o.id, start: o.start, end: o.end, code: code });
        });
        return out;
    }

    // Browser mirror of parseBadgePills: { kind, label } pills for mod / vip /
    // sub (tier + months) / broadcaster. Never throws; unparseable → [].
    function chatBadgePills(badgesJson, badgeInfo) {
        var map = {};
        if (badgesJson) { try { var p = JSON.parse(badgesJson); if (p && typeof p === 'object') map = p; } catch (e) { /* tolerate */ } }
        var pills = [];
        function has(k) { return map[k] !== undefined && map[k] !== null && String(map[k]) !== '0' && String(map[k]) !== 'false' && String(map[k]) !== ''; }
        if (has('broadcaster') || has('staff') || has('admin') || has('global_mod')) pills.push({ kind: 'broadcaster', label: 'BROADCAST' });
        if (has('moderator')) pills.push({ kind: 'mod', label: 'MOD' });
        if (has('vip')) pills.push({ kind: 'vip', label: 'VIP' });
        if (Object.prototype.hasOwnProperty.call(map, 'subscriber') || Object.prototype.hasOwnProperty.call(map, 'founder')) {
            var tierRaw = map.subscriber !== undefined ? String(map.subscriber) : (map.founder !== undefined ? String(map.founder) : '0');
            var tier = tierRaw === '2000' ? 2 : (tierRaw === '3000' ? 3 : null);
            var label = (tier === 2 || tier === 3) ? ('SUB ' + tier) : 'SUB';
            var months = 0;
            var bi = String(badgeInfo || '');
            var mm = bi.match(/subscriber\/(\d+)/);
            if (mm) months = Math.max(0, Number(mm[1]));
            else { var jm = bi.match(/"subscriber"\s*:\s*"?(\d+)"?/); if (jm) months = Math.max(0, Number(jm[1])); }
            if (months > 0) label += ' \u00B7 ' + months + 'mo';
            pills.push({ kind: 'sub', label: label });
        }
        return pills;
    }

    function ChatFeed(el, opts) {
        this.el = el;
        this.opts = opts || {};
        this.cache = {};          // channel -> Map(rowid -> message)
        this.emotes = {};         // emote id -> CDN image URL (merged from responses)
        this.globalMax = 0;       // highest rowid seen (live poll cursor)
        this.minRowId = Infinity; // lowest rowid seen ("load older" cursor)
        this.paused = false;
        this.following = true;
        this._bind();
        this.refresh();
        setInterval(() => { this._poll(); }, POLL_MS);
    }

    ChatFeed.prototype = {
        channels() {
            const list = (this.opts.getChannels ? this.opts.getChannels() : []) || [];
            return list.map((c) => String(c).toLowerCase()).filter(Boolean);
        },
        filterText() {
            if (this.opts.filterEl) return String(this.opts.filterEl.value || '').trim().toLowerCase();
            return String(this.opts.getFilter ? this.opts.getFilter() : '').trim().toLowerCase();
        },
        channelMeta(ch) {
            return (this.opts.meta && this.opts.meta[ch]) || {};
        },
        fetchList(chs, extra) {
            return fetch(apiUrl(chs, extra || {}), { headers: { 'Accept': 'application/json' } })
                .then((r) => { if (!r.ok) throw new Error('bad status ' + r.status); return r.json(); });
        },
        ensure(ch) {
            if (!this.cache[ch]) this.cache[ch] = new Map();
            return this.cache[ch];
        },
        absorb(items) {
            let n = 0;
            (items || []).forEach((m) => {
                if (!m || !m.channel) return;
                const id = Number(m.id);
                if (!id) return;
                this.ensure(String(m.channel).toLowerCase()).set(id, m);
                if (id > this.globalMax) this.globalMax = id;
                if (id < this.minRowId) this.minRowId = id;
                n += 1;
            });
            return n;
        },
        merged() {
            const out = [];
            this.channels().forEach((ch) => {
                const c = this.cache[ch];
                if (c) c.forEach((m) => out.push(m));
            });
            out.sort((a, b) => Number(a.id) - Number(b.id));
            // Shared-chat mirrors: the same message is captured once per room —
            // distinct msg_ids, one shared source_id. Show each message ONCE,
            // preferring the true-source row (msg_id === source_id, the chat it
            // was actually sent in). Server-side getChatMessages already dedupes,
            // but a rowid page boundary can still land origin + mirror on
            // different fetches, so the client enforces it too.
            const seen = new Map();
            const uniq = [];
            for (const m of out) {
                const key = String(m.source_id || m.msg_id || m.id || '');
                const idx = seen.get(key);
                if (idx === undefined) {
                    seen.set(key, uniq.length);
                    uniq.push(m);
                } else {
                    const cur = uniq[idx];
                    if ((!cur.source_id || cur.msg_id !== cur.source_id) && m.source_id && m.msg_id === m.source_id) {
                        uniq[idx] = m;
                    }
                }
            }
            const t = this.filterText();
            if (t) {
                return uniq.filter((m) =>
                    String(m.message || '').toLowerCase().indexOf(t) !== -1 ||
                    String(m.display_name || m.username || '').toLowerCase().indexOf(t) !== -1 ||
                    String(m.channel || '').toLowerCase().indexOf(t) !== -1);
            }
            return uniq;
        },
        /** Fill the message body, replacing emote spans with images when we have
         *  their cached CDN URL. Anything unresolvable falls back to plain text —
         *  content is never lost. */
        renderBody(body, m) {
            const text = String(m.message || '');
            const spans = emoteSpans(text, m.emotes);
            if (!spans.length) {
                body.textContent = text;
                return;
            }
            let cursor = 0;
            spans.forEach((s) => {
                if (s.start > cursor) body.appendChild(document.createTextNode(text.slice(cursor, s.start)));
                const url = this.emotes[s.id];
                if (url) {
                    const img = document.createElement('img');
                    img.className = 'chat-row-emote';
                    img.src = url;
                    img.alt = s.code;
                    img.title = s.code;
                    img.loading = 'lazy';
                    img.addEventListener('error', () => {
                        const back = document.createElement('span');
                        back.className = 'chat-row-emote-fallback';
                        back.textContent = s.code;
                        img.replaceWith(back);
                    });
                    body.appendChild(img);
                } else {
                    body.appendChild(document.createTextNode(s.code));
                }
                cursor = s.end + 1;
            });
            if (cursor < text.length) body.appendChild(document.createTextNode(text.slice(cursor)));
        },
        rowEl(m) {
            const channel = String(m.channel || '').toLowerCase();
            const track = this.channels().length > 1; // show the source chip only in combined views
            const row = document.createElement('div');
            row.className = 'chat-row';

            const head = document.createElement('div');
            head.className = 'chat-row-head';

            const chatterName = String(m.display_name || m.username || 'viewer');
            const initial = String(chatterName.charAt(0) || '?').toUpperCase();

            // Chatter avatar (NOT the channel's) — cached real pic with an
            // initial-letter fallback until the runner resolves it.
            const avatar = document.createElement('span');
            avatar.className = 'chat-row-avatar';
            if (m.avatar) {
                const img = document.createElement('img');
                img.src = m.avatar;
                img.alt = '';
                img.loading = 'lazy';
                img.addEventListener('error', () => {
                    img.style.display = 'none';
                    avatar.textContent = initial;
                });
                avatar.appendChild(img);
            } else {
                avatar.textContent = initial;
            }
            head.appendChild(avatar);

            const user = document.createElement('span');
            user.className = 'chat-row-user';
            user.textContent = chatterName;
            head.appendChild(user);

            // Status pills (mod / vip / sub / broadcaster) from the stored badge tags.
            const pills = chatBadgePills(m.badges, m.badge_info);
            pills.forEach((p) => {
                const pill = document.createElement('span');
                pill.className = 'chat-row-pill is-' + p.kind;
                pill.textContent = p.label;
                head.appendChild(pill);
            });

            // Chat-source chip — muted, small, per-channel hue. Only rendered
            // when 2+ chats are selected; in a single chat it's redundant noise.
            if (track) {
                const chip = document.createElement('a');
                chip.className = 'chat-row-channel';
                chip.href = 'https://twitch.tv/' + encodeURIComponent(channel);
                chip.target = '_blank';
                chip.rel = 'noopener';
                chip.title = 'Message was posted in @' + channel + '\u2019s chat (opens Twitch)';
                chip.style.setProperty('--chat-hue', String(channelHue(channel)));
                chip.textContent = '#' + channel;
                head.appendChild(chip);
            }

            const time = document.createElement('span');
            time.className = 'chat-row-time';
            time.textContent = rel(m.tmi_sent_ts || (m.created_at ? new Date(m.created_at).getTime() : null)) || '';
            head.appendChild(time);

            // Optional per-row actions (admin only — e.g. "✂️ cut here" from
            // chat history). The public page passes no rowActions and stays
            // byte-for-byte identical.
            if (this.opts.rowActions) {
                const acts = this.opts.rowActions(m) || [];
                if (acts.length) {
                    const wrap = document.createElement('span');
                    wrap.className = 'chat-row-actions';
                    acts.forEach((a) => {
                        const b = document.createElement('button');
                        b.type = 'button';
                        b.className = 'chat-row-action';
                        b.textContent = String(a.label || '');
                        if (a.title) b.title = String(a.title);
                        b.addEventListener('click', (ev) => {
                            ev.stopPropagation();
                            if (a.onClick) a.onClick(m, b);
                        });
                        wrap.appendChild(b);
                    });
                    head.appendChild(wrap);
                }
            }

            const body = document.createElement('div');
            body.className = 'chat-row-body';
            this.renderBody(body, m);
            row.appendChild(head);
            row.appendChild(body);
            // The bot's reply (when washodobot answered this message) shown
            // inline right under it.
            if (m.bot_reply) {
                const rep = document.createElement('div');
                rep.className = 'chat-row-reply';
                rep.textContent = '🤖 ' + String(m.bot_reply);
                row.appendChild(rep);
            }
            return row;
        },
        render(forceFollow, preserveOlder) {
            const before = this.el.scrollHeight;
            const rows = this.merged();
            this.el.innerHTML = '';
            rows.forEach((m) => this.el.appendChild(this.rowEl(m)));
            if (this.opts.emptyEl) this.opts.emptyEl.hidden = rows.length > 0;
            if (this.opts.countEl) this.opts.countEl.textContent = rows.length + ' message(s)';
            if (this.opts.loadMoreEl) this.opts.loadMoreEl.disabled = !Number.isFinite(this.minRowId);
            if (preserveOlder) {
                this.el.scrollTop += (this.el.scrollHeight - before);
            } else if (this.following || forceFollow) {
                this.el.scrollTop = this.el.scrollHeight;
                this.following = true;
            }
        },
        /** Re-render + backfill any selected channel whose cache is empty. */
        refresh() {
            const toLoad = this.channels().filter((ch) =>
                !this.cache[ch] || !this.cache[ch].size);
            if (!toLoad.length) {
                this.render(true);
                return;
            }
            const jobs = toLoad.map((ch) =>
                this.fetchList([ch], { limit: LIMIT }).then((data) => {
                    this.mergeEmotes(data);
                    return this.absorb(data.items);
                }));
            Promise.all(jobs).then(() => this.render(true)).catch(() => this.render(true));
        },
        mergeEmotes(data) {
            if (!data || !data.emotes) return;
            for (const id in data.emotes) {
                if (data.emotes[id]) this.emotes[id] = data.emotes[id];
            }
        },
        loadOlder() {
            const chs = this.channels();
            if (!chs.length || !Number.isFinite(this.minRowId)) return;
            this.fetchList(chs, { limit: LIMIT, before: this.minRowId - 1 })
                .then((data) => {
                    this.mergeEmotes(data);
                    if (data.items && data.items.length) {
                        this.absorb(data.items);
                        this.render(false, true);
                    } else if (this.opts.loadMoreEl) {
                        this.opts.loadMoreEl.disabled = true;
                    }
                })
                .catch(() => { /* transient */ });
        },
        setPaused(p) {
            this.paused = !!p;
            if (this.opts.onPauseChange) this.opts.onPauseChange(this.paused);
        },
        isPaused() { return this.paused; },
        _poll() {
            if (this.paused || document.hidden || !this.channels().length) return;
            this.fetchList(this.channels(), { limit: LIMIT, after: this.globalMax })
                .then((data) => {
                    this.mergeEmotes(data);
                    if (data.items && data.items.length) {
                        this.absorb(data.items);
                        this.render(false);
                        if (this.opts.onNew) this.opts.onNew();
                    }
                })
                .catch(() => { /* next poll retries */ });
        },
        _bind() {
            this.el.addEventListener('scroll', () => {
                this.following = this.el.scrollHeight - this.el.scrollTop - this.el.clientHeight < 60;
            });
            if (this.opts.filterEl) {
                this.opts.filterEl.addEventListener('input', () => this.render(true));
            }
            if (this.opts.loadMoreEl) {
                this.opts.loadMoreEl.addEventListener('click', () => this.loadOlder());
            }
            if (this.opts.pauseToggleEl) {
                this.opts.pauseToggleEl.addEventListener('click', () => this.setPaused(!this.paused));
            }
        },
    };

    window.ChatFeed = {
        mount(opts) { return new ChatFeed(opts.feedEl, opts); },
    };
})();
