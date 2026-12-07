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
        setInterval((function (self) {
            return function () { self._poll(); };
        })(this), POLL_MS);
    }

    ChatFeed.prototype = {
        channels: function () {
            var list = (this.opts.getChannels ? this.opts.getChannels() : []) || [];
            return list.map(function (c) { return String(c).toLowerCase(); }).filter(Boolean);
        },
        filterText: function () {
            if (this.opts.filterEl) return String(this.opts.filterEl.value || '').trim().toLowerCase();
            return String(this.opts.getFilter ? this.opts.getFilter() : '').trim().toLowerCase();
        },
        channelMeta: function (ch) {
            return (this.opts.meta && this.opts.meta[ch]) || {};
        },
        fetchList: function (chs, extra) {
            return fetch(apiUrl(chs, extra || {}), { headers: { 'Accept': 'application/json' } })
                .then(function (r) { if (!r.ok) throw new Error('bad status ' + r.status); return r.json(); });
        },
        ensure: function (ch) {
            if (!this.cache[ch]) this.cache[ch] = new Map();
            return this.cache[ch];
        },
        absorb: function (items) {
            var self = this;
            var n = 0;
            (items || []).forEach(function (m) {
                if (!m || !m.channel) return;
                var id = Number(m.id);
                if (!id) return;
                self.ensure(String(m.channel).toLowerCase()).set(id, m);
                if (id > self.globalMax) self.globalMax = id;
                if (id < self.minRowId) self.minRowId = id;
                n += 1;
            });
            return n;
        },
        merged: function () {
            var self = this;
            var out = [];
            this.channels().forEach(function (ch) {
                var c = self.cache[ch];
                if (c) c.forEach(function (m) { out.push(m); });
            });
            out.sort(function (a, b) { return Number(a.id) - Number(b.id); });
            var t = this.filterText();
            if (t) {
                out = out.filter(function (m) {
                    return String(m.message || '').toLowerCase().indexOf(t) !== -1 ||
                        String(m.display_name || m.username || '').toLowerCase().indexOf(t) !== -1 ||
                        String(m.channel || '').toLowerCase().indexOf(t) !== -1;
                });
            }
            return out;
        },
        rowEl: function (m) {
            var st = this.channelMeta(String(m.channel).toLowerCase());
            var display = st.displayName || m.channel;
            var row = document.createElement('div');
            row.className = 'chat-row';

            var head = document.createElement('div');
            head.className = 'chat-row-head';

            var avatar = document.createElement('span');
            avatar.className = 'chat-row-avatar';
            if (st.profilePic) {
                var img = document.createElement('img');
                img.src = st.profilePic;
                img.alt = '';
                img.loading = 'lazy';
                img.addEventListener('error', function () {
                    img.style.display = 'none';
                    avatar.textContent = String((display || '?').charAt(0)).toUpperCase();
                });
                avatar.appendChild(img);
            } else {
                avatar.textContent = String((display || '?').charAt(0)).toUpperCase();
            }
            head.appendChild(avatar);

            var ch = document.createElement('a');
            ch.className = 'chat-row-channel';
            ch.href = 'https://twitch.tv/' + encodeURIComponent(m.channel);
            ch.target = '_blank';
            ch.rel = 'noopener';
            ch.textContent = '@' + display;
            head.appendChild(ch);

            var user = document.createElement('span');
            user.className = 'chat-row-user';
            user.textContent = String(m.display_name || m.username || 'viewer');
            head.appendChild(user);

            var time = document.createElement('span');
            time.className = 'chat-row-time';
            time.textContent = rel(m.tmi_sent_ts || (m.created_at ? new Date(m.created_at).getTime() : null)) || '';
            head.appendChild(time);

            var body = document.createElement('div');
            body.className = 'chat-row-body';
            body.textContent = String(m.message || '');
            row.appendChild(head);
            row.appendChild(body);
            return row;
        },
        render: function (forceFollow, preserveOlder) {
            var before = this.el.scrollHeight;
            var rows = this.merged();
            var self = this;
            this.el.innerHTML = '';
            rows.forEach(function (m) { self.el.appendChild(self.rowEl(m)); });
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
        refresh: function () {
            var self = this;
            var toLoad = this.channels().filter(function (ch) {
                return !self.cache[ch] || !self.cache[ch].size;
            });
            if (!toLoad.length) {
                this.render(true);
                return;
            }
            var jobs = toLoad.map(function (ch) {
                return self.fetchList([ch], { limit: LIMIT }).then(function (data) { self.absorb(data.items); });
            });
            Promise.all(jobs).then(function () { self.render(true); }).catch(function () { self.render(true); });
        },
        loadOlder: function () {
            var self = this;
            var chs = this.channels();
            if (!chs.length || !Number.isFinite(this.minRowId)) return;
            this.fetchList(chs, { limit: LIMIT, before: this.minRowId - 1 })
                .then(function (data) {
                    if (data.items && data.items.length) {
                        self.absorb(data.items);
                        self.render(false, true);
                    } else if (self.opts.loadMoreEl) {
                        self.opts.loadMoreEl.disabled = true;
                    }
                })
                .catch(function () { /* transient */ });
        },
        setPaused: function (p) {
            this.paused = !!p;
            if (this.opts.onPauseChange) this.opts.onPauseChange(this.paused);
        },
        isPaused: function () { return this.paused; },
        _poll: function () {
            var self = this;
            if (this.paused || document.hidden || !this.channels().length) return;
            this.fetchList(this.channels(), { limit: LIMIT, after: this.globalMax })
                .then(function (data) {
                    if (data.items && data.items.length) {
                        self.absorb(data.items);
                        self.render(false);
                        if (self.opts.onNew) self.opts.onNew();
                    }
                })
                .catch(function () { /* next poll retries */ });
        },
        _bind: function () {
            var self = this;
            this.el.addEventListener('scroll', function () {
                self.following = self.el.scrollHeight - self.el.scrollTop - self.el.clientHeight < 60;
            });
            if (this.opts.filterEl) {
                this.opts.filterEl.addEventListener('input', function () { self.render(true); });
            }
            if (this.opts.loadMoreEl) {
                this.opts.loadMoreEl.addEventListener('click', function () { self.loadOlder(); });
            }
            if (this.opts.pauseToggleEl) {
                this.opts.pauseToggleEl.addEventListener('click', function () { self.setPaused(!self.paused); });
            }
        },
    };

    window.ChatFeed = {
        mount: function (opts) { return new ChatFeed(opts.feedEl, opts); },
    };
})();
