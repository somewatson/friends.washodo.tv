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
    chips.forEach(function (i) { active[String(i.value).toLowerCase()] = i.checked; });

    function feedChannels() {
        return channels.filter(function (c) { return active[c]; });
    }

    var feed = window.ChatFeed.mount({
        feedEl: document.getElementById('adm-chat-feed'),
        emptyEl: document.getElementById('adm-chat-empty'),
        countEl: document.getElementById('adm-chat-count'),
        filterEl: document.getElementById('adm-chat-filter'),
        loadMoreEl: document.getElementById('adm-chat-older'),
        pauseToggleEl: pauseBtn,
        getChannels: feedChannels,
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
