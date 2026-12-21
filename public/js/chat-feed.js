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

    function ChatFeed(el, opts) {
        this.el = el;
        this.opts = opts || {};
        this.cache = {};          // channel -> Map(rowid -> message)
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
        rowEl(m) {
            const st = this.channelMeta(String(m.channel).toLowerCase());
            const display = st.displayName || m.channel;
            const row = document.createElement('div');
            row.className = 'chat-row';

            const head = document.createElement('div');
            head.className = 'chat-row-head';

            const avatar = document.createElement('span');
            avatar.className = 'chat-row-avatar';
            if (st.profilePic) {
                const img = document.createElement('img');
                img.src = st.profilePic;
                img.alt = '';
                img.loading = 'lazy';
                img.addEventListener('error', () => {
                    img.style.display = 'none';
                    avatar.textContent = String((display || '?').charAt(0)).toUpperCase();
                });
                avatar.appendChild(img);
            } else {
                avatar.textContent = String((display || '?').charAt(0)).toUpperCase();
            }
            head.appendChild(avatar);

            const ch = document.createElement('a');
            ch.className = 'chat-row-channel';
            ch.href = 'https://twitch.tv/' + encodeURIComponent(m.channel);
            ch.target = '_blank';
            ch.rel = 'noopener';
            ch.textContent = '@' + display;
            head.appendChild(ch);

            const user = document.createElement('span');
            user.className = 'chat-row-user';
            user.textContent = String(m.display_name || m.username || 'viewer');
            head.appendChild(user);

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
            body.textContent = String(m.message || '');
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
                this.fetchList([ch], { limit: LIMIT }).then((data) => this.absorb(data.items)));
            Promise.all(jobs).then(() => this.render(true)).catch(() => this.render(true));
        },
        loadOlder() {
            const chs = this.channels();
            if (!chs.length || !Number.isFinite(this.minRowId)) return;
            this.fetchList(chs, { limit: LIMIT, before: this.minRowId - 1 })
                .then((data) => {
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
