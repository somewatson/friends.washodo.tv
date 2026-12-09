/* Free-tier interactions: reactions (emoji + ❤ like), comment threads and the
 * copy-link share. Used on /feed member-post cards and the /post/:id page.
 * Reads post id + csrf from data-* attributes. */

(function () {
    'use strict';

    function postJson(url, body, csrf) {
        return fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
            body: JSON.stringify(body || {})
        }).then(function (r) { return r.json().then(function (d) { return { status: r.status, data: d }; }); });
    }

    function flash(el, message, ok) {
        if (!el) return;
        el.hidden = false;
        el.textContent = message;
        el.className = 'auth-status ' + (ok ? 'ok' : 'err');
        window.setTimeout(function () { el.hidden = true; }, 4000);
    }

    // ---- reactions (delegated: works for feed cards + post page) ----------
    document.addEventListener('click', function (e) {
        var btn = e.target.closest('[data-react]');
        if (!btn) return;
        var card = btn.closest('[data-interact]') || btn.closest('[data-post-page]');
        var postId = btn.getAttribute('data-post') || (card ? card.getAttribute('data-post') : '');
        var csrf = btn.getAttribute('data-csrf') || (card ? card.getAttribute('data-csrf') : '');
        var emoji = btn.getAttribute('data-emoji');
        if (!postId || !emoji) return;
        postJson('/api/posts/' + encodeURIComponent(postId) + '/react', { emoji: emoji }, csrf).then(function (res) {
            if (res.data && res.data.ok !== undefined ? res.data.ok : res.status === 200) {
                btn.classList.toggle('active', res.data.added);
                var count = btn.querySelector('.react-count');
                if (count) count.textContent = String(res.data.counts[emoji] || 0);
            }
        }).catch(function () { /* non-critical */ });
    });

    // ---- comment form (post page) -------------------------------------------
    document.querySelectorAll('.comment-form').forEach(function (form) {
        form.addEventListener('submit', function (ev) {
            ev.preventDefault();
            var page = form.closest('[data-post-page]');
            var postId = page ? page.getAttribute('data-post') : '';
            var csrf = page ? page.getAttribute('data-csrf') : '';
            var textarea = form.querySelector('textarea');
            var status = form.querySelector('.comment-status');
            var body = textarea.value.trim();
            if (!body || !postId) return;
            postJson('/api/posts/' + encodeURIComponent(postId) + '/comments', { body: body }, csrf).then(function (res) {
                if (res.status === 200 && res.data && res.data.comment) {
                    textarea.value = '';
                    var list = document.querySelector('.comment-list');
                    var div = document.createElement('div');
                    div.className = 'comment-row';
                    div.setAttribute('data-comment', res.data.comment.id);
                    div.innerHTML = '<div class="comment-head"><span class="comment-author">You</span><span class="comment-time">just now</span></div><div class="comment-body"></div>';
                    div.querySelector('.comment-body').textContent = res.data.comment.body;
                    list.insertBefore(div, list.firstChild);
                    flash(status, 'Comment added.', true);
                } else {
                    flash(status, (res.data && res.data.error) || 'Could not comment.', false);
                }
            }).catch(function () { flash(status, 'Could not reach the server.', false); });
        });
    });

    // ---- delete own comment ---------------------------------------------------
    document.addEventListener('click', function (e) {
        var btn = e.target.closest('.comment-delete');
        if (!btn) return;
        var commentId = btn.getAttribute('data-comment-id');
        var page = btn.closest('[data-post-page]');
        var postId = page ? page.getAttribute('data-post') : '';
        var csrf = page ? page.getAttribute('data-csrf') : '';
        if (!commentId || !window.confirm('Delete this comment?')) return;
        postJson('/api/posts/' + encodeURIComponent(postId) + '/comments/' + encodeURIComponent(commentId) + '/delete', {}, csrf).then(function (res) {
            if (res.data && res.data.ok) {
                var row = btn.closest('[data-comment]');
                if (row) row.remove();
            }
        }).catch(function () { /* non-critical */ });
    });

    // ---- load more comments -----------------------------------------------------
    var more = document.getElementById('comments-more');
    if (more) {
        more.addEventListener('click', function () {
            var page = more.closest('[data-post-page]');
            var postId = page ? page.getAttribute('data-post') : '';
            var next = more.getAttribute('data-next');
            if (!postId || !next) return;
            fetch('/api/posts/' + encodeURIComponent(postId) + '/comments?before=' + encodeURIComponent(next)).then(function (r) { return r.json(); }).then(function (data) {
                var list = document.querySelector('.comment-list');
                var first = list.firstChild;
                (data.items || []).reverse().forEach(function (c) {
                    var div = document.createElement('div');
                    div.className = 'comment-row';
                    div.setAttribute('data-comment', c.id);
                    div.innerHTML = '<div class="comment-head"><span class="comment-author"></span><span class="comment-time"></span></div><div class="comment-body"></div>';
                    div.querySelector('.comment-author').textContent = c.authorName || c.authorEmail;
                    div.querySelector('.comment-time').textContent = new Date(c.created_at).toLocaleString();
                    div.querySelector('.comment-body').textContent = c.body;
                    list.insertBefore(div, first);
                });
                if (data.nextBefore) { more.setAttribute('data-next', data.nextBefore); }
                else { more.remove(); }
            }).catch(function () { /* non-critical */ });
        });
    }

    // ---- share (copy link) ----------------------------------------------------
    document.querySelectorAll('.post-share').forEach(function (btn) {
        btn.addEventListener('click', function () {
            var url;
            if (btn.getAttribute('data-share-url')) {
                url = btn.getAttribute('data-share-url');
            } else if (btn.getAttribute('data-share-post')) {
                url = new URL('/post/' + btn.getAttribute('data-share-post'), window.location.origin).href;
            } else {
                url = window.location.href;
            }
            var statusEl = btn.parentElement.querySelector('.post-share-status');
            function done() { flash(statusEl, 'Link copied.', true); }
            function fail() { flash(statusEl, 'Copy blocked — select the address bar and copy manually.', false); }
            if (navigator.clipboard && window.isSecureContext) {
                navigator.clipboard.writeText(url).then(done, fail);
            } else {
                try {
                    var ta = document.createElement('textarea');
                    ta.value = url;
                    document.body.appendChild(ta);
                    ta.select();
                    document.execCommand('copy');
                    ta.remove();
                    done();
                } catch (err) { fail(); }
            }
        });
    });
})();
