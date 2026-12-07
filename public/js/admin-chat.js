/* Admin Twitch chat viewer — combined live feed with per-streamer toggles.
   Defaults to ALL tracked streams. Rows mirror the public /chat feed: newest
   at the bottom, auto-follow, 7s live poll (pausable), client-side filter,
   "load older" back through the 30-day window. Reads /api/chat/messages. */
(function () {
    'use strict';
    var cfg = window.ADMIN_CHAT || {};
    var POLL_MS = 7000;
    var LIMIT = 100;

    var feedEl = document.getElementById('adm-chat-feed');
    if (!feedEl) return;

    var chipWrap = document.getElementById('adm-chips');
    var filterEl = document.getElementById('adm-chat-filter');
    var pauseBtn = document.getElementById('adm-chat-pause');
    var liveEl = document.getElementById('adm-chat-live');
    var countEl = document.getElementById('adm-chat-count');
    var olderBtn = document.getElementById('adm-chat-older');
    var emptyEl = document.getElementById('adm-chat-empty');

    var channels = (cfg.channels || []).map(function (c) { return String(c).toLowerCase(); });
    var chips = chipWrap ? Array.prototype.slice.call(chipWrap.querySelectorAll('input[type=checkbox]')) : [];
    var active = {};
    chips.forEach(function (i) { active[String(i.value).toLowerCase()] = i.checked; });

    var cache = {};               // channel -> Map(rowid -> message)
    var globalMax = 0;
    var minRowId = Infinity;
    var paused = false;
    var following = true;

    function rel(ts) {
        if (!ts) return '';
        var mins = Math.floor((Date.now() - Number(ts)) / 60000);
        if (mins < 1) return 'just now';
        if (mins < 60) return mins + 'm ago';
        var hrs = Math.floor(mins / 60);
        if (hrs < 24) return hrs + 'h ago';
        return Math.floor(hrs / 24) + 'd ago';
    }

    function activeChannels() {
        return channels.filter(function (c) { return active[c]; });
    }

    function apiUrl(chs, opts) {
        var q = new URLSearchParams();
        q.set('channels', chs.join(','));
        q.set('limit', String(opts.limit || LIMIT));
        if (opts.after) q.set('after', String(opts.after));
        if (opts.before) q.set('before', String(opts.before));
        return '/api/chat/messages?' + q.toString();
    }

    function fetchMessages(chs, opts) {
        return fetch(apiUrl(chs, opts), { headers: { 'Accept': 'application/json' } })
            .then(function (r) { if (!r.ok) throw new Error('bad status ' + r.status); return r.json(); });
    }

    function ensure(ch) {
        if (!cache[ch]) cache[ch] = new Map();
        return cache[ch];
    }

    function absorb(items) {
        var n = 0;
        (items || []).forEach(function (m) {
            if (!m || !m.channel) return;
            var id = Number(m.id);
            if (!id) return;
            ensure(String(m.channel).toLowerCase()).set(id, m);
            if (id > globalMax) globalMax = id;
            if (id < minRowId) minRowId = id;
            n += 1;
        });
        return n;
    }

    function merged() {
        var out = [];
        activeChannels().forEach(function (ch) {
            var c = cache[ch];
            if (c) c.forEach(function (m) { out.push(m); });
        });
        out.sort(function (a, b) { return Number(a.id) - Number(b.id); });
        var t = filterEl ? String(filterEl.value || '').trim().toLowerCase() : '';
        if (t) {
            out = out.filter(function (m) {
                return String(m.message || '').toLowerCase().indexOf(t) !== -1 ||
                    String(m.display_name || m.username || '').toLowerCase().indexOf(t) !== -1 ||
                    String(m.channel || '').toLowerCase().indexOf(t) !== -1;
            });
        }
        return out;
    }

    function rowEl(m) {
        var row = document.createElement('div');
        row.className = 'adm-msg';

        var avatar = document.createElement('span');
        avatar.className = 'adm-msg-avatar';
        avatar.textContent = String((m.display_name || m.channel || '?').charAt(0)).toUpperCase();
        row.appendChild(avatar);

        var ch = document.createElement('a');
        ch.className = 'adm-msg-channel';
        ch.href = 'https://twitch.tv/' + encodeURIComponent(m.channel);
        ch.target = '_blank';
        ch.rel = 'noopener';
        ch.textContent = '@' + m.channel;
        row.appendChild(ch);

        var user = document.createElement('span');
        user.className = 'adm-msg-user';
        user.textContent = String(m.display_name || m.username || 'viewer');
        row.appendChild(user);

        var time = document.createElement('span');
        time.className = 'adm-msg-time';
        time.textContent = rel(m.tmi_sent_ts || (m.created_at ? new Date(m.created_at).getTime() : null));
        row.appendChild(time);

        var body = document.createElement('span');
        body.className = 'adm-msg-body';
        body.textContent = String(m.message || '');
        row.appendChild(body);

        return row;
    }

    function render(forceFollow, preserveOlder) {
        var before = feedEl.scrollHeight;
        var rows = merged();
        feedEl.innerHTML = '';
        rows.forEach(function (m) { feedEl.appendChild(rowEl(m)); });
        if (emptyEl) emptyEl.hidden = rows.length > 0;
        if (countEl) countEl.textContent = rows.length + ' message(s)';
        if (olderBtn) olderBtn.disabled = !Number.isFinite(minRowId);
        if (preserveOlder) {
            feedEl.scrollTop += (feedEl.scrollHeight - before);
        } else if (following || forceFollow) {
            feedEl.scrollTop = feedEl.scrollHeight;
            following = true;
        }
    }

    function pulse() {
        if (!liveEl) return;
        liveEl.hidden = false;
        setTimeout(function () { liveEl.hidden = true; }, 2500);
    }

    function backfill() {
        var chs = activeChannels();
        if (!chs.length) { render(true); return; }
        fetchMessages(chs, { limit: LIMIT, after: globalMax })
            .then(function (data) { absorb(data.items); render(true); })
            .catch(function () { render(true); });
    }

    function backfillChannel(ch) {
        fetchMessages([ch], { limit: LIMIT })
            .then(function (data) { absorb(data.items); render(true); })
            .catch(function () { render(true); });
    }

    function loadOlder() {
        var chs = activeChannels();
        if (!chs.length || !Number.isFinite(minRowId)) return;
        fetchMessages(chs, { limit: LIMIT, before: minRowId - 1 })
            .then(function (data) {
                if (data.items && data.items.length) {
                    absorb(data.items);
                    render(false, true);
                } else if (olderBtn) {
                    olderBtn.disabled = true;
                }
            })
            .catch(function () { /* transient */ });
    }

    function pollTick() {
        if (paused || document.hidden || !activeChannels().length) return;
        fetchMessages(activeChannels(), { limit: LIMIT, after: globalMax })
            .then(function (data) {
                if (data.items && data.items.length) {
                    absorb(data.items);
                    render(false);
                    pulse();
                }
            })
            .catch(function () { /* next poll retries */ });
    }

    function setChip(chipEl, on) {
        var u = String(chipEl.value || '').toLowerCase();
        chipEl.checked = on;
        var label = chipEl.closest('.adm-chip');
        if (label) label.classList.toggle('is-on', on);
        if (on) {
            active[u] = true;
            if (!cache[u] || !cache[u].size) backfillChannel(u);
            else render(true);
        } else {
            delete active[u];
            render(true);
        }
    }

    function setAll(on) {
        chips.forEach(function (i) { setChip(i, on); });
        if (on) backfill();
        else render(true);
    }

    feedEl.addEventListener('scroll', function () {
        following = feedEl.scrollHeight - feedEl.scrollTop - feedEl.clientHeight < 60;
    });

    if (chipWrap) chipWrap.addEventListener('change', function (e) {
        var input = e.target;
        if (!input || input.type !== 'checkbox' || !chipWrap.contains(input)) return;
        setChip(input, input.checked);
    });

    if (filterEl) filterEl.addEventListener('input', function () { render(true); });
    if (pauseBtn) pauseBtn.addEventListener('click', function () {
        paused = !paused;
        pauseBtn.textContent = paused ? '▶ Resume' : '⏸ Pause';
        pauseBtn.classList.toggle('is-paused', paused);
        if (liveEl) liveEl.hidden = paused;
    });
    if (olderBtn) olderBtn.addEventListener('click', loadOlder);

    var allBtn = document.querySelector('[data-chips-all]');
    var noneBtn = document.querySelector('[data-chips-none]');
    if (allBtn) allBtn.addEventListener('click', function (e) { e.preventDefault(); setAll(true); });
    if (noneBtn) noneBtn.addEventListener('click', function (e) { e.preventDefault(); setAll(false); });

    backfill();
    setInterval(pollTick, POLL_MS);
})();
