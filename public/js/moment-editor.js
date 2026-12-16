/* Moment cutter editor (standalone page /warden/moment-editor).
 *
 * Owns the Twitch JS embed, the live window timeline + window preview, the
 * two-way time control (⚡ use this time pulls + pauses; typing/nudging seek),
 * the chat pre-check, and the Scribe cut + poll. Configured via
 * window.MOMENT_EDITOR { host, channel, vod, start, configured }.
 *
 * Design notes (see goals/moment-editor-page.md):
 *  - one player per page load (no destroy/recreate → no listener leak),
 *  - the embed is built on an always-visible page + a forced reflow, so
 *    Twitch's "style visibility" autoplay gate passes and play() actually runs,
 *  - "follow" was dropped from the UI; a playhead ticker keeps lastKnownTime
 *    fresh so "use this time" never silently reads 0.
 */
(function () {
    'use strict';

    var CFG = window.MOMENT_EDITOR || {};
    var HOST = String(CFG.host || '');
    var CHAN = String(CFG.channel || '').toLowerCase();
    var VOD = CFG.vod || null;
    var VOD_ID = String(CFG.vodId || '');
    var DUR_TOTAL = Number(VOD && VOD.duration_s) || 0;
    if (!VOD || !VOD_ID) return; // empty state rendered server-side

    // ------- helpers ---------------------------------------------------------
    function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
    function clock(s) {
        s = Math.max(0, Math.floor(s || 0));
        var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
        var mm = String(m).padStart(2, '0'), ss = String(x).padStart(2, '0');
        return h ? h + ':' + mm + ':' + ss : mm + ':' + ss;
    }
    function parseTime(str) {
        var s = String(str || '').trim();
        if (!s) return NaN;
        if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
        var m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:\.\d+)?$/.exec(s);
        if (m) return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
        var h = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(s);
        if (h && (h[1] || h[2] || h[3])) return (Number(h[1]) || 0) * 3600 + (Number(h[2]) || 0) * 60 + (Number(h[3]) || 0);
        return NaN;
    }
    function $id(id) { return document.getElementById(id); }

    // ------- state -----------------------------------------------------------
    var state = {
        vod: VOD,
        channel: CHAN,
        anchor: VOD.created_at || null,
        start: clampStart(Number.isFinite(Number(CFG.start)) ? Math.max(0, Math.floor(Number(CFG.start))) : 30),
        dur: Math.max(5, Math.round(Number(CFG.dur) || 30)),
        configured: Boolean(CFG.configured),
    };
    function clampStart(s) {
        if (!(DUR_TOTAL > 0)) return Math.max(0, s);
        return Math.min(Math.max(0, s), Math.max(0, DUR_TOTAL - 5));
    }

    var player = null;        // single Twitch.Player instance
    var playerReady = false;
    var lastKnownTime = 0;    // most recent playhead we've seen
    var hasMoved = false;     // the video ever played/seeked past 0:00
    var previewMode = false;  // ▶ preview window: auto-pause at start+dur
    var tickTimer = null;
    var noteTimer = null;
    var chatTimer = null;
    var loadTimer = null;

    function setNote(txt, isErr) {
        var el = $id('playernote');
        if (!el) return;
        el.textContent = txt || '';
        el.style.color = isErr ? '#b60076' : '#6b7280';
        if (noteTimer) clearTimeout(noteTimer);
        if (txt) noteTimer = setTimeout(function () { el.textContent = ''; }, 6000);
    }

    // ------- embed + player (single instance) --------------------------------
    function loadEmbedScript(cb) {
        if (window.Twitch && window.Twitch.Player) { cb(); return; }
        var s = document.createElement('script');
        s.src = 'https://player.twitch.tv/js/embed/v1.js';
        s.async = true;
        s.onload = function () { cb(); };
        s.onerror = function () { setNote('could not load the Twitch embed script — check your connection', true); };
        document.head.appendChild(s);
    }

    function createPlayer() {
        var el = $id('vc-embed');
        // Force real layout BEFORE constructing the embed: Twitch's autoplay
        // gate requires the container to be visible with a real size.
        void el.offsetWidth;
        loadEmbedScript(function () {
            var opts = { video: VOD_ID, parent: HOST, muted: true, width: '100%', height: '100%' };
            try {
                player = new window.Twitch.Player(el, opts);
            } catch (e) {
                setNote('could not start the Twitch player: ' + (e && e.message), true);
                return;
            }
            player.addEventListener(window.Twitch.Player.READY, function () {
                playerReady = true;
                startTicker();
                try { player.seek(state.start); } catch (e) { /* ignore */ }
            });
            player.addEventListener(window.Twitch.Player.PLAY, function () { hasMoved = true; startTicker(); });
            player.addEventListener(window.Twitch.Player.PLAYING, function () { hasMoved = true; startTicker(); });
            player.addEventListener(window.Twitch.Player.PAUSE, function () { });
            player.addEventListener(window.Twitch.Player.ENDED, function () { stopTicker(); lastKnownTime = DUR_TOTAL; renderTimeline(); });
            player.addEventListener(window.Twitch.Player.ERROR, function () {
                setNote('the player errored — this VOD is likely sub-only/private; use the "watch on Twitch ↗" link', true);
            });
        });
    }

    function playerNow() {
        if (!player || !playerReady) return lastKnownTime;
        try {
            var t = Number(player.getCurrentTime());
            if (Number.isFinite(t) && t >= 0) return t;
        } catch (e) { /* ignore */ }
        return lastKnownTime;
    }
    function playerSeek(secs) {
        if (!player || !playerReady) return false;
        try { player.seek(Math.max(0, Math.min(Number.isFinite(secs) ? secs : 0, DUR_TOTAL || Infinity))); return true; } catch (e) { return false; }
    }

    // ------- playhead ticker (timeline + window preview + lastKnownTime) -----
    function startTicker() {
        if (tickTimer) return;
        tickTimer = setInterval(function () {
            if (!player || !playerReady) return;
            var t = playerNow();
            lastKnownTime = t;
            if (t > 0.05) hasMoved = true;
            renderTimeline();
            // Window preview: auto-pause the instant we reach start+dur.
            if (previewMode && t >= state.start + state.dur) {
                previewMode = false;
                try { player.pause(); } catch (e) { /* ignore */ }
                setNote('✓ window complete — that is your cut (' + clock(state.dur) + ')');
            }
        }, 300);
    }
    function stopTicker() { if (tickTimer) { clearInterval(tickTimer); tickTimer = null; } }

    // ------- timeline --------------------------------------------------------
    function renderTimeline() {
        var band = $id('win-band'), ph = $id('win-playhead'), ro = $id('win-readout'), tot = $id('win-total');
        if (!band || !ro) return;
        var total = DUR_TOTAL;
        if (!(total > 0)) { band.style.left = '0'; band.style.width = '0'; ph.style.left = '0'; ro.textContent = ''; tot.textContent = ''; return; }
        var s = Math.min(Math.max(0, state.start), total);
        var e = Math.min(Math.max(s, s + state.dur), total);
        var t = Math.min(Math.max(0, lastKnownTime), total);
        band.style.left = (s / total * 100) + '%';
        band.style.width = Math.max(0, (e - s) / total * 100) + '%';
        ph.style.left = (t / total * 100) + '%';
        tot.textContent = 'VOD ' + clock(0) + '–' + clock(total);
        if (t < s) ro.textContent = '→ window starts at ' + clock(s);
        else if (t < e) ro.textContent = '◉ ' + clock(t - s) + ' / ' + clock(state.dur) + ' in window';
        else ro.textContent = '✓ window complete (' + clock(state.dur) + ')' + (previewMode ? '' : ' — window is ' + clock(s) + '–' + clock(e));
    }

    // ------- window (start/dur fields feed the band + clock + chat check) ----
    function curStart() { var p = parseTime($id('vc-start').value); return isNaN(p) ? NaN : p; }
    function curDur() {
        var v = $id('vc-dur');
        if (!v) return 30;
        var raw = String(v.value || '').trim();
        if (!raw) return state.dur;
        var p = parseTime(raw);
        if (isNaN(p)) return state.dur;
        var remaining = DUR_TOTAL ? Math.max(5, DUR_TOTAL - (isNaN(curStart()) ? state.start : curStart())) : 86400;
        return Math.min(Math.max(5, Math.round(p)), remaining);
    }
    function syncFields() {
        var input = $id('vc-start'); if (input) input.value = clock(state.start);
        var dur = $id('vc-dur'); if (dur) dur.value = String(state.dur);
    }
    // Keep the address bar a true reproduction of the workspace (state-is-URL;
    // replaceState so Back/Forward still just leave the editor).
    function syncUrl() {
        try {
            var s = curStart();
            if (isNaN(s)) s = state.start;
            var d = state.dur;
            var u = '/warden/moment-editor?channel=' + encodeURIComponent(state.channel) +
                '&vod=' + encodeURIComponent(VOD_ID) +
                '&start=' + encodeURIComponent(String(Math.max(0, Math.floor(s)))) +
                '&dur=' + encodeURIComponent(String(Math.max(5, Math.round(d))));
            history.replaceState(null, '', u);
        } catch (e) { /* ignore */ }
    }
    function updateClock() {
        var el = $id('vc-clock');
        if (!el) return;
        var s = curStart();
        if (isNaN(s)) { el.innerHTML = 'start: enter a time'; updateEst(); scheduleChatCheck(); return; }
        var e = s + curDur();
        var max = DUR_TOTAL;
        if (max && e > max) e = max;
        var txt = 'VOD window: <strong>' + clock(s) + '–' + clock(e) + '</strong> (' + (e - s) + 's)';
        if (state.anchor) {
            var a = new Date(state.anchor);
            if (!isNaN(a.getTime())) {
                var from = new Date(a.getTime() + s * 1000);
                var to = new Date(a.getTime() + e * 1000);
                txt += ' · ⏰ ~' + from.toISOString().slice(11, 19) + '–' + to.toISOString().slice(11, 19) + ' UTC';
                if (from.toLocaleDateString() !== to.toLocaleDateString()) txt += ' (' + from.toLocaleDateString() + '→' + to.toLocaleDateString() + ')';
                else txt += ' · ' + from.toLocaleString().replace(/:\d\d /, ' ');
            }
        }
        el.innerHTML = txt;
        if (max && s > max) el.innerHTML += ' <span style="color:#b60076;">(past the end — Scribe will clamp)</span>';
        updateEst();
        renderTimeline();
        scheduleChatCheck();
    }
    function updateEst() {
        var el = $id('vc-est');
        if (!el) return;
        var s = curStart();
        if (isNaN(s)) { el.textContent = ''; return; }
        var secs = Math.min(curDur(), Math.max(0, (DUR_TOTAL || 0) - s));
        secs = Math.max(0, secs);
        var q = $id('vc-quality');
        el.innerHTML = '⤓ est. ' + (q && q.value === '1080p' ? '~8–14' : '~3–7') + ' MB · ~' + Math.max(5, Math.round(secs / 6)) + 's';
    }
    function scheduleChatCheck() {
        if (chatTimer) clearTimeout(chatTimer);
        chatTimer = setTimeout(chatCheck, 350);
    }
    function chatCheck() {
        chatTimer = null;
        var el = $id('vc-chatcheck');
        if (!el) return;
        if (!state.anchor) { el.innerHTML = ''; return; }
        var s = curStart();
        if (isNaN(s)) { el.innerHTML = ''; return; }
        var a = new Date(Date.parse(state.anchor));
        if (isNaN(a.getTime())) { el.innerHTML = ''; return; }
        var fromMs = a.getTime() + s * 1000, toMs = a.getTime() + (s + curDur()) * 1000;
        fetch('/api/admin/vod-clips/chat-check?channel=' + encodeURIComponent(state.channel) +
            '&from=' + encodeURIComponent(new Date(fromMs).toISOString()) +
            '&to=' + encodeURIComponent(new Date(toMs).toISOString()),
            { credentials: 'same-origin', headers: { Accept: 'application/json' } })
            .then(function (r) { return r.json(); })
            .then(function (d) {
                if (!d || !d.ok || typeof d.count !== 'number') { el.innerHTML = ''; return; }
                if (d.count > 0) {
                    el.innerHTML = '💬 <strong>' + d.count + '</strong> msg' + (d.count === 1 ? '' : 's') + ' captured in this window';
                    return;
                }
                var tip;
                if (d.capture && Number.isFinite(d.capture.fromMs) && Number.isFinite(d.capture.toMs)) {
                    if (toMs < d.capture.fromMs) tip = ' — this window predates chat capture for @' + esc(d.channel) + ' (' + esc(new Date(d.capture.fromMs).toISOString().slice(0, 10)) + ')';
                    else if (fromMs > d.capture.toMs) tip = ' — after the last chat captured for @' + esc(d.channel);
                    else tip = ' — captured but quiet';
                } else {
                    tip = ' — no chat captured for @' + esc(d.channel);
                }
                el.innerHTML = '💬 no chat in this window' + tip;
            })
            .catch(function () { el.innerHTML = ''; });
    }

    // ------- two-way time control --------------------------------------------
    // Player -> field: pull live, pause, freeze the frame.
    $id('vc-usenow').addEventListener('click', function () {
        if (!playerReady) { setNote('the player is still loading — give it a second'); return; }
        var t = playerNow();
        if (!(t >= 0)) { setNote('could not read the player time', true); return; }
        if (!hasMoved && t <= 0.05) { setNote('press ▶ preview (or the player&rsquo;s own play) to move past 0:00 first'); return; }
        try { if (player && player.pause) player.pause(); } catch (e) { /* ignore */ }
        state.start = clampStart(Math.floor(t));
        syncFields();
        updateClock();
        syncUrl();
        setNote('⚡ start = ' + clock(state.start) + ' (paused)');
    });

    // Field -> player: ▶ preview window (seek to start, play, auto-pause at end).
    $id('vc-preview').addEventListener('click', function () {
        var s = curStart();
        if (isNaN(s)) { setNote('enter a valid start first', true); return; }
        s = clampStart(s);
        state.start = s; syncFields();
        if (!playerSeek(s)) { setNote('the player is still loading — give it a second'); return; }
        previewMode = true;
        try { player.play(); } catch (e) { /* ignore */ }
        setNote('watching ' + clock(s) + '–' + clock(s + curDur()) + ' — auto-pauses at the end');
    });

    // Type-to-seek: a complete valid time + pause in typing jumps the player.
    var typeTimer = null;
    $id('vc-start').addEventListener('input', function () {
        var p = parseTime(this.value);
        updateClock();
        if (isNaN(p)) return;
        if (loadTimer) clearTimeout(loadTimer);
        loadTimer = setTimeout(function () {
            if (!playerSeek(p)) return;
            previewMode = false;
            try { if (player && player.pause) player.pause(); } catch (e) { /* ignore */ }
            syncUrl();
        }, 500);
    });
    $id('vc-start').addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
            e.preventDefault();
            var p = parseTime(this.value);
            if (!isNaN(p)) { if (loadTimer) clearTimeout(loadTimer); if (playerSeek(p)) { try { player.pause(); } catch (err) { /* ignore */ } } syncUrl(); }
        }
    });

    // Nudge buttons: start nudges move the field AND the player (paused).
    document.addEventListener('click', function (e) {
        var b = e.target.closest ? e.target.closest('[data-nudge]') : null;
        if (b) {
            var s = curStart();
            if (isNaN(s)) return;
            s = clampStart(s + Number(b.getAttribute('data-nudge')));
            state.start = s; syncFields(); updateClock();
            playerSeek(s);
            syncUrl();
            return;
        }
        var d = e.target.closest ? e.target.closest('[data-durnudge]') : null;
        if (d) {
            var cur = curDur();
            cur = Math.max(5, cur + Number(d.getAttribute('data-durnudge')));
            state.dur = cur; $id('vc-dur').value = String(cur); updateClock();
            syncUrl();
            return;
        }
        var pr = e.target.closest ? e.target.closest('.vc-dur') : null;
        if (pr) {
            state.dur = Number(pr.getAttribute('data-sec')) || 30;
            $id('vc-dur').value = String(state.dur);
            updateClock();
            syncUrl();
        }
    });

    // Custom duration: typed (debounced + Enter) or nudged, clamped.
    var durTimer = null;
    $id('vc-dur').addEventListener('input', function () {
        if (durTimer) clearTimeout(durTimer);
        durTimer = setTimeout(function () {
            durTimer = null;
            var v = $id('vc-dur').value;
            var p = parseTime(v);
            if (isNaN(p)) return;
            state.dur = Math.max(5, Math.round(p));
            updateClock();
            syncUrl();
        }, 400);
    });
    $id('vc-dur').addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
            e.preventDefault();
            var p = parseTime(this.value);
            if (!isNaN(p)) { state.dur = Math.max(5, Math.round(p)); updateClock(); syncUrl(); }
        }
    });

    // ------- cut -----------------------------------------------------------
    function pollJobUntilTerminal(id, box) {
        return new Promise(function (resolve) {
            var attempts = 0;
            (function tick() {
                fetch('/api/admin/vod-clips/jobs/' + encodeURIComponent(id), { credentials: 'same-origin', headers: { Accept: 'application/json' } })
                    .then(function (r) { return r.json(); })
                    .then(function (d) {
                        var row = d.row || {};
                        var status = row.status || '';
                        if (status === 'completed' || status === 'failed' || status === 'cancelled') { resolve(row); return; }
                        var label = status || 'queued';
                        box.innerHTML = '<div class="recap-status" style="font-size:0.85em; color:#6b7280;">' + esc(label) + (typeof row.progress === 'number' ? ' · ' + Math.round(row.progress * 100) + '%' : '') + '…</div>';
                        attempts += 1;
                        setTimeout(tick, 1500);
                    })
                    .catch(function (e) { attempts += 1; if (attempts > 90) { resolve(null); return; } setTimeout(tick, 1500); });
            })();
        });
    }
    $id('vc-cut').addEventListener('click', function () {
        var s = curStart();
        if (isNaN(s)) { setNote('enter a valid start first', true); return; }
        if (!state.configured) { setNote('Scribe is not configured — cuts can&rsquo;t start (see the header)', true); return; }
        var body = {
            channel: state.channel,
            vodId: VOD_ID,
            start: s,
            end: s + curDur(),
            quality: $id('vc-quality').value,
            precise: $id('vc-exact').checked,
            transcribe: $id('vc-transcribe').checked,
            title: $id('vc-title').value.trim(),
        };
        var box = $id('vc-progress');
        box.hidden = false;
        box.innerHTML = '<div class="recap-status" style="font-size:0.85em; color:#6b7280;">submitting to Scribe…</div>';
        var cutBtn = $id('vc-cut');
        cutBtn.disabled = true;
        fetch('/api/admin/vod-clips', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
            .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
            .then(function (r) {
                if (!r.ok) throw new Error((r.d && r.d.error) || 'could not start the cut');
                return r.d.id;
            })
            .then(function (id) {
                box.innerHTML = '<div class="recap-status" style="font-size:0.85em; color:#6b7280;">cut started — watching…</div>';
                return pollJobUntilTerminal(id, box);
            })
            .then(function (row) {
                var st = String((row && row.status) || '');
                if (st === 'completed') {
                    box.innerHTML = '<div class="recap-status" style="font-size:0.85em; color:#16a34a;">✓ cut finished — <a href="' + esc('/warden/vod-clips?channel=' + encodeURIComponent(state.channel)) + '">new moment on the Moments page ↗</a> (cut another from here anytime)</div>';
                } else if (st === 'failed') {
                    box.innerHTML = '<div class="recap-status" style="font-size:0.85em; color:#b60076;">✖ cut failed: ' + esc((row && (row.error_code || row.error)) || 'unknown') + ' — see the Moments card</div>';
                } else {
                    box.innerHTML = '<div class="recap-status" style="font-size:0.85em; color:#b45309;">cut ended ' + esc(st) + ' — see the Moments page</div>';
                }
                cutBtn.disabled = false;
            })
            .catch(function (err) {
                cutBtn.disabled = false;
                box.innerHTML = '<div class="recap-status" style="font-size:0.85em; color:#b60076;">' + esc((err && err.message) || 'failed') + '</div>';
            });
    });

    // ------- init ------------------------------------------------------------
    $id('vc-title').value = '';
    syncFields();
    updateClock();
    renderTimeline();
    createPlayer();
})();
