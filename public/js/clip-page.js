/**
 * Public clip page: player tabs, the Twitch-embed / saved-MP4 toggle, the
 * copy-link button, the in-page frame lightbox (zoom — same behaviour as the
 * warden side), and the comment thread (submit / delete / load more).
 * Mirrors the feed's interactions.js conventions: reads the clip id and CSRF
 * token from data-* attributes on the page root and posts JSON with the
 * X-CSRF-Token header. No dependencies, no framework.
 */
(function () {
    'use strict';

    function postJson(url, body, csrf) {
        return fetch(url, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
            body: JSON.stringify(body || {}),
        }).then(function (r) {
            return r.json().then(function (d) { return { ok: r.ok, status: r.status, d: d }; });
        });
    }

    /** In-page feedback, styled like the feed's `flash()` helper. */
    function flash(el, message, ok) {
        if (!el) return;
        el.hidden = false;
        el.textContent = message;
        el.className = 'auth-status ' + (ok ? 'ok' : 'err');
        clearTimeout(el._flashTimer);
        el._flashTimer = window.setTimeout(function () { el.hidden = true; }, 4000);
    }

    document.addEventListener('DOMContentLoaded', function () {
        var page = document.querySelector('[data-clip-page]');
        if (!page) return;
        var clipId = page.getAttribute('data-clip');
        var csrf = page.getAttribute('data-csrf') || '';

        // --- Player tabs: Twitch embed (default) / saved MP4 ------------------
        var player = page.querySelector('[data-clip-player]');
        if (player) {
            player.addEventListener('click', function (e) {
                var tab = e.target.closest ? e.target.closest('[data-clip-tab]') : null;
                if (!tab) return;
                var name = tab.getAttribute('data-clip-tab');
                [].forEach.call(player.querySelectorAll('[data-clip-tab]'), function (t) {
                    var active = t === tab;
                    t.classList.toggle('is-active', active);
                    t.setAttribute('aria-selected', active ? 'true' : 'false');
                });
                [].forEach.call(player.querySelectorAll('[data-clip-pane]'), function (p) {
                    p.classList.toggle('is-active', p.getAttribute('data-clip-pane') === name);
                    p.hidden = p.getAttribute('data-clip-pane') !== name;
                });
                if (typeof window.trackSiteEvent === 'function') {
                    window.trackSiteEvent('Clip Player Tab', { tab: name });
                }
            });
        }

        // --- Copy link ----------------------------------------------------------
        var share = page.querySelector('.clip-share');
        var status = page.querySelector('.post-share-status');
        if (share) {
            share.addEventListener('click', function () {
                var url = window.location.href;
                function done() { flash(status, 'Link copied.', true); }
                function fail() { flash(status, 'Copy blocked — select the address bar and copy manually.', false); }
                if (navigator.clipboard && navigator.clipboard.writeText && window.isSecureContext) {
                    navigator.clipboard.writeText(url).then(done, fail);
                } else {
                    try {
                        var ta = document.createElement('textarea');
                        ta.value = url;
                        ta.style.position = 'fixed';
                        ta.style.opacity = '0';
                        document.body.appendChild(ta);
                        ta.select();
                        document.execCommand('copy');
                        document.body.removeChild(ta);
                        done();
                    } catch (err) { fail(); }
                }
            });
        }

        // --- Comment form -------------------------------------------------------
        var form = page.querySelector('.comment-form');
        if (form) {
            var commentBox = form.querySelector('textarea[name="body"]');

            // Enter submits the comment, Shift+Enter inserts a new line —
            // makes rapid clip-commenting on long browsing sessions easy.
            if (commentBox) {
                commentBox.addEventListener('keydown', function (e) {
                    if (e.key !== 'Enter' || e.shiftKey) return;
                    e.preventDefault();
                    if (form.requestSubmit) form.requestSubmit();
                    else form.dispatchEvent(new window.Event('submit', { cancelable: true }));
                });
            }

            // Type-to-comment: the first printable key a visitor types anywhere
            // on the page (lightbox closed, not already in a field) drops them
            // straight into the comment box with that character typed.
            document.addEventListener('keydown', function (e) {
                if (lbEl && !lbEl.hidden) return;
                if (!commentBox || document.activeElement === commentBox) return;
                if (e.metaKey || e.ctrlKey || e.altKey) return;
                if (e.key.length !== 1 || e.key === ' ') return; // printable, non-space
                var t = e.target;
                if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
                e.preventDefault();
                commentBox.focus();
                var start = commentBox.selectionStart == null ? commentBox.value.length : commentBox.selectionStart;
                var end = commentBox.selectionEnd == null ? start : commentBox.selectionEnd;
                var next = commentBox.value.slice(0, start) + e.key + commentBox.value.slice(end);
                commentBox.value = next.slice(0, 500);
                var caret = Math.min(start + 1, commentBox.value.length);
                commentBox.setSelectionRange(caret, caret);
            });

            form.addEventListener('submit', function (e) {
                e.preventDefault();
                var box = form.querySelector('textarea[name="body"]');
                var statusEl = form.querySelector('.comment-status');
                var body = box ? box.value.trim() : '';
                if (!body) return;
                form.querySelector('button[type="submit"]').disabled = true;
                postJson('/api/clips/' + encodeURIComponent(clipId) + '/comments', { body: body }, csrf).then(function (r) {
                    if (!r.ok) throw new Error((r.d && r.d.error) || 'Could not post.');
                    var comment = r.d.comment;
                    var list = page.querySelector('.comment-list');
                    var empty = list && list.querySelector('.post-muted:only-child');
                    if (empty) empty.remove();
                    var row = makeCommentRow(comment);
                    if (list) list.prepend(row);
                    if (box) box.value = '';
                    var title = page.querySelector('.post-section-title');
                    if (title) {
                        var m = title.textContent.match(/^Comments(?: \((\d+)\))?/);
                        var n = m && m[1] ? Number(m[1]) : 0;
                        title.textContent = 'Comments (' + (n + 1) + ')';
                    }
                    if (statusEl) { statusEl.hidden = false; statusEl.textContent = 'Comment posted.'; statusEl.className = 'auth-status ok'; }
                }).catch(function (err) {
                    if (statusEl) { statusEl.hidden = false; statusEl.textContent = (err && err.message) || 'Could not post.'; statusEl.className = 'auth-status err'; }
                }).finally(function () {
                    form.querySelector('button[type="submit"]').disabled = false;
                });
            });
        }

        function makeCommentRow(c) {
            var row = document.createElement('div');
            row.className = 'comment-row';
            row.setAttribute('data-comment', String(c.id));
            var me = page.getAttribute('data-user-id');
            var canDelete = me && String(c.user_id) === me;
            row.innerHTML =
                '<div class="comment-head">' +
                '<span class="comment-author"></span>' +
                '<span class="comment-time"></span>' +
                (canDelete ? '<button type="button" class="btn-plain comment-delete" data-comment-id="' + c.id + '">Delete</button>' : '') +
                '</div><div class="comment-body"></div>';
            row.querySelector('.comment-author').textContent = c.authorName || 'Member';
            row.querySelector('.comment-time').textContent = new Date(c.created_at).toLocaleString();
            row.querySelector('.comment-body').textContent = c.body;
            return row;
        }

        // --- Delete own comment (in-page status, no alert()) -------------------
        page.addEventListener('click', function (e) {
            var btn = e.target.closest ? e.target.closest('.comment-delete') : null;
            if (!btn || !btn.hasAttribute('data-comment-id')) return;
            if (!window.confirm('Delete this comment?')) return;
            var id = btn.getAttribute('data-comment-id');
            var row = page.querySelector('[data-comment="' + id + '"]');
            var statusEl = row && row.querySelector('.comment-status');
            if (statusEl) { statusEl.hidden = true; statusEl.textContent = ''; }
            postJson('/api/clips/' + encodeURIComponent(clipId) + '/comments/' + encodeURIComponent(id) + '/delete', {}, csrf)
                .then(function (r) {
                    if (!r.ok) throw new Error((r.d && r.d.error) || 'Could not delete.');
                    if (row) {
                        var title = page.querySelector('.post-section-title');
                        if (title) {
                            var m = title.textContent.match(/^Comments(?: \((\d+)\))?/);
                            var n = m && m[1] ? Number(m[1]) : 0;
                            title.textContent = 'Comments (' + Math.max(0, n - 1) + ')';
                        }
                        row.remove();
                    }
                }).catch(function (err) {
                    if (row) {
                        if (!statusEl) {
                            statusEl = document.createElement('div');
                            statusEl.className = 'comment-status auth-status err';
                            row.appendChild(statusEl);
                        }
                        statusEl.textContent = (err && err.message) || 'Could not delete.';
                        statusEl.hidden = false;
                    }
                });
        });

        // --- Load more comments -------------------------------------------------
        var more = page.querySelector('#comments-more');
        if (more) {
            more.addEventListener('click', function () {
                var before = more.getAttribute('data-next');
                fetch('/api/clips/' + encodeURIComponent(clipId) + '/comments?before=' + encodeURIComponent(before), { credentials: 'same-origin' })
                    .then(function (r) { return r.json(); })
                    .then(function (d) {
                        var items = (d && d.items) || [];
                        var list = page.querySelector('.comment-list');
                        items.forEach(function (c) {
                            var row = makeCommentRow(c);
                            if (list) list.appendChild(row);
                        });
                        if (d && d.nextBefore) more.setAttribute('data-next', d.nextBefore);
                        else more.remove();
                    })
                    .catch(function () { /* leave the button; next click retries */ });
            });
        }

        // --- Frame lightbox (zoom) ----------------------------------------------
        // One shared overlay like the warden side: click a frame thumb → zoom in
        // place; backdrop / ✕ / Esc close; ← / → step through the loaded frames.
        // A single "Frame N" label with the position is shown below the image.
        var lbEl = document.getElementById('clip-lightbox');
        var lbImg = lbEl ? lbEl.querySelector('.clip-lightbox-img') : null;
        var lbCap = lbEl ? lbEl.querySelector('.clip-lightbox-caption') : null;
        var lbPrev = lbEl ? lbEl.querySelector('[data-lb-prev]') : null;
        var lbNext = lbEl ? lbEl.querySelector('[data-lb-next]') : null;
        var lbFrames = [];
        var lbIndex = 0;
        var lbOpener = null;

        function renderLightbox() {
            if (!lbEl || !lbImg || !lbCap) return;
            var fm = lbFrames[lbIndex];
            if (!fm) return;
            lbImg.src = fm.src;
            lbImg.alt = fm.label;
            lbCap.textContent = fm.label + ' · ' + (lbIndex + 1) + ' / ' + lbFrames.length;
            if (lbPrev) lbPrev.disabled = lbFrames.length < 2;
            if (lbNext) lbNext.disabled = lbFrames.length < 2;
        }

        function openClipLightbox(frames, index, opener) {
            if (!lbEl || !frames || !frames.length) return;
            lbFrames = frames;
            lbOpener = opener || null;
            lbIndex = Math.min(Math.max(0, index), frames.length - 1);
            renderLightbox();
            lbEl.hidden = false;
            document.body.style.overflow = 'hidden'; // freeze scroll behind the zoom
            if (lbImg) { lbImg.setAttribute('tabindex', '-1'); lbImg.focus(); }
        }

        function closeClipLightbox() {
            if (!lbEl || lbEl.hidden) return;
            lbEl.hidden = true;
            document.body.style.overflow = '';
            lbFrames = [];
            var opener = lbOpener;
            lbOpener = null;
            if (opener && opener.focus) opener.focus(); // return focus to the clicked thumb
        }

        function stepLightbox(delta) {
            if (!lbFrames.length) return;
            lbIndex = (lbIndex + delta + lbFrames.length) % lbFrames.length;
            renderLightbox();
        }

        page.addEventListener('click', function (e) {
            var thumb = e.target.closest ? e.target.closest('.clip-frame') : null;
            if (!thumb || !lbEl) return;
            var frames = [].map.call(page.querySelectorAll('.clip-frame'), function (im) {
                return { src: im.currentSrc || im.src, label: im.getAttribute('data-frame-label') || 'Frame' };
            });
            var idx = [].indexOf.call(page.querySelectorAll('.clip-frame'), thumb);
            openClipLightbox(frames, idx, thumb);
        });

        if (lbEl) {
            lbEl.addEventListener('click', function (e) {
                var t = e.target;
                if (t && t.closest && t.closest('[data-lb-close]')) closeClipLightbox();
            });
            if (lbPrev) lbPrev.addEventListener('click', function (e) { e.stopPropagation(); stepLightbox(-1); });
            if (lbNext) lbNext.addEventListener('click', function (e) { e.stopPropagation(); stepLightbox(1); });
        }
        document.addEventListener('keydown', function (e) {
            if (!lbEl || lbEl.hidden) return;
            if (e.key === 'Escape') closeClipLightbox();
            else if (e.key === 'ArrowLeft') stepLightbox(-1);
            else if (e.key === 'ArrowRight') stepLightbox(1);
        });

        // --- Prev / next clip via arrow keys -------------------------------------
        // Left/Right hops through the clip library (same order as the pager),
        // unless the frame lightbox is open (those arrows step frames instead)
        // or the focus is in a text field (typing).
        document.addEventListener('keydown', function (e) {
            if (lbEl && !lbEl.hidden) return;
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
            var t = e.target;
            if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
            var link = page.querySelector(e.key === 'ArrowLeft' ? '.clip-pager-link[rel="prev"]' : '.clip-pager-link[rel="next"]');
            if (link && link.href) {
                e.preventDefault();
                window.location.href = link.href;
            }
        });
    });
})();