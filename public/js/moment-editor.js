/* Moment cutter editor (standalone page /warden/moment-editor).
 *
 * Owns the Twitch JS embed, the live window timeline + window preview, the
 * two-way time control (⚡ use this time pulls + pauses; typing/nudging edit
 * the window), the chat pre-check, and the Scribe cut + poll. Configured via
 * window.MOMENT_EDITOR { host, channel, vod, start, dur, configured }.
 *
 * ARCHITECTURE (see goals/moment-editor-page.md §10):
 *  - ONE source of truth: state = { start, dur, playhead, zoomAnchor }.
 *    lastKnownTime -> state.playhead; the trim-view centre is state.zoomAnchor.
 *  - The ONLY writers are the mutators below: applyWindow(), scrubTo(),
 *    seekVideo(), and the player event handlers. Nothing else touches those
 *    fields, so the two tracks can never disagree.
 *  - Both strips, the input fields, the clock readout and the URL are PURE
 *    projections of state, written in publishWindow()/publishPlayhead().
 *  - The video's position is poked in exactly ONE place: seekVideo().
 *  - Fields are bound to the window: typing edits the window (and the player
 *    seeks there); the field is written back canonically, never a parallel
 *    value.
 *  - one player per page load; visible-on-load + reflow so Twitch's
 *    "style visibility" autoplay gate passes.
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
    function clampNum(x, lo, hi) { return Math.min(Math.max(lo, x), Math.max(lo, hi)); }

    // Cut-window constants: a moment is a slice, never a whole VOD.
    var MIN_DUR = 5;              // shortest window (seconds)
    var MAX_MOMENT_DUR = 15 * 60; // longest window (seconds) — long highlights, not the stream
    function maxDurFor(remaining) {
        return Math.min(MAX_MOMENT_DUR, Math.max(MIN_DUR, remaining));
    }

    // ------- state -----------------------------------------------------------
    // state.start / state.dur  = the cut window (VOD seconds).
    // state.playhead           = the video position (one shared number).
    // state.zoomAnchor         = centre override for the trim view (overview
    //                            scrubs); null = centre on the window.
    // state.anchor             = VOD wall-clock created_at (chat pre-check).
    var state = {
        vod: VOD,
        channel: CHAN,
        anchor: VOD.created_at || null,
        start: 30,
        dur: Math.max(5, Math.round(Number(CFG.dur) || 30)),
        playhead: 0,
        zoomAnchor: null,
        configured: Boolean(CFG.configured),
    };
    if (Number.isFinite(Number(CFG.start))) state.start = Math.max(0, Math.floor(Number(CFG.start)));
    if (DUR_TOTAL > 0) {
        state.start = clampNum(state.start, 0, Math.max(0, DUR_TOTAL - state.dur));
        state.dur = clampNum(state.dur, MIN_DUR, maxDurFor(DUR_TOTAL - state.start));
    }

    var player = null;        // single Twitch.Player instance
    var playerReady = false;
    var playing = false;      // player is actually playing (PAUSE clears)
    var hasMoved = false;     // the video ever played/seeked past 0:00
    var previewMode = false;  // ▶ preview window: auto-pause at start+dur
    var tickTimer = null;
    var noteTimer = null;
    var chatTimer = null;
    var loadTimer = null;
    var pendingSeek = null;   // a user seek requested before the player was ready
    var nudgeTimer = null;    // brief play->pause nudge that forces a paused seek
    var dragging = null;      // { track, mode, grab, last, from, playhead }
    var cappedNoted = false;  // one-time "window capped" note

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
                // A seek requested before the player finished loading lands here.
                var target = (typeof pendingSeek === 'number' && isFinite(pendingSeek)) ? pendingSeek : state.start;
                pendingSeek = null;
                try { player.seek(target); } catch (e) { /* ignore */ }
                state.playhead = target;
                refreshViews();
            });
            player.addEventListener(window.Twitch.Player.PLAY, function () { playing = true; hasMoved = true; startTicker(); });
            player.addEventListener(window.Twitch.Player.PLAYING, function () { playing = true; hasMoved = true; startTicker(); });
            player.addEventListener(window.Twitch.Player.PAUSE, function () { playing = false; });
            player.addEventListener(window.Twitch.Player.ENDED, function () { playing = false; stopTicker(); state.playhead = DUR_TOTAL; refreshViews(); });
            player.addEventListener(window.Twitch.Player.ERROR, function () {
                setNote('the player errored — this VOD is likely sub-only/private; use the "watch on Twitch ↗" link', true);
            });
        });
    }

    function playerNow() {
        if (!player || !playerReady) return state.playhead;
        try {
            var t = Number(player.getCurrentTime());
            if (Number.isFinite(t) && t >= 0) return t;
        } catch (e) { /* ignore */ }
        return state.playhead;
    }
    function playerSeek(secs) {
        if (!player || !playerReady) return false;
        try { player.seek(Math.max(0, Math.min(Number.isFinite(secs) ? secs : 0, DUR_TOTAL || Infinity))); return true; } catch (e) { return false; }
    }

    // ------- THE single video-poke -------------------------------------------
    // Every request to move the video flows through here: it remembers the
    // request when the player isn't ready, applies the paused-seek play-nudge
    // (the embed can silently DROP a paused seek), reports, and keeps the
    // shared playhead in step (state.playhead = secs — the "wherever the video
    // is sought, the playhead follows" rule lives in exactly one place).
    function seekVideo(secs, endPaused, quiet) {
        secs = Math.max(0, Math.min(Number.isFinite(secs) ? secs : 0, DUR_TOTAL || Infinity));
        if (!player || !playerReady) {
            pendingSeek = secs;
            if (!quiet) setNote('the player is still loading — I\u2019ll jump there as soon as it\u2019s ready');
            return false;
        }
        try {
            if (playing || endPaused === false) {
                player.seek(secs);       // already playing (or the caller plays): plain seek
            } else {
                player.seek(secs);
                if (nudgeTimer) { clearTimeout(nudgeTimer); nudgeTimer = null; }
                player.play();
                nudgeTimer = setTimeout(function () {
                    nudgeTimer = null;
                    try { if (player && player.pause) player.pause(); } catch (e) { /* ignore */ }
                }, 80);
            }
        } catch (e) { return false; }
        if (!quiet) setNote('⏱ jumped to ' + clock(Math.floor(secs)));
        state.playhead = secs;
        refreshViews();
        return true;
    }

    // ------- playhead ticker (timeline + window preview) ---------------------
    // While playing the player's clock wins; while paused OUR value is
    // authoritative (a stale getCurrentTime() right after a pause+seek would
    // snap the playhead back). Playhead-only work -> publishPlayhead(): never
    // fields, never the URL, never a chat fetch.
    function startTicker() {
        if (tickTimer) return;
        tickTimer = setInterval(function () {
            if (!player || !playerReady) return;
            if (playing) {
                var t = playerNow();
                if (Number.isFinite(t) && t >= 0) {
                    state.playhead = t;
                    if (t > 0.05) hasMoved = true;
                }
            }
            publishPlayhead();
            // Window preview: auto-pause the instant we reach start+dur.
            if (previewMode && state.playhead >= state.start + state.dur) {
                previewMode = false;
                playing = false;
                try { player.pause(); } catch (e) { /* ignore */ }
                setNote('✓ window complete — that is your cut (' + clock(state.dur) + ')');
            }
        }, 300);
    }
    function stopTicker() { if (tickTimer) { clearInterval(tickTimer); tickTimer = null; } }

    // ------- interactive two-track timeline (pure projections of state) ------
    var TL_COARSE = [60, 120, 300, 600, 900, 1800, 3600, 7200];
    var TL_FINE = [1, 5, 10, 15, 30, 60, 120, 300];
    var tlViews = { overview: { a: 0, b: 0 }, zoom: { a: 0, b: 0 } };
    var tlWidth = 600;
    var lastView = { overview: '', zoom: '' };

    // Pick the ladder interval whose pixel spacing lands closest to ~1.5×
    // minSep: wide enough to read, dense enough that there's always labels —
    // never a flood (the old "break on first failure" picked 1s/60s on sparse
    // views) and never an empty track.
    function pickInterval(span, widthPx, ladder, minSep) {
        var pxPer = widthPx / (span > 0 ? span : 1);
        var best = ladder[0];
        var bestDist = Infinity;
        var target = 1.5 * minSep;
        for (var i = 0; i < ladder.length; i++) {
            var spacing = ladder[i] * pxPer;
            var dist = Math.abs(spacing - target);
            if (dist < bestDist) { bestDist = dist; best = ladder[i]; }
        }
        return best;
    }
    function clockLabel(secs) {
        secs = Math.max(0, Math.floor(secs || 0));
        var h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60), x = secs % 60;
        var mm = String(m).padStart(2, '0'), ss = String(x).padStart(2, '0');
        return h ? h + ':' + mm + ':' + ss : mm + ':' + ss;
    }
    function timeToPx(track, secs) {
        var v = tlViews[track];
        if (!(v.b > v.a)) return 0;
        return clampNum((secs - v.a) / (v.b - v.a), 0, 1) * tlWidth;
    }
    function pxToTime(track, x) {
        var v = tlViews[track];
        return v.a + (x / (tlWidth || 1)) * (v.b - v.a);
    }
    function viewKey(v) { return v.a + '/' + v.b; }

    // The trim track's view is self-derived: the window keeps ~60% of the width
    // and the context ~20% per side, with a ~120px floor (narrow = zoom in,
    // wide = more context; no knob). state.zoomAnchor (set by overview scrubs)
    // temporarily centres the view on the playhead instead.
    function computeViews() {
        var total = DUR_TOTAL || 0;
        var s = Math.min(Math.max(0, state.start), total);
        var e = Math.min(total, s + state.dur);
        tlViews.overview = { a: 0, b: total };
        var w = tlWidth || 600;
        var ctxPx = Math.max(120, 0.2 * w);
        var bandPx = Math.max(80, w - 2 * ctxPx);
        var scale = bandPx / Math.max(1, state.dur);
        var ctx = ctxPx / scale;
        var span = state.dur + 2 * ctx;
        var cx = s + state.dur / 2;
        if (state.zoomAnchor != null && Number.isFinite(state.zoomAnchor)) cx = state.zoomAnchor;
        var a = cx - span / 2, b = cx + span / 2;
        if (a < 0) { b -= a; a = 0; }
        if (b > total) { a -= (b - total); b = total; }
        a = Math.max(0, a); b = Math.min(total, b);
        if (!(b > a)) { a = Math.max(0, s - 5); b = Math.min(total, e + 5); }
        tlViews.zoom = { a: Math.max(0, a), b: Math.min(total, b) };
    }

    function drawTicks(el, view, width, fine) {
        el.innerHTML = '';
        var span = view.b - view.a;
        var ladder = fine ? TL_FINE : TL_COARSE;
        var minSep = fine ? 110 : 140; // bigger gaps so labels actually read
        if (!(span > 0 && width > 0)) return;
        var ifx = pickInterval(span, width, ladder, minSep);
        var pxPer = width / span;
        var minorEvery = ifx / 5;
        var startAt = Math.ceil(view.a / ifx) * ifx;
        var frag = document.createDocumentFragment();
        for (var ts = startAt; ts <= view.b + 1e-6; ts += ifx) {
            var x = (ts - view.a) / span * width;
            var mj = document.createElement('div');
            mj.className = 'tl-tick';
            mj.style.left = x + 'px';
            frag.appendChild(mj);
            var lb = document.createElement('div');
            lb.className = 'tl-tick-label';
            lb.style.left = Math.min(Math.max(2, x + 4), Math.max(2, width - 76)) + 'px';
            lb.textContent = clockLabel(ts);
            frag.appendChild(lb);
            if (ts + minorEvery <= view.b + 1e-6 && minorEvery * pxPer >= 6) {
                for (var k = 1; k < 5; k++) {
                    var mx = x + minorEvery * k * pxPer;
                    if (mx > width) break;
                    var mi = document.createElement('div');
                    mi.className = 'tl-tick minor';
                    mi.style.left = mx + 'px';
                    frag.appendChild(mi);
                }
            }
        }
        el.appendChild(frag);
    }

    // Markers + readout + a11y — reads state ONLY. Both tracks from the same
    // numbers in the same pass: they structurally cannot disagree.
    function updateMarkers() {
        var total = DUR_TOTAL || 0;
        var s = Math.min(Math.max(0, state.start), total);
        var e = Math.min(total, s + state.dur);
        var t = Math.min(Math.max(0, state.playhead), total);
        var keys = ['overview', 'zoom'];
        for (var i = 0; i < keys.length; i++) {
            var key = keys[i];
            var trackEl = document.querySelector('.tl-' + key);
            if (!trackEl) continue;
            var v = tlViews[key];
            var band = trackEl.querySelector('.tl-band');
            var edL = trackEl.querySelector('.tl-edge-start');
            var edR = trackEl.querySelector('.tl-edge-end');
            var chipL = edL ? edL.querySelector('.tl-chip') : null;
            var chipR = edR ? edR.querySelector('.tl-chip') : null;
            var ph = trackEl.querySelector('.tl-playhead');
            var ls = Math.max(v.a, s), le = Math.min(v.b, e);
            var visible = le > ls;
            if (band) {
                band.style.display = visible ? '' : 'none';
                if (visible) {
                    band.style.left = timeToPx(key, ls) + 'px';
                    band.style.width = Math.max(0, timeToPx(key, le) - timeToPx(key, ls)) + 'px';
                }
            }
            var ks = timeToPx(key, s), ke = timeToPx(key, e);
            if (edL) { edL.style.display = (s >= v.a && s <= v.b) ? '' : 'none'; if (s >= v.a && s <= v.b) edL.style.left = ks + 'px'; }
            if (edR) { edR.style.display = (e >= v.a && e <= v.b) ? '' : 'none'; if (e >= v.a && e <= v.b) edR.style.left = ke + 'px'; }
            if (chipL) chipL.textContent = clock(s);
            if (chipR) chipR.textContent = clock(e);
            if (ph) {
                if (t >= v.a && t <= v.b) { ph.style.display = ''; ph.style.left = timeToPx(key, t) + 'px'; }
                else ph.style.display = 'none';
            }
        }
        var ro = $id('win-readout'), tot = $id('win-total');
        if (ro) {
            if (t < s) ro.textContent = '→ window starts at ' + clock(s);
            else if (t < e) ro.textContent = '◉ ' + clock(t - s) + ' / ' + clock(state.dur) + ' in window';
            else ro.textContent = '✓ window complete (' + clock(state.dur) + ')' + (previewMode ? '' : ' — window is ' + clock(s) + '–' + clock(e));
        }
        if (tot) tot.textContent = 'VOD ' + clock(0) + '–' + clock(total);
        var ov = document.querySelector('.tl-overview');
        if (ov) { ov.setAttribute('aria-valuemin', '0'); ov.setAttribute('aria-valuemax', String(Math.round(total))); ov.setAttribute('aria-valuenow', String(Math.round(t))); ov.setAttribute('aria-valuetext', clock(t) + ' of ' + clock(total)); }
        var zm = document.querySelector('.tl-zoom');
        if (zm) { zm.setAttribute('aria-valuemin', '0'); zm.setAttribute('aria-valuemax', String(Math.round(total))); zm.setAttribute('aria-valuenow', String(Math.round(t))); zm.setAttribute('aria-valuetext', clock(t) + ', window ' + clock(s) + '–' + clock(e)); }
    }

    // Recompute the views; redraw ticks ONLY when a view actually changed;
    // then refresh all markers. Cheap enough to run on the 300ms ticker.
    function refreshViews() {
        computeViews();
        var ovK = viewKey(tlViews.overview), zmK = viewKey(tlViews.zoom);
        if (ovK !== lastView.overview || zmK !== lastView.zoom) {
            lastView.overview = ovK;
            lastView.zoom = zmK;
            var ot = document.querySelector('.tl-overview');
            if (ot && ot.clientWidth > 0) tlWidth = ot.clientWidth;
            drawTicks(document.querySelector('.tl-overview .tl-ticks'), tlViews.overview, tlWidth, false);
            drawTicks(document.querySelector('.tl-zoom .tl-ticks'), tlViews.zoom, tlWidth, true);
        }
        updateMarkers();
    }

    // ------- the two publishes -----------------------------------------------
    // Fields are bound to the window (canonical clock(start) / seconds).
    function writeFields() {
        var fi = $id('vc-start'); if (fi) fi.value = clock(state.start);
        var fd = $id('vc-dur'); if (fd) fd.value = String(state.dur);
    }
    function writeClockLine() {
        var el = $id('vc-clock');
        if (!el) return;
        var s = state.start, d = state.dur, e = s + d;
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
        // est. size / time
        var est = $id('vc-est');
        if (est) {
            var secs = Math.min(d, Math.max(0, (DUR_TOTAL || 0) - s));
            secs = Math.max(0, secs);
            var q = $id('vc-quality');
            est.innerHTML = '⤓ est. ' + (q && q.value === '1080p' ? '~8–14' : '~3–7') + ' MB · ~' + Math.max(5, Math.round(secs / 6)) + 's';
        }
    }
    function syncUrl() {
        try {
            var u = '/warden/moment-editor?channel=' + encodeURIComponent(state.channel) +
                '&vod=' + encodeURIComponent(VOD_ID) +
                '&start=' + encodeURIComponent(String(Math.max(0, Math.floor(state.start)))) +
                '&dur=' + encodeURIComponent(String(Math.max(5, Math.round(state.dur))));
            history.replaceState(null, '', u);
        } catch (e) { /* ignore */ }
    }
    // Window-level publish: everything (fields, views, clock, URL, chat check).
    // opts.url === false skips the address-bar rewrite (mid-drag only).
    function publishWindow(opts) {
        opts = opts || {};
        writeFields();
        refreshViews();
        writeClockLine();
        if (opts.url !== false) syncUrl();
        scheduleChatCheck();
    }
    // Playhead-level publish: markers only (no fields/URL/chat — the ticker
    // must never fight typing or rewrite the address bar).
    function publishPlayhead() {
        refreshViews();
    }

    // ------- window mutator (THE only writer of start/dur) -------------------
    // Any window edit recentres the trim view on the window (zoomAnchor = null,
    // the caller seeking/scrubbing elsewhere sets it explicitly), cancels the
    // running preview, and — if the START moved — seeks the video there so the
    // playhead follows the window (policy: the video follows the window).
    // opts: { url:false } skips the replaceState (mid-drag); { seek:false } lets
    // the drag loop do its own throttled plain seeks (no nudge per move).
    function applyWindow(patch, opts) {
        opts = opts || {};
        var prevStart = state.start;
        var total = DUR_TOTAL || 0;
        previewMode = false;
        state.zoomAnchor = null;
        if (!(total > 0)) {
            if (patch.start != null) state.start = Math.max(0, Math.round(patch.start));
            if (patch.dur != null) state.dur = clampNum(Math.round(patch.dur), MIN_DUR, MAX_MOMENT_DUR);
        } else {
            var reqDur = patch.dur != null ? Math.round(patch.dur) : state.dur;
            var hiDur = maxDurFor(total - Math.min(state.start, total));
            var nd = clampNum(reqDur, MIN_DUR, hiDur);
            var ns = state.start;
            if (patch.start != null) ns = clampNum(Math.round(patch.start), 0, Math.max(0, total - nd));
            state.start = ns;
            state.dur = nd;
            if (patch.dur != null && nd < reqDur && !cappedNoted) {
                cappedNoted = true;
                setNote('window capped at ' + clock(MAX_MOMENT_DUR));
            }
        }
        publishWindow(opts);
        if (opts.seek !== false && state.start !== prevStart) seekVideo(state.start, true, true); // endPaused, quiet
    }

    // ------- scrub mutator (playhead + optional view pan) --------------------
    // Controllers use this for scrub drags: it moves the shared playhead and,
    // when panning (overview), centres the trim view on the new position.
    function scrubTo(t, pan) {
        t = clampNum(t, 0, DUR_TOTAL || 0);
        state.playhead = t;
        if (pan) state.zoomAnchor = t;
        publishPlayhead();
        hidePreview();
        dragChipShow('⏱ ' + clock(Math.round(t)), t);
    }
    function hidePreview() { previewMode = false; }

    // ------- drag feedback (mode + delta chip, ghost edge, zone highlight) ----
    var flashTimer = null;
    function dragChip() { return document.querySelector('.tl-zoom .tl-dragchip'); }
    function dragChipShow(txt, centerSecs) {
        var c = dragChip();
        if (!c) return;
        c.textContent = txt;
        c.style.display = '';
        c.style.left = timeToPx('zoom', centerSecs) + 'px';
    }
    function chipHide() { var c = dragChip(); if (c) c.style.display = 'none'; }
    function chipFlash(txt) {
        dragChipShow(txt, state.start + state.dur / 2);
        if (flashTimer) clearTimeout(flashTimer);
        flashTimer = setTimeout(chipHide, 900);
    }
    function clearDragFeedback() {
        var zm = document.querySelector('.tl-zoom');
        var ov = document.querySelector('.tl-overview');
        if (zm) {
            var b = zm.querySelector('.tl-band'); if (b) b.classList.remove('tl-active');
            var hL = zm.querySelector('.tl-handle-left'); if (hL) hL.classList.remove('tl-active');
            var hR = zm.querySelector('.tl-handle-right'); if (hR) hR.classList.remove('tl-active');
            var g = zm.querySelector('.tl-ghost'); if (g) g.style.display = 'none';
        }
        if (ov) { var b2 = ov.querySelector('.tl-band'); if (b2) b2.classList.remove('tl-active'); }
        chipHide();
    }
    function updateDragFeedback() {
        var ng = dragging;
        if (!ng || ng.mode === 'scrub') return; // scrub updates happen via the chip
        var s = state.start, e = s + state.dur;
        if (ng.mode === 'move') {
            var dm = Math.round(s - ng.from.start);
            dragChipShow('⇔ ' + (dm >= 0 ? '+' : '') + dm + 's', s + state.dur / 2);
        } else if (ng.mode === 'trimL') {
            var d1 = Math.round(s - ng.from.start);
            dragChipShow('≪ start ' + clock(ng.from.start) + ' → ' + clock(s) + ' (' + (d1 >= 0 ? '+' : '') + d1 + 's)', s);
        } else {
            var d2 = Math.round(e - ng.from.end);
            dragChipShow('≫ end ' + clock(ng.from.end) + ' → ' + clock(e) + ' (' + (d2 >= 0 ? '+' : '') + d2 + 's)', e);
        }
    }

    // ------- drag engine (controllers call the mutators only) ----------------
    function pauseForDrag() {
        previewMode = false;
        playing = false;
        try { if (player && player.pause) player.pause(); } catch (e) { /* ignore */ }
    }
    function handleDragMove(t) {
        var ng = dragging;
        if (!ng) return;
        var target;
        if (ng.mode === 'move') { applyWindow({ start: t - ng.grab }, { url: false, seek: false }); updateDragFeedback(); target = state.start; }
        else if (ng.mode === 'trimL') { applyWindow({ start: t }, { url: false, seek: false }); updateDragFeedback(); target = state.start; }
        else if (ng.mode === 'trimR') { applyWindow({ dur: t - state.start }, { url: false, seek: false }); updateDragFeedback(); target = state.start; }
        else { scrubTo(t, ng.track === 'overview'); target = state.playhead; }
        // Throttled plain seek while dragging; the release does the hard one.
        var nowMs = Date.now();
        if (nowMs - ng.last > 120) { ng.last = nowMs; playerSeek(target); }
    }
    function endDrag() {
        var ng = dragging;
        dragging = null;
        if (!ng) return;
        try { if (player && player.pause) player.pause(); } catch (e) { /* ignore */ }
        if (ng.mode === 'scrub') {
            if (state.playhead > 0.05) hasMoved = true;
            seekVideo(state.playhead, true, true);
        } else {
            seekVideo(state.start, true, true);
        }
        syncUrl(); // during the drag we skipped URL writes — commit the final window
        clearDragFeedback();
        if (flashTimer) clearTimeout(flashTimer);
        var s2 = state.start, e2 = s2 + state.dur;
        var txt;
        if (ng.mode === 'scrub') txt = '⏱ ' + clock(Math.round(state.playhead));
        else if (ng.mode === 'move') txt = '⇔ ' + (Math.round(s2 - ng.from.start) >= 0 ? '+' : '') + Math.round(s2 - ng.from.start) + 's';
        else if (ng.mode === 'trimL') txt = '≪ start → ' + clock(s2);
        else txt = '≫ end → ' + clock(e2);
        dragChipShow(txt, s2 + state.dur / 2);
        flashTimer = setTimeout(chipHide, 900);
    }
    function bindTrack(el, key) {
        el.addEventListener('pointerdown', function (ev) {
            if (!(DUR_TOTAL > 0)) return;
            var rect = el.getBoundingClientRect();
            var x = ev.clientX - rect.left;
            var t = pxToTime(key, x);
            pauseForDrag();
            var s = Math.min(Math.max(0, state.start), DUR_TOTAL);
            var e = s + state.dur;
            var ps = timeToPx(key, s), pe = timeToPx(key, e);
            var mode;
            if (key === 'zoom') {
                if (Math.abs(x - ps) <= 11) mode = 'trimL';
                else if (Math.abs(x - pe) <= 11) mode = 'trimR';
                else if (x > ps + 6 && x < pe - 6) mode = 'move';
                else mode = 'scrub';
            } else {
                mode = (x >= ps - 10 && x <= pe + 10) ? 'move' : 'scrub';
            }
            dragging = { track: key, mode: mode, grab: mode === 'move' ? (t - state.start) : 0, last: 0, from: { start: state.start, dur: state.dur, end: s + state.dur } };
            // Zone feedback: highlight the grabbed zone; ghost the original edge.
            clearDragFeedback();
            var ov = document.querySelector('.tl-overview');
            var zm = document.querySelector('.tl-zoom');
            var zmBand = zm ? zm.querySelector('.tl-band') : null;
            var ovBand = ov ? ov.querySelector('.tl-band') : null;
            var ghost = zm ? zm.querySelector('.tl-ghost') : null;
            if (mode === 'move') {
                if (zmBand) zmBand.classList.add('tl-active');
                if (ovBand) ovBand.classList.add('tl-active');
            } else if (mode === 'trimL') {
                var hL = zm ? zm.querySelector('.tl-handle-left') : null;
                if (hL) hL.classList.add('tl-active');
                if (ghost) { ghost.style.display = ''; ghost.style.left = timeToPx('zoom', dragging.from.start) + 'px'; }
            } else if (mode === 'trimR') {
                var hR = zm ? zm.querySelector('.tl-handle-right') : null;
                if (hR) hR.classList.add('tl-active');
                if (ghost) { ghost.style.display = ''; ghost.style.left = timeToPx('zoom', dragging.from.end) + 'px'; }
            }
            try { el.setPointerCapture(ev.pointerId); } catch (e2) { /* ignore */ }
            ev.preventDefault();
            handleDragMove(t);
        });
        el.addEventListener('pointermove', function (ev) {
            if (!dragging) return;
            var rect = el.getBoundingClientRect();
            handleDragMove(pxToTime(dragging.track, ev.clientX - rect.left));
        });
        var end = function () { endDrag(); };
        el.addEventListener('pointerup', end);
        el.addEventListener('pointercancel', end);
        el.addEventListener('lostpointercapture', function () { if (dragging) endDrag(); });
    }
    function bindArrows(el, kind) {
        el.addEventListener('keydown', function (ev) {
            var step = ev.shiftKey ? 5 : 1;
            if (ev.key === 'ArrowLeft') { ev.preventDefault(); applyStep(kind, -step); }
            else if (ev.key === 'ArrowRight') { ev.preventDefault(); applyStep(kind, step); }
            else if (ev.key === 'Home') { ev.preventDefault(); applyStep(kind, -Infinity); }
            else if (ev.key === 'End') { ev.preventDefault(); applyStep(kind, Infinity); }
        });
    }
    function applyStep(kind, d) {
        var snap = { start: state.start, dur: state.dur, end: state.start + state.dur };
        if (kind === 'band') {
            if (d === -Infinity) applyWindow({ start: 0 });
            else if (d === Infinity) applyWindow({ start: Math.max(0, (DUR_TOTAL || 0) - state.dur) });
            else applyWindow({ start: snap.start + d });
        } else if (kind === 'left') {
            applyWindow({ start: d === -Infinity ? 0 : snap.start + d });
        } else {
            if (d === -Infinity) applyWindow({ dur: MIN_DUR });
            else if (d === Infinity) applyWindow({ dur: (DUR_TOTAL || 0) - snap.start });
            else applyWindow({ dur: snap.dur + d });
        }
        var s2 = state.start, e2 = s2 + state.dur;
        var txt;
        if (kind === 'left') {
            var d1 = Math.round(s2 - snap.start);
            txt = '≪ start ' + clock(snap.start) + ' → ' + clock(s2) + ' (' + (d1 >= 0 ? '+' : '') + d1 + 's)';
        } else if (kind === 'right') {
            var d2 = Math.round(e2 - snap.end);
            txt = '≫ end ' + clock(snap.end) + ' → ' + clock(e2) + ' (' + (d2 >= 0 ? '+' : '') + d2 + 's)';
        } else {
            var dm = Math.round(s2 - snap.start);
            txt = dm ? '⇔ ' + (dm >= 0 ? '+' : '') + dm + 's' : '⇔';
        }
        chipFlash(txt);
    }

    // ------- window fields (bound to the window, debounced) -------------------
    // Typing edits the WINDOW (setWindow) and the player seeks there — no more
    // field-vs-state duality, no silent drops.
    function startFromField() {
        var p = parseTime($id('vc-start').value);
        if (!isNaN(p)) { if (loadTimer) { clearTimeout(loadTimer); loadTimer = null; } applyWindow({ start: p }); }
    }
    $id('vc-start').addEventListener('input', function () {
        updateEcho();
        if (loadTimer) clearTimeout(loadTimer);
        loadTimer = setTimeout(startFromField, 500);
    });
    $id('vc-start').addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); startFromField(); }
    });
    function updateEcho() {
        // Light feedback while typing: preview the clock line with the
        // provisional value, without committing state.
        var p = parseTime($id('vc-start').value);
        var el = $id('vc-clock');
        if (el && !isNaN(p)) {
            var s = p, d = state.dur, e = s + d;
            var max = DUR_TOTAL;
            if (max && e > max) e = max;
            el.innerHTML = 'VOD window: <strong>' + clock(s) + '–' + clock(e) + '</strong> (' + (e - s) + 's)' + (max && s > max ? ' <span style="color:#b60076;">(past the end — Scribe will clamp)</span>' : '');
        }
    }

    var durTimer = null;
    $id('vc-dur').addEventListener('input', function () {
        if (durTimer) clearTimeout(durTimer);
        durTimer = setTimeout(function () {
            durTimer = null;
            var p = parseTime($id('vc-dur').value);
            if (!isNaN(p)) applyWindow({ dur: p });
        }, 400);
    });
    $id('vc-dur').addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
            e.preventDefault();
            if (durTimer) { clearTimeout(durTimer); durTimer = null; }
            var p = parseTime($id('vc-dur').value);
            if (!isNaN(p)) applyWindow({ dur: p });
        }
    });

    // ------- two-way time control --------------------------------------------
    // Player -> field: pull live, pause, freeze the frame.
    $id('vc-usenow').addEventListener('click', function () {
        if (!playerReady) { setNote('the player is still loading — give it a second'); return; }
        var t = playerNow();
        if (!(t >= 0)) { setNote('could not read the player time', true); return; }
        if (!hasMoved && t <= 0.05) { setNote('press ▶ preview (or the player&rsquo;s own play) to move past 0:00 first'); return; }
        try { if (player && player.pause) player.pause(); } catch (e) { /* ignore */ }
        state.playhead = t;
        applyWindow({ start: Math.floor(t) });
        setNote('⚡ start = ' + clock(state.start) + ' (paused)');
    });

    // Field -> player: ▶ preview window (play the exact window; auto-pause).
    $id('vc-preview').addEventListener('click', function () {
        var s = state.start;
        if (!playerReady) { pendingSeek = s; setNote('the player is still loading — I\u2019ll jump there as soon as it\u2019s ready'); return; }
        seekVideo(s, false, true); // plain seek: preview's play() takes over
        previewMode = true;
        try { player.play(); } catch (e) { /* ignore */ }
        setNote('watching ' + clock(s) + '–' + clock(s + state.dur) + ' — auto-pauses at the end');
    });

    // Nudge buttons: start nudges move the window (and the video, via
    // applyWindow's policy) — never a separate field value.
    document.addEventListener('click', function (e) {
        var b = e.target.closest ? e.target.closest('[data-nudge]') : null;
        if (b) {
            applyWindow({ start: state.start + Number(b.getAttribute('data-nudge')) });
            return;
        }
        var d = e.target.closest ? e.target.closest('[data-durnudge]') : null;
        if (d) {
            applyWindow({ dur: state.dur + Number(d.getAttribute('data-durnudge')) });
            return;
        }
        var pr = e.target.closest ? e.target.closest('.vc-dur') : null;
        if (pr) {
            applyWindow({ dur: Number(pr.getAttribute('data-sec')) || 30 });
        }
    });

    // ------- chat pre-check ("know before you cut") --------------------------
    // Debounced count of captured chat inside the window's wall-clock range,
    // honest about coverage ("predates capture" / "captured but quiet").
    function scheduleChatCheck() {
        if (chatTimer) clearTimeout(chatTimer);
        chatTimer = setTimeout(chatCheck, 350);
    }
    function chatCheck() {
        chatTimer = null;
        var el = $id('vc-chatcheck');
        if (!el) return;
        if (!state.anchor) { el.innerHTML = ''; return; }
        var a = new Date(Date.parse(state.anchor));
        if (isNaN(a.getTime())) { el.innerHTML = ''; return; }
        var s = state.start, e = state.start + state.dur;
        var fromMs = a.getTime() + s * 1000, toMs = a.getTime() + (s + state.dur) * 1000;
        fetch((state.apiBase || '/api/admin') + '/vod-clips/chat-check?channel=' + encodeURIComponent(state.channel) +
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

    // ------- cut -----------------------------------------------------------
    function pollJobUntilTerminal(id, box) {
        return new Promise(function (resolve) {
            var attempts = 0;
            (function tick() {
                fetch((state.apiBase || '/api/admin') + '/vod-clips/jobs/' + encodeURIComponent(id), { credentials: 'same-origin', headers: { Accept: 'application/json' } })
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
        if (!state.configured) { setNote('Scribe is not configured — cuts can&rsquo;t start (see the header)', true); return; }
        var body = {
            channel: state.channel,
            vodId: VOD_ID,
            start: state.start,
            end: state.start + state.dur,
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
        fetch((state.apiBase || '/api/admin') + '/vod-clips', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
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
                    box.innerHTML = '<div class="recap-status" style="font-size:0.85em; color:#16a34a;">✓ cut finished — <a href="' + esc(state.momentsUrl || ('/warden/vod-clips?channel=' + encodeURIComponent(state.channel))) + '">new moment on the Moments page ↗</a> (cut another from here anytime)</div>';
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
    publishWindow();
    bindTrack(document.querySelector('.tl-overview'), 'overview');
    bindTrack(document.querySelector('.tl-zoom'), 'zoom');
    var zmBand = document.querySelector('.tl-zoom .tl-band');
    if (zmBand) bindArrows(zmBand, 'band');
    var zmL = document.querySelector('.tl-zoom .tl-handle-left');
    if (zmL) bindArrows(zmL, 'left');
    var zmR = document.querySelector('.tl-zoom .tl-handle-right');
    if (zmR) bindArrows(zmR, 'right');
    if (window.ResizeObserver) {
        var tlWrap = document.getElementById('win-timeline');
        if (tlWrap) new window.ResizeObserver(function () { refreshViews(); }).observe(tlWrap);
    }
    window.addEventListener('resize', function () { refreshViews(); });
    createPlayer();
})();
