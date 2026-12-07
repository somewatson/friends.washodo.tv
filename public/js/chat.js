/* Combined Chat — one live feed of captured messages from every selected
   Washodo friend chat, in our own UI.
   - URL (?channels=) is the source of truth; a cookie (wardo_chat, 400 days,
     works logged-in or out) restores the last selection.
   - Selection changes NEVER wipe loaded history: per-channel caches absorb
     backfill + live polls and rows are merged/sorted on render.
   - One poll (every 7s) fetches only messages newer than the highest seen
     rowid, across all selected channels.
   - "Live Twitch embeds" (official widgets, for typing) are a collapsed,
     on-demand section. */
(function () {
    'use strict';

    var CHAT_COOKIE = 'wardo_chat';
    var CHAT_COOKIE_DAYS = 400;
    var POLL_MS = 7000;
    var BACKFILL_LIMIT = 100;
    var data = window.CHAT_DATA || {};
    var MAX = Number(data.maxChats) || 12;
    var streamers = Array.isArray(data.streamers) ? data.streamers : [];
    var streamerSet = {};
    streamers.forEach(function (s) { streamerSet[String(s.username).toLowerCase()] = s; });

    // ---- DOM refs -----------------------------------------------------------
    var picker = document.querySelector('[data-chat-picker]');
    var searchFriends = document.querySelector('[data-chat-search]');
    var counter = document.querySelector('[data-chat-counter]');
    var copyBtn = document.querySelector('[data-chat-copy]');
    var copyStatus = document.querySelector('[data-chat-copy-status]');
    var clearBtn = document.querySelector('[data-chat-clear]');
    var feed = document.querySelector('[data-chat-feed]');
    var emptyState = document.querySelector('[data-chat-empty]');
    var feedSearch = document.querySelector('[data-feed-search]');
    var livePulse = document.querySelector('[data-live-pulse]');
    var embeds = document.querySelector('.chat-embeds');
    var embedsList = document.querySelector('[data-embeds-list]');

    // ---- helpers ------------------------------------------------------------
    function readCookie(name) {
        try {
            var m = document.cookie.match('(?:^|;\\s*)' + name + '=([^;]*)');
            return m ? decodeURIComponent(m[1]) : null;
        } catch (e) { return null; }
    }

    function writeCookie(name, value) {
        try {
            document.cookie = name + '=' + encodeURIComponent(value) +
                ';max-age=' + (CHAT_COOKIE_DAYS * 86400) + ';path=/;SameSite=Lax';
        } catch (e) { /* cookies unavailable — URL still works */ }
    }

    function clearCookie(name) {
        try { document.cookie = name + '=;max-age=0;path=/;SameSite=Lax'; } catch (e) { /* ignore */ }
    }

    function urlChannels() {
        try { return new URL(window.location.href).searchParams.get('channels') || ''; } catch (e) { return ''; }
    }

    function parseChannels(raw) {
        var out = [];
        String(raw || '').split(',').forEach(function (part) {
            var u = String(part || '').toLowerCase().replace(/^#/, '').trim();
            if (u && streamerSet[u] && out.length < MAX && out.indexOf(u) === -1) out.push(u);
        });
        return out;
    }

    function relativeTime(ts) {
        if (!ts) return '';
        var diff = Date.now() - Number(ts);
        var mins = Math.floor(diff / 60000);
        if (mins < 1) return 'just now';
        if (mins < 60) return mins + 'm ago';
        var hrs = Math.floor(mins / 60);
        if (hrs < 24) return hrs + 'h ago';
        return Math.floor(hrs / 24) + 'd ago';
    }

    function apiUrl(channels, opts) {
        var q = new URLSearchParams();
        q.set('channels', channels.join(','));
        q.set('limit', String(opts.limit || BACKFILL_LIMIT));
        if (opts.after) q.set('after', String(opts.after));
        if (opts.q) q.set('q', opts.q);
        return '/api/chat/messages?' + q.toString();
    }

    function fetchMessages(channels, opts) {
        return fetch(apiUrl(channels, opts), { headers: { 'Accept': 'application/json' } })
            .then(function (r) { if (!r.ok) throw new Error('bad status ' + r.status); return r.json(); });
    }

    // ---- state ---------------------------------------------------------------
    // cache[channel] = { msg: Map(rowid -> message), maxRowId }
    var cache = {};
    var selected = [];      // ordered lowercase logins
    var selSet = {};
    var filterText = '';
    var following = true;   // auto-scroll to newest

    function ensureCache(ch) {
        if (!cache[ch]) cache[ch] = { msg: new Map(), maxRowId: 0 };
        return cache[ch];
    }

    function absorbItems(items) {
        var count = 0;
        (items || []).forEach(function (m) {
            if (!m || !m.channel) return;
            var c = ensureCache(String(m.channel).toLowerCase());
            var rowid = Number(m.id);
            if (!rowid) return;
            c.msg.set(rowid, m);
            if (rowid > c.maxRowId) c.maxRowId = rowid;
            count += 1;
        });
        return count;
    }

    function globalMaxRowId() {
        var gm = 0;
        selected.forEach(function (ch) {
            var c = cache[ch];
            if (c && c.maxRowId > gm) gm = c.maxRowId;
        });
        return gm;
    }

    function mergedRows() {
        var out = [];
        selected.forEach(function (ch) {
            var c = cache[ch];
            if (!c) return;
            c.msg.forEach(function (m) { out.push(m); });
        });
        out.sort(function (a, b) { return Number(a.id) - Number(b.id); });
        var t = filterText.toLowerCase();
        if (t) {
            out = out.filter(function (m) {
                return String(m.message || '').toLowerCase().indexOf(t) !== -1 ||
                    String(m.display_name || m.username || '').toLowerCase().indexOf(t) !== -1 ||
                    String(m.channel || '').toLowerCase().indexOf(t) !== -1;
            });
        }
        return out;
    }

    // ---- feed rendering ------------------------------------------------------
    function rowEl(m) {
        var st = streamerSet[String(m.channel).toLowerCase()] || {};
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
            img.addEventListener('error', function () { img.style.display = 'none'; avatar.textContent = '@'; });
            avatar.appendChild(img);
        } else {
            avatar.textContent = '@';
        }
        head.appendChild(avatar);

        var chLink = document.createElement('a');
        chLink.className = 'chat-row-channel';
        chLink.href = 'https://twitch.tv/' + encodeURIComponent(m.channel);
        chLink.target = '_blank';
        chLink.rel = 'noopener';
        chLink.textContent = '@' + String(st.displayName || m.channel);
        head.appendChild(chLink);

        var user = document.createElement('span');
        user.className = 'chat-row-user';
        user.textContent = String(m.display_name || m.username || 'viewer');
        head.appendChild(user);

        var time = document.createElement('span');
        time.className = 'chat-row-time';
        time.textContent = relativeTime(m.tmi_sent_ts || (m.created_at ? new Date(m.created_at).getTime() : null)) || '';
        head.appendChild(time);

        var body = document.createElement('div');
        body.className = 'chat-row-body';
        body.textContent = String(m.message || '');

        row.appendChild(head);
        row.appendChild(body);
        return row;
    }

    function renderFeed(forceFollow) {
        var rows = mergedRows();
        var wasAtBottom = following || forceFollow;
        feed.innerHTML = '';
        rows.forEach(function (m) { feed.appendChild(rowEl(m)); });
        emptyState.hidden = rows.length > 0;
        if (wasAtBottom) {
            feed.scrollTop = feed.scrollHeight;
            following = true;
        } else {
            following = false;
        }
    }

    function pulseLive() {
        if (!livePulse) return;
        livePulse.hidden = false;
        setTimeout(function () { livePulse.hidden = true; }, 2500);
    }

    // ---- URL / cookie / chips --------------------------------------------------
    function syncUrl() {
        var url = new URL(window.location.href);
        if (selected.length) url.searchParams.set('channels', selected.join(','));
        else url.searchParams.delete('channels');
        window.history.replaceState(null, '', url.toString());
        if (selected.length) writeCookie(CHAT_COOKIE, selected.join(','));
        else clearCookie(CHAT_COOKIE);
    }

    function syncChips() {
        for (var i = 0; i < picker.children.length; i++) {
            var chip = picker.children[i];
            var input = chip.querySelector('input[type=checkbox]');
            if (!input) continue;
            input.checked = selected.indexOf(input.value) !== -1;
            chip.classList.toggle('is-selected', input.checked);
        }
    }

    function updateCounter() {
        counter.textContent = selected.length + ' / ' + MAX + ' selected';
    }

    // ---- embeds (live Twitch widgets, on demand) -------------------------------
    function renderEmbeds() {
        if (!embedsList) return;
        embedsList.innerHTML = '';
        var parent = window.location.hostname;
        selected.forEach(function (ch) {
            var st = streamerSet[ch] || {};
            var panel = document.createElement('div');
            panel.className = 'chat-panel';
            var head = document.createElement('header');
            head.className = 'chat-panel-head';
            var link = document.createElement('a');
            link.href = 'https://twitch.tv/' + encodeURIComponent(ch);
            link.target = '_blank';
            link.rel = 'noopener';
            link.className = 'chat-panel-lede';
            link.textContent = '@' + String(st.displayName || ch);
            head.appendChild(link);
            var iframe = document.createElement('iframe');
            iframe.src = 'https://www.twitch.tv/embed/' + encodeURIComponent(ch) + '/chat?parent=' + encodeURIComponent(parent);
            iframe.title = ch + ' chat';
            iframe.loading = 'lazy';
            iframe.setAttribute('sandbox', 'allow-storage-access-by-user-activation allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-modals');
            iframe.setAttribute('allowfullscreen', '');
            panel.appendChild(head);
            panel.appendChild(iframe);
            embedsList.appendChild(panel);
        });
    }

    if (embeds) embeds.addEventListener('toggle', function () { if (embeds.open) renderEmbeds(); });

    // ---- selection management (incremental — never wipes history) ---------------
    function loadChannel(ch) {
        return fetchMessages([ch], { limit: BACKFILL_LIMIT })
            .then(function (data) { absorbItems(data.items); renderFeed(false); })
            .catch(function () { /* channel may be quiet/offline — empty is fine */ });
    }

    function catchUpChannel(ch) {
        var c = cache[ch];
        return fetchMessages([ch], { limit: BACKFILL_LIMIT, after: c ? c.maxRowId : 0 })
            .then(function (data) { absorbItems(data.items); })
            .catch(function () { /* non-critical */ });
    }

    function addChannel(u) {
        if (selSet[u] || selected.length >= MAX) return;
        selSet[u] = true;
        selected.push(u);
        ensureCache(u);
        if (cache[u].msg.size) {
            catchUpChannel(u).then(function () { renderFeed(false); });
        } else {
            loadChannel(u);
        }
        syncUrl(); updateCounter(); syncChips();
        refreshEmbedsIfOpen(); // keep the live embeds in sync when they're open
    }

    function removeChannel(u) {
        if (!selSet[u]) return;
        delete selSet[u];
        selected = selected.filter(function (x) { return x !== u; });
        syncUrl(); updateCounter(); syncChips();
        renderFeed(false);
        if (embeds && embeds.open) renderEmbeds();
    }

    function setSelection(list) {
        selected = list.slice(0, MAX);
        selSet = {};
        selected.forEach(function (u) { selSet[u] = true; });
        syncUrl(); updateCounter(); syncChips();
        Promise.all(selected.map(loadChannel)).then(function () {
            renderFeed(true);
            refreshEmbedsIfOpen();
        });
    }

    function clearSelection() {
        setSelection([]);
        if (copyStatus) copyStatus.textContent = '';
    }

    function refreshEmbedsIfOpen() {
        if (embeds && embeds.open) renderEmbeds();
    }

    // ---- polling (one request, newer-than-seen only) ----------------------------
    function pollTick() {
        if (!selected.length || document.hidden) return;
        var gm = globalMaxRowId();
        fetchMessages(selected, { limit: 100, after: gm })
            .then(function (data) {
                if (data.items && data.items.length) {
                    absorbItems(data.items);
                    renderFeed(false);
                    pulseLive();
                }
            })
            .catch(function () { /* transient — next poll retries */ });
    }

    // ---- picker events ----------------------------------------------------------
    picker.addEventListener('change', function (e) {
        var input = e.target;
        if (!input || input.type !== 'checkbox') return;
        if (input.checked) addChannel(input.value);
        else removeChannel(input.value);
    });

    if (searchFriends) searchFriends.addEventListener('input', function () {
        var q = String(searchFriends.value || '').toLowerCase();
        for (var i = 0; i < picker.children.length; i++) {
            var chip = picker.children[i];
            var name = String(chip.getAttribute('data-chip') || '');
            chip.style.display = (q && name.indexOf(q) === -1) ? 'none' : '';
        }
    });

    if (feedSearch) feedSearch.addEventListener('input', function () {
        filterText = String(feedSearch.value || '');
        renderFeed(true);
    });

    if (copyBtn) copyBtn.addEventListener('click', function () {
        var target = window.location.href;
        function done(msg) { if (copyStatus) { copyStatus.textContent = msg; setTimeout(function () { copyStatus.textContent = ''; }, 2000); } }
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(target).then(function () { done('Link copied ✓'); }).catch(function () { done('Select the address bar link.'); });
        } else {
            var dummy = document.createElement('textarea');
            dummy.value = target;
            document.body.appendChild(dummy);
            dummy.select();
            try { document.execCommand('copy'); done('Link copied ✓'); } catch (e) { done('Select the address bar link.'); }
            document.body.removeChild(dummy);
        }
    });

    if (clearBtn) clearBtn.addEventListener('click', clearSelection);

    // Keep "following" honest: detect manual scroll-up.
    feed.addEventListener('scroll', function () {
        following = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60;
    });

    // Merge new messages while scrolled up: keep position by remembering how far
    // the bottom moved. renderFeed above already preserves position when not following.

    // ---- boot ---------------------------------------------------------------
    (function init() {
        var fromUrl = parseChannels(urlChannels());
        if (fromUrl.length) {
            setSelection(fromUrl);
        } else {
            var fromCookie = parseChannels(readCookie(CHAT_COOKIE));
            if (fromCookie.length) {
                // restore + make the address bar the shareable link
                var url = new URL(window.location.href);
                url.searchParams.set('channels', fromCookie.join(','));
                window.history.replaceState(null, '', url.toString());
                writeCookie(CHAT_COOKIE, fromCookie.join(','));
                setSelection(fromCookie);
            } else {
                syncUrl(); updateCounter(); syncChips();
            }
        }
        renderFeed(true);
        setInterval(pollTick, POLL_MS);
    })();
})();
