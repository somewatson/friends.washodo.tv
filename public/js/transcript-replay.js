/**
 * Live transcript replay for the public moment page.
 *
 * Reads the segment list from window.MOMENT_CAPTIONS ([{s,e,text}], positions in
 * the cut mp4) and syncs it to the inline <video>:
 *   - a clickable transcript panel below the player highlights the CURRENT line
 *     as it plays (auto-scrolls) and seeks the video when a line is clicked
 *     (Enter/Space on a focused row too); @mentions inside a line are linked
 *     to the streamer profile and keep their own click (no seek);
 *   - a CC overlay on the player shows the current line (off by default,
 *     toggled via the 💬 CC button).
 * No dependencies, no framework.
 */
(function () {
    'use strict';

    var captions = Array.isArray(window.MOMENT_CAPTIONS) ? window.MOMENT_CAPTIONS : [];
    var video = document.getElementById('moment-video');
    var panel = document.querySelector('[data-tr-panel]');
    var overlay = document.getElementById('cap-overlay');
    var capText = document.getElementById('cap-text');
    var ccBtn = document.getElementById('cc-toggle');
    if (!video || !captions.length) return;

    function stamp(secs) {
        secs = Math.max(0, Math.floor(secs || 0));
        var h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60), s = secs % 60;
        var mm = String(m).padStart(2, '0'), ss = String(s).padStart(2, '0');
        return h ? h + ':' + mm + ':' + ss : mm + ':' + ss;
    }

    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    // Escape first, then turn @mentions into streamer-profile links.
    function linkify(text) {
        return esc(text).replace(/@([A-Za-z0-9_]{2,30})/g, function (all, uname) {
            return '<a href="/streamer/' + encodeURIComponent(String(uname).toLowerCase()) + '" class="tr-mention">' + all + '</a>';
        });
    }

    function seekTo(secs) {
        video.currentTime = Math.min(Math.max(secs, 0), isFinite(video.duration) ? video.duration : secs);
        if (video.paused) { video.play().catch(function () { /* user gesture */ }); }
    }

    // Build the panel rows (div[role=button] so a real <a> can nest inside).
    var rows = [];
    if (panel) {
        captions.forEach(function (c, i) {
            var div = document.createElement('div');
            div.className = 'tr-line tr-line-' + i;
            div.setAttribute('role', 'button');
            div.setAttribute('tabindex', '0');
            div.setAttribute('data-s', String(c.s));
            div.setAttribute('data-e', String(c.e));
            div.innerHTML = '<span class="tr-stamp">[' + stamp(c.s) + ']</span> ' + linkify(c.text);
            div.addEventListener('click', function (ev) {
                // A mention link keeps its own navigation; everything else seeks.
                if (ev.target && ev.target.closest && ev.target.closest('a')) return;
                seekTo(c.s);
            });
            div.addEventListener('keydown', function (ev) {
                if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); seekTo(c.s); }
            });
            panel.appendChild(div);
            rows.push(div);
        });
    }

    function render() {
        var t = video.currentTime;
        var active = null;
        for (var i = 0; i < captions.length; i += 1) {
            if (t >= captions[i].s && t < captions[i].e) { active = i; break; }
        }
        if (rows.length) {
            rows.forEach(function (r, i) { r.classList.toggle('tr-active', i === active); });
            if (active != null && rows[active]) {
                try { rows[active].scrollIntoView({ block: 'nearest' }); } catch (e) { /* older browsers */ }
            }
        }
        if (overlay && capText && !overlay.hidden) {
            capText.textContent = active != null ? captions[active].text : '';
        }
    }

    if (ccBtn) {
        ccBtn.addEventListener('click', function () {
            var wants = overlay.hidden;
            overlay.hidden = !wants;
            ccBtn.textContent = wants ? '💬 CC: On' : '💬 CC: Off';
            if (wants) render();
        });
    }

    video.addEventListener('timeupdate', render);
    video.addEventListener('seeked', render);
    render();
})();
