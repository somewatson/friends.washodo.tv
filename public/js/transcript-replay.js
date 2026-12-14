/**
 * Live transcript replay for the public moment page.
 *
 * Reads the segment list from window.MOMENT_CAPTIONS ([{s,e,text}], positions in
 * the cut mp4) and syncs it to the inline <video>:
 *   - a clickable transcript panel below the player highlights the CURRENT line
 *     as it plays (auto-scrolls) and seeks the video when a line is clicked;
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

    // Build the panel lines. Each holds its {s,e} and a pre-escaped text node.
    var rows = [];
    if (panel) {
        captions.forEach(function (c, i) {
            var btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'tr-line tr-line-' + i;
            btn.setAttribute('data-s', String(c.s));
            btn.setAttribute('data-e', String(c.e));
            var st = document.createElement('span');
            st.className = 'tr-stamp';
            st.textContent = '[' + stamp(c.s) + ']';
            btn.appendChild(st);
            btn.appendChild(document.createTextNode(c.text));
            btn.addEventListener('click', function () {
                video.currentTime = Math.min(Math.max(c.s, 0), isFinite(video.duration) ? video.duration : c.s);
                if (video.paused) { video.play().catch(function () { /* user gesture */ }); }
            });
            panel.appendChild(btn);
            rows.push(btn);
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
            if (active != null && rows[active] && panel && !panel.hasAttribute('data-following')) {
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
