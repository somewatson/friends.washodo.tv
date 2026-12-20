/* Admin Twitch chat viewer — page shell around the shared ChatFeed component.
   Owns: per-streamer toggle chips (all on by default), All/None, and the pause
   button label/live-dot wiring. The feed (cache, merge, live poll, filter,
   load older) lives in chat-feed.js. */
(function () {
    'use strict';
    var cfg = window.ADMIN_CHAT || {};
    var channels = (cfg.channels || []).map(function (c) { return String(c).toLowerCase(); });
    var chipWrap = document.getElementById('adm-chips');
    var pauseBtn = document.getElementById('adm-chat-pause');
    var liveEl = document.getElementById('adm-chat-live');
    var chips = chipWrap ? Array.prototype.slice.call(chipWrap.querySelectorAll('input[type=checkbox]')) : [];
    var active = {};
    var msgTimer = null;
    chips.forEach(function (i) { active[String(i.value).toLowerCase()] = i.checked; });

    function feedChannels() {
        return channels.filter(function (c) { return active[c]; });
    }

    // In-page status line for the admin-only actions (never alert()).
    function putMsg(text, isErr) {
        var el = document.getElementById('adm-chat-msg');
        if (!el) return;
        el.textContent = text;
        el.classList.toggle('is-error', !!isErr);
        if (msgTimer) clearTimeout(msgTimer);
        msgTimer = setTimeout(function () { el.textContent = ''; el.classList.remove('is-error'); }, 6000);
    }

    // "✂️ cut here": find the VOD whose stream window contains this message's
    // wall-clock time, then hand the moment cutter a pre-loaded workspace.
    // The resolver + cutter are configurable — the Streamer Tools chat page
    // points them at the scoped /api/tools surface (see ADMIN_CHAT).
    function cutHere(m) {
        var ch = String(m.channel || '').toLowerCase().replace(/^#/, '');
        var t = Number(m.tmi_sent_ts) || (m.created_at ? new Date(m.created_at).getTime() : 0);
        if (!ch || !(t > 0)) { putMsg('this message has no usable timestamp', true); return; }
        putMsg('looking up the VOD covering that moment…');
        fetch((cfg.apiBase || '/api/admin') + '/vod-clips/vod-at?channel=' + encodeURIComponent(ch) + '&at=' + encodeURIComponent(String(t)), { credentials: 'same-origin' })
            .then(function (r) { return r.json(); })
            .then(function (d) {
                if (!d || !d.ok) { putMsg((d && d.error) || 'could not find a VOD for that time', true); return; }
                window.location.href = (cfg.openBase || '/warden/moment-editor') + '?channel=' + encodeURIComponent(d.channel) +
                    '&vod=' + encodeURIComponent(d.vod.id) + '&start=' + encodeURIComponent(String(d.startSeconds));
            })
            .catch(function (e) { putMsg('lookup failed: ' + ((e && e.message) || e), true); });
    }

    var feed = window.ChatFeed.mount({
        feedEl: document.getElementById('adm-chat-feed'),
        emptyEl: document.getElementById('adm-chat-empty'),
        countEl: document.getElementById('adm-chat-count'),
        filterEl: document.getElementById('adm-chat-filter'),
        loadMoreEl: document.getElementById('adm-chat-older'),
        pauseToggleEl: pauseBtn,
        getChannels: feedChannels,
        rowActions: function (m) {
            return [{ label: '✂️ cut here', title: 'Open the moment cutter at this VOD time', onClick: cutHere }];
        },
        onNew: pulse,
        onPauseChange: function (p) {
            if (pauseBtn) {
                pauseBtn.textContent = p ? '▶ Resume' : '⏸ Pause';
                pauseBtn.classList.toggle('is-paused', p);
            }
            if (liveEl) liveEl.hidden = p;
        },
    });

    function pulse() {
        if (!liveEl) return;
        liveEl.hidden = false;
        setTimeout(function () { liveEl.hidden = true; }, 2500);
    }

    function setChip(input, on) {
        var u = String(input.value || '').toLowerCase();
        input.checked = on;
        var label = input.closest('.adm-chip');
        if (label) label.classList.toggle('is-on', on);
        if (on) active[u] = true;
        else delete active[u];
        feed.refresh();
    }

    function setAll(on) {
        chips.forEach(function (i) { setChip(i, on); });
        if (!on) feed.refresh();
    }

    if (chipWrap) chipWrap.addEventListener('change', function (e) {
        var input = e.target;
        if (!input || input.type !== 'checkbox') return;
        setChip(input, input.checked);
    });

    var allBtn = document.querySelector('[data-chips-all]');
    var noneBtn = document.querySelector('[data-chips-none]');
    if (allBtn) allBtn.addEventListener('click', function (e) { e.preventDefault(); setAll(true); });
    if (noneBtn) noneBtn.addEventListener('click', function (e) { e.preventDefault(); setAll(false); });
})();
