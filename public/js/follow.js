/* Follow/unfollow buttons anywhere on the site (streamer pages + status grid).
 * Calls the account toggle endpoint and flips the button state in place. */

(function () {
    'use strict';

    var change = function (btn, following) {
        btn.classList.toggle('following', following);
        btn.setAttribute('aria-checked', following ? 'true' : 'false');
        btn.textContent = following ? '✓ Following' : '+ Follow';
    };

    document.querySelectorAll('[data-follow-btn]').forEach(function (btn) {
        btn.addEventListener('click', function () {
            var streamer = btn.getAttribute('data-streamer');
            var csrf = btn.getAttribute('data-csrf') || '';
            if (!streamer) return;
            btn.disabled = true;
            fetch('/api/account/follows/toggle', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
                body: JSON.stringify({ streamer: streamer })
            }).then(function (r) { return r.json(); }).then(function (data) {
                btn.disabled = false;
                if (data.following !== undefined) change(btn, data.following);
            }).catch(function () { btn.disabled = false; });
        });
    });
})();
