/* Combined Chat (public) — shell around the shared ChatFeed component.
   Owns the page's concerns: streamer picker, ?channels= URL + wardo_chat
   cookie, "Live Twitch embeds" section, copy/clear. All feed behaviour (cache,
   merge, newest-at-bottom, 7s poll, filter, scroll) lives in chat-feed.js. */
(function () {
    'use strict';
    var CHAT_COOKIE = 'wardo_chat';
    var CHAT_COOKIE_DAYS = 400;
    var data = window.CHAT_DATA || {};
    var MAX = Number(data.maxChats) || 12;
    var streamers = Array.isArray(data.streamers) ? data.streamers : [];
    var streamerSet = {};
    streamers.forEach(function (s) {
        var u = String(s.username).toLowerCase();
        streamerSet[u] = { displayName: String(s.displayName || u), profilePic: String(s.profilePic || '') };
    });

    var picker = document.querySelector('[data-chat-picker]');
    var searchFriends = document.querySelector('[data-chat-search]');
    var counter = document.querySelector('[data-chat-counter]');
    var copyBtn = document.querySelector('[data-chat-copy]');
    var copyStatus = document.querySelector('[data-chat-copy-status]');
    var clearBtn = document.querySelector('[data-chat-clear]');
    var embeds = document.querySelector('.chat-embeds');
    var embedsList = document.querySelector('[data-embeds-list]');
    var livePulse = document.querySelector('[data-live-pulse]');

    var selected = [];
    var selSet = {};

    var feed = window.ChatFeed.mount({
        feedEl: document.querySelector('[data-chat-feed]'),
        emptyEl: document.querySelector('[data-chat-empty]'),
        filterEl: document.querySelector('[data-feed-search]'),
        getChannels: function () { return selected.slice(); },
        meta: streamerSet,
        onNew: function () {
            if (!livePulse) return;
            livePulse.hidden = false;
            setTimeout(function () { livePulse.hidden = true; }, 2500);
        },
    });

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

    function syncUrl() {
        var url = new URL(window.location.href);
        if (selected.length) url.searchParams.set('channels', selected.join(','));
        else url.searchParams.delete('channels');
        window.history.replaceState(null, '', url.toString());
        if (selected.length) writeCookie(CHAT_COOKIE, selected.join(','));
        else clearCookie(CHAT_COOKIE);
    }

    function syncChips() {
        if (!picker) return;
        for (var i = 0; i < picker.children.length; i++) {
            var chip = picker.children[i];
            var input = chip.querySelector('input[type=checkbox]');
            if (!input) continue;
            input.checked = selected.indexOf(input.value) !== -1;
            chip.classList.toggle('is-selected', input.checked);
        }
    }

    function updateCounter() {
        if (counter) counter.textContent = selected.length + ' / ' + MAX + ' selected';
    }

    // ---- live embeds (official Twitch widgets, on demand) -------------------
    function renderEmbeds() {
        if (!embedsList) return;
        var parent = window.location.hostname;
        embedsList.innerHTML = '';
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

    function refreshEmbedsIfOpen() {
        if (embeds && embeds.open) renderEmbeds();
    }

    // ---- selection management ------------------------------------------------
    function addChannel(u) {
        if (selSet[u] || selected.length >= MAX) return;
        selSet[u] = true;
        selected.push(u);
        syncUrl(); updateCounter(); syncChips();
        feed.refresh();
        refreshEmbedsIfOpen();
    }

    function removeChannel(u) {
        if (!selSet[u]) return;
        delete selSet[u];
        selected = selected.filter(function (x) { return x !== u; });
        syncUrl(); updateCounter(); syncChips();
        feed.refresh();
        refreshEmbedsIfOpen();
    }

    function setSelection(list) {
        selected = list.slice(0, MAX);
        selSet = {};
        selected.forEach(function (u) { selSet[u] = true; });
        syncUrl(); updateCounter(); syncChips();
        feed.refresh();
        refreshEmbedsIfOpen();
    }

    function clearSelection() {
        setSelection([]);
        if (copyStatus) copyStatus.textContent = '';
    }

    // ---- events ---------------------------------------------------------------
    if (picker) picker.addEventListener('change', function (e) {
        var input = e.target;
        if (!input || input.type !== 'checkbox') return;
        if (input.checked) addChannel(input.value);
        else removeChannel(input.value);
    });

    if (searchFriends) searchFriends.addEventListener('input', function () {
        var q = String(searchFriends.value || '').toLowerCase();
        if (!picker) return;
        for (var i = 0; i < picker.children.length; i++) {
            var chip = picker.children[i];
            var name = String(chip.getAttribute('data-chip') || '');
            chip.style.display = (q && name.indexOf(q) === -1) ? 'none' : '';
        }
    });

    if (copyBtn) copyBtn.addEventListener('click', function () {
        var target = window.location.href;
        function done(msg) {
            if (copyStatus) {
                copyStatus.textContent = msg;
                setTimeout(function () { copyStatus.textContent = ''; }, 2000);
            }
        }
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(target).then(function () { done('Link copied ✓'); })
                .catch(function () { done('Select the address bar link.'); });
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
    if (embeds) embeds.addEventListener('toggle', function () { if (embeds.open) renderEmbeds(); });

    // ---- boot -----------------------------------------------------------------
    (function init() {
        var fromUrl = parseChannels(urlChannels());
        if (fromUrl.length) {
            setSelection(fromUrl);
            return;
        }
        var fromCookie = parseChannels(readCookie(CHAT_COOKIE));
        if (fromCookie.length) {
            var url = new URL(window.location.href);
            url.searchParams.set('channels', fromCookie.join(','));
            window.history.replaceState(null, '', url.toString());
            writeCookie(CHAT_COOKIE, fromCookie.join(','));
            setSelection(fromCookie);
            return;
        }
        updateCounter();
        syncChips();
        feed.refresh();
    })();
})();
