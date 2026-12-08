/* Compose a community post from the /feed composer. Tier + daily-limit
 * enforcement happens server-side; this just submits and reports the outcome. */

(function () {
    'use strict';

    var composer = document.querySelector('.feed-composer[data-post-state]');
    if (!composer) return;

    var csrf = composer.getAttribute('data-csrf') || '';
    var form = document.getElementById('post-composer');
    var text = document.getElementById('post-text');
    var url = document.getElementById('post-url');
    var submit = document.getElementById('post-submit');
    var count = document.getElementById('post-count');
    var status = document.getElementById('post-status');

    if (!form || !text) return;

    function showStatusOk(message) {
        status.hidden = false;
        status.textContent = message;
        status.className = 'auth-status ok';
        window.setTimeout(function () { status.hidden = true; }, 7000);
    }

    function showStatusErr(message) {
        status.hidden = false;
        status.textContent = message || 'Could not post.';
        status.className = 'auth-status err';
    }

    function updateCount() {
        if (count) count.textContent = String(text.value.length) + ' / 1400';
    }
    text.addEventListener('input', updateCount);
    updateCount();

    form.addEventListener('submit', function (e) {
        e.preventDefault();
        var body = text.value.trim();
        if (!body) return;
        submit.disabled = true;
        fetch('/api/posts', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
            body: JSON.stringify({ text: body, url: url ? url.value.trim() : '' })
        }).then(function (r) {
            return r.json().then(function (data) { return { status: r.status, data: data }; });
        }).then(function (res) {
            submit.disabled = false;
            if (res.status === 200 && res.data && res.data.ok) {
                text.value = '';
                if (url) url.value = '';
                updateCount();
                if (res.data.status === 'digest') {
                    showStatusOk(res.data.message || "Queued for tomorrow's digest.");
                } else {
                    showStatusOk(res.data.message || 'Your post is live.');
                    // Show it on the feed without a full reload.
                    window.setTimeout(function () { window.location.reload(); }, 900);
                }
            } else {
                showStatusErr(res.data && res.data.error);
            }
        }).catch(function () {
            submit.disabled = false;
            showStatusErr('Could not reach the server. Try again in a moment.');
        });
    });

    // Pin/unpin the author's own posts (VIP perk — the server enforces it).
    document.querySelectorAll('.feed-pin-btn').forEach(function (btn) {
        btn.addEventListener('click', function () {
            var postId = btn.getAttribute('data-post-id');
            var pinned = btn.getAttribute('data-pinned') === '1';
            var token = btn.getAttribute('data-csrf') || csrf;
            if (!postId) return;
            btn.disabled = true;
            fetch('/api/posts/' + encodeURIComponent(postId) + '/pin', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
                body: JSON.stringify({ pin: pinned ? 0 : 1 })
            }).then(function (r) { return r.json(); }).then(function (data) {
                if (data.ok) {
                    showStatusOk(data.pinned ? 'Pinned to the top of the feed.' : 'Unpinned.');
                    window.setTimeout(function () { window.location.reload(); }, 700);
                } else {
                    btn.disabled = false;
                    showStatusErr(data.error || 'Could not update the pin.');
                }
            }).catch(function () {
                btn.disabled = false;
                showStatusErr('Could not reach the server.');
            });
        });
    });
})();
