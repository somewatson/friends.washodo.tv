/* Combined Chat — pick Washodo friends, watch their chats in one grid.
   URL (?channels=) is the source of truth; a cookie (wardo_chat, 400 days,
   works logged-in or out) restores the last selection on /chat with no param.
   Co-streamers in a Twitch Shared Chat merge into a single panel. */
(function () {
    'use strict';

    var CHAT_COOKIE = 'wardo_chat';
    var CHAT_COOKIE_DAYS = 400;
    var data = window.CHAT_DATA || {};
    var MAX = Number(data.maxChats) || 12;
    var streamers = Array.isArray(data.streamers) ? data.streamers : [];
    var groups = Array.isArray(data.sharedChats) ? data.sharedChats : [];
    var streamerSet = {};
    streamers.forEach(function (s) { streamerSet[String(s.username).toLowerCase()] = s; });

    // ---- DOM refs -----------------------------------------------------------
    var grid = document.querySelector('[data-chat-grid]');
    var empty = document.querySelector('[data-chat-empty]');
    var counter = document.querySelector('[data-chat-counter]');
    var copyBtn = document.querySelector('[data-chat-copy]');
    var copyStatus = document.querySelector('[data-chat-copy-status]');
    var clearBtn = document.querySelector('[data-chat-clear]');
    var search = document.querySelector('[data-chat-search]');
    var picker = document.querySelector('[data-chat-picker]');
    var tabs = Array.prototype.slice.call(document.querySelectorAll('[data-chat-tab]'));
    var panes = {};
    Array.prototype.slice.call(document.querySelectorAll('[data-chat-pane]')).forEach(function (p) {
        panes[p.getAttribute('data-chat-pane')] = p;
    });
    var histChannel = document.querySelector('[data-hist-channel]');
    var histQ = document.querySelector('[data-hist-q]');
    var histCount = document.querySelector('[data-hist-count]');
    var histTimeline = document.querySelector('[data-hist-timeline]');
    var histMoreWrap = document.querySelector('[data-hist-more-wrap]');
    var histMore = document.querySelector('[data-hist-more]');

    // ---- helpers ------------------------------------------------------------
    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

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
        var diff = Date.now() - ts;
        var mins = Math.floor(diff / 60000);
        if (mins < 1) return 'just now';
        if (mins < 60) return mins + 'm ago';
        var hrs = Math.floor(mins / 60);
        if (hrs < 24) return hrs + 'h ago';
        return Math.floor(hrs / 24) + 'd ago';
    }

    // ---- shared-chat merging (mirrors the server's composePanels) -----------
    function composePanels(selection) {
        var sel = selection.slice();
        var panels = [];
        var used = {};
        groups.forEach(function (g) {
            var parts = (g.participants || []).filter(function (p) { return sel.indexOf(p) !== -1; });
            if (parts.length >= 2) {
                parts.forEach(function (p) { used[p] = true; });
                panels.push({
                    type: 'shared',
                    sessionId: g.session_id,
                    host: g.host || parts[0],
                    participants: parts,
                    label: 'Shared Chat: ' + parts.join(' × ')
                });
            }
        });
        sel.forEach(function (u) { if (!used[u]) panels.push({ type: 'single', username: u }); });
        return panels;
    }

    function parentHost() { return window.location.hostname; }

    function panelHtml(p) {
        var host = p.type === 'shared' ? p.host : p.username;
        var label = p.type === 'shared' ? p.label : '@' + p.username;
        var title = p.type === 'shared' ? p.label : p.username + ' chat';
        var head = p.type === 'shared'
            ? '<span class="chat-panel-label">' + esc(p.label) + '</span>' +
              '<a href="https://twitch.tv/' + esc(p.host) + '" target="_blank" rel="noopener"><span class="chat-panel-lede">via @' + esc(p.host) + '</span></a>'
            : '<a href="https://twitch.tv/' + esc(p.username) + '" target="_blank" rel="noopener"><span class="chat-panel-lede">@' + esc(p.username) + '</span></a>';
        var remove = p.type === 'shared'
            ? '<button class="chat-remove" data-remove-shared="' + esc(p.sessionId) + '" type="button" title="Remove this panel">&times;</button>'
            : '<button class="chat-remove" data-remove-channel="' + esc(p.username) + '" type="button" title="Remove this panel">&times;</button>';
        return '<div class="chat-panel">' +
            '<header class="chat-panel-head">' + head + remove + '</header>' +
            '<iframe src="https://www.twitch.tv/embed/' + encodeURIComponent(host) + '/chat?parent=' + encodeURIComponent(parentHost()) + '" title="' + esc(title) + '" loading="lazy" sandbox="allow-storage-access-by-user-activation allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-modals" allowfullscreen></iframe>' +
        '</div>';
    }

    // ---- selection state ----------------------------------------------------
    var selected = [];
    var histCursor = null;

    function updateUrl(push) {
        var url = new URL(window.location.href);
        if (selected.length) url.searchParams.set('channels', selected.join(','));
        else url.searchParams.delete('channels');
        var method = push ? 'pushState' : 'replaceState';
        window.history[method](null, '', url.toString());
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

    function render() {
        var panels = composePanels(selected);
        grid.innerHTML = panels.map(panelHtml).join('');
        empty.hidden = panels.length > 0;
        counter.textContent = selected.length + ' / ' + MAX + ' selected';
        syncChips();
    }

    function toggleChannel(u, on) {
        if (on) {
            if (selected.indexOf(u) === -1 && selected.length < MAX) selected.push(u);
        } else {
            selected = selected.filter(function (x) { return x !== u; });
        }
        render();
        updateUrl(false);
    }

    function removeShared(sessionId) {
        var g = null;
        groups.forEach(function (x) { if (x.session_id === sessionId) g = x; });
        if (g) {
            var away = {};
            (g.participants || []).forEach(function (p) { away[p] = true; });
            selected = selected.filter(function (x) { return !away[x]; });
            render();
            updateUrl(false);
        }
    }

    function clearSelection() {
        selected = [];
        render();
        updateUrl(false);
        if (copyStatus) copyStatus.textContent = '';
    }

    function finishCopy(text) {
        if (!copyStatus) return;
        copyStatus.textContent = text;
        setTimeout(function () { if (copyStatus) copyStatus.textContent = ''; }, 2000);
    }

    function copyLink() {
        var target = window.location.href;
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(target).then(function () { finishCopy('Link copied ✓'); })
                .catch(function () { finishCopy('Could not copy — select the address bar link.'); });
        } else if (window.prompt) {
            // fallback for older browsers
            var dummy = document.createElement('textarea');
            dummy.value = target;
            document.body.appendChild(dummy);
            dummy.select();
            try { document.execCommand('copy'); finishCopy('Link copied ✓'); } catch (e) { finishCopy('Select the address bar link.'); }
            document.body.removeChild(dummy);
        }
    }

    // ---- picker events ------------------------------------------------------
    picker.addEventListener('change', function (e) {
        var input = e.target;
        if (!input || input.type !== 'checkbox') return;
        toggleChannel(input.value, input.checked);
    });

    grid.addEventListener('click', function (e) {
        var t = e.target.closest('[data-remove-channel]');
        if (t) { toggleChannel(t.getAttribute('data-remove-channel'), false); return; }
        var s = e.target.closest('[data-remove-shared]');
        if (s) { removeShared(s.getAttribute('data-remove-shared')); return; }
    });

    if (search) search.addEventListener('input', function () {
        var q = String(search.value || '').toLowerCase();
        for (var i = 0; i < picker.children.length; i++) {
            var chip = picker.children[i];
            var name = String(chip.getAttribute('data-chip') || '');
            chip.style.display = (q && name.indexOf(q) === -1) ? 'none' : '';
        }
    });

    if (copyBtn) copyBtn.addEventListener('click', copyLink);
    if (clearBtn) clearBtn.addEventListener('click', clearSelection);

    // ---- tabs ---------------------------------------------------------------
    tabs.forEach(function (tab) {
        tab.addEventListener('click', function () {
            var name = tab.getAttribute('data-chat-tab');
            tabs.forEach(function (t) {
                var on = t.getAttribute('data-chat-tab') === name;
                t.classList.toggle('active', on);
                t.setAttribute('aria-selected', on ? 'true' : 'false');
            });
            Object.keys(panes).forEach(function (k) { panes[k].hidden = k !== name; });
            if (name === 'history') loadHistory(true);
        });
    });

    // ---- history ------------------------------------------------------------
    function historyUrl(reset) {
        var u = String(histChannel ? histChannel.value : '') || 'x';
        var q = String(histQ ? histQ.value : '').trim();
        var url = '/api/chat/' + encodeURIComponent(u) + '/messages?limit=50' + (q ? '&q=' + encodeURIComponent(q) : '');
        if (!reset && histCursor) url += '&before=' + histCursor;
        return url;
    }

    function messageHtml(m) {
        var name = m.display_name || m.username || 'viewer';
        var ts = m.tmi_sent_ts ? relativeTime(Number(m.tmi_sent_ts)) : '';
        var source = (m.source_room_id && m.source_room_id !== m.room_id) ? ' · via @' + esc(m.channel) : '';
        return '<div class="chat-hist-msg">' +
            '<span class="chat-hist-user">' + esc(name) + '</span>' +
            '<span class="chat-hist-time">' + esc(ts) + '</span>' + source +
            '<span class="chat-hist-body">' + esc(m.message) + '</span>' +
        '</div>';
    }

    function loadHistory(reset) {
        if (reset) { histCursor = null; histTimeline.innerHTML = ''; }
        return fetch(historyUrl(reset), { headers: { 'Accept': 'application/json' } })
            .then(function (r) { if (!r.ok) throw new Error('bad status ' + r.status); return r.json(); })
            .then(function (data) {
                (data.items || []).forEach(function (m) {
                    var wrap = document.createElement('div');
                    wrap.innerHTML = messageHtml(m);
                    histTimeline.appendChild(wrap.firstElementChild);
                });
                histCursor = data.nextBefore || null;
                histMoreWrap.hidden = !histCursor;
                histCount.textContent = histTimeline.children.length + ' message(s)';
            })
            .catch(function () {
                if (histTimeline.children.length === 0) {
                    histTimeline.innerHTML = '<p class="chat-empty">Could not load history — try again in a moment.</p>';
                }
            });
    }

    if (histChannel) {
        var debounce = null;
        histChannel.addEventListener('change', function () { loadHistory(true); });
        histQ.addEventListener('input', function () {
            if (debounce) clearTimeout(debounce);
            debounce = setTimeout(function () { loadHistory(true); }, 300);
        });
        histMore.addEventListener('click', function () { loadHistory(false); });
    }

    // ---- boot ---------------------------------------------------------------
    (function init() {
        var fromUrl = parseChannels(urlChannels());
        if (fromUrl.length) {
            selected = fromUrl;
        } else {
            selected = parseChannels(readCookie(CHAT_COOKIE));
            if (selected.length) updateUrl(false); // make the address bar shareable
        }
        render();
    })();
})();
