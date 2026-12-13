/**
 * Public clip page: copy-link button + the comment thread (submit / delete / load
 * more). Mirrors the feed's interactions.js conventions: reads the clip id and
 * CSRF token from data-* attributes on the page root and posts JSON with the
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

    document.addEventListener('DOMContentLoaded', function () {
        var page = document.querySelector('[data-clip-page]');
        if (!page) return;
        var clipId = page.getAttribute('data-clip');
        var csrf = page.getAttribute('data-csrf') || '';

        // --- Copy link ----------------------------------------------------------
        var share = page.querySelector('.clip-share');
        var status = page.querySelector('.post-share-status');
        if (share) {
            share.addEventListener('click', function () {
                var ok = false;
                var url = window.location.href;
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    navigator.clipboard.writeText(url).then(function () { ok = true; }).catch(function () { ok = false; });
                }
                var fallback = function () {
                    var ta = document.createElement('textarea');
                    ta.value = url;
                    ta.style.position = 'fixed';
                    ta.style.opacity = '0';
                    document.body.appendChild(ta);
                    ta.select();
                    try { document.execCommand('copy'); ok = true; } catch (e) { ok = false; }
                    document.body.removeChild(ta);
                };
                if (typeof navigator.clipboard === 'undefined' || !navigator.clipboard) fallback();
                setTimeout(function () {
                    if (status) {
                        status.textContent = ok ? 'Link copied!' : 'Press Ctrl/Cmd+C to copy';
                        status.hidden = false;
                        setTimeout(function () { status.hidden = true; }, 2000);
                    }
                }, 30);
            });
        }

        // --- Comment form -------------------------------------------------------
        var form = page.querySelector('.comment-form');
        if (form) {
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
                    var row = document.createElement('div');
                    row.className = 'comment-row';
                    row.setAttribute('data-comment', String(comment.id));
                    row.innerHTML =
                        '<div class="comment-head">' +
                        '<span class="comment-author"></span>' +
                        '<span class="comment-time"></span>' +
                        '<button type="button" class="btn-plain comment-delete" data-comment-id="' + comment.id + '">Delete</button>' +
                        '</div><div class="comment-body"></div>';
                    row.querySelector('.comment-author').textContent = comment.authorName || 'Member';
                    row.querySelector('.comment-time').textContent = new Date(comment.created_at).toLocaleString();
                    row.querySelector('.comment-body').textContent = comment.body;
                    if (list) list.prepend(row);
                    if (box) box.value = '';
                    var title = page.querySelector('.post-section-title');
                    if (title) {
                        var m = title.textContent.match(/^Comments(?: \((\d+)\))?/);
                        var n = m && m[1] ? Number(m[1]) : 0;
                        title.textContent = 'Comments (' + (n + 1) + ')';
                    }
                    if (statusEl) { statusEl.textContent = 'Comment posted.'; statusEl.hidden = false; }
                }).catch(function (err) {
                    if (statusEl) { statusEl.textContent = (err && err.message) || 'Could not post.'; statusEl.hidden = false; }
                }).finally(function () {
                    form.querySelector('button[type="submit"]').disabled = false;
                });
            });
        }

        // --- Delete own comment -------------------------------------------------
        page.addEventListener('click', function (e) {
            var btn = e.target.closest ? e.target.closest('.comment-delete') : null;
            if (!btn || !btn.hasAttribute('data-comment-id')) return;
            if (!window.confirm('Delete this comment?')) return;
            var id = btn.getAttribute('data-comment-id');
            postJson('/api/clips/' + encodeURIComponent(clipId) + '/comments/' + encodeURIComponent(id) + '/delete', {}, csrf)
                .then(function (r) {
                    if (!r.ok) throw new Error((r.d && r.d.error) || 'Could not delete.');
                    var row = page.querySelector('[data-comment="' + id + '"]');
                    if (row) row.remove();
                }).catch(function (err) {
                    window.alert((err && err.message) || 'Could not delete.');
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
                            var row = document.createElement('div');
                            row.className = 'comment-row';
                            row.setAttribute('data-comment', String(c.id));
                            row.innerHTML =
                                '<div class="comment-head">' +
                                '<span class="comment-author"></span>' +
                                '<span class="comment-time"></span>' +
                                '<button type="button" class="btn-plain comment-delete" data-comment-id="' + c.id + '">Delete</button>' +
                                '</div><div class="comment-body"></div>';
                            row.querySelector('.comment-author').textContent = c.authorName || 'Member';
                            row.querySelector('.comment-time').textContent = new Date(c.created_at).toLocaleString();
                            row.querySelector('.comment-body').textContent = c.body;
                            if (list) list.appendChild(row);
                        });
                        if (d && d.nextBefore) more.setAttribute('data-next', d.nextBefore);
                        else more.remove();
                    })
                    .catch(function () { /* leave the button; next click retries */ });
            });
        }
    });
})();
