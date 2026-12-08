/* global atob */
/* Account page: in-place display-name editing, password change, email/push
 * notification prefs, streamer follows, resend verification, and destructive
 * confirmations. State changes go through the /api endpoints with the CSRF
 * token from the page's data-csrf attribute. */

(function () {
    'use strict';

    var root = document.querySelector('[data-account]');
    if (!root) return;
    var csrf = root.getAttribute('data-csrf') || '';

    function post(url, body) {
        return fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
            body: JSON.stringify(body || {})
        }).then(function (r) {
            return r.json().then(function (data) { return { status: r.status, data: data }; });
        });
    }

    function showStatus(el, message, ok) {
        if (!el) return;
        el.hidden = false;
        el.textContent = message;
        el.className = 'auth-status ' + (ok ? 'ok' : 'err');
        window.setTimeout(function () { el.hidden = true; }, 6000);
    }

    var statusEl = document.getElementById('account-status');

    // ---- "member since" (rendered client-side to stay in local tz) ----
    var memberSince = document.getElementById('member-since');
    var createdAt = root.getAttribute('data-created-at');
    if (memberSince && createdAt) {
        var d = new Date(createdAt);
        memberSince.textContent = isNaN(d.getTime()) ? '' : d.toLocaleDateString();
    }

    // ---- display name (in-place edit) ---------------------------------------
    var nameRow = document.getElementById('display-name');
    var editBtn = document.getElementById('display-name-edit');
    var editForm = document.getElementById('display-name-form');
    var nameInput = document.getElementById('display-name-input');
    var cancelBtn = document.getElementById('display-name-cancel');

    function showEdit(on) {
        editForm.hidden = !on;
        if (nameRow) nameRow.hidden = on;
        if (editBtn) editBtn.hidden = on;
        if (on && nameInput) nameInput.focus();
    }

    if (editBtn && editForm) {
        editBtn.addEventListener('click', function () { showEdit(true); });
        cancelBtn.addEventListener('click', function () {
            if (nameInput) nameInput.value = nameRow.textContent.trim();
            showEdit(false);
        });
        editForm.addEventListener('submit', function (e) {
            e.preventDefault();
            var value = (nameInput ? nameInput.value : '').trim();
            if (!value) return;
            post('/api/account/profile', { displayName: value }).then(function (res) {
                if (res.status === 200 && res.data && res.data.ok) {
                    var updated = (res.data.user && res.data.user.displayName) || value;
                    if (nameRow) nameRow.textContent = updated;
                    showEdit(false);
                    showStatus(statusEl, 'Display name updated.', true);
                } else {
                    showStatus(statusEl, (res.data && res.data.error) || 'Could not save.', false);
                }
            }).catch(function () {
                showStatus(statusEl, 'Could not reach the server.', false);
            });
        });
    }

    // ---- password change ------------------------------------------------------
    var passwordForm = document.getElementById('password-form');
    var passwordStatus = document.getElementById('password-status');
    if (passwordForm) {
        passwordForm.addEventListener('submit', function (e) {
            e.preventDefault();
            var fd = new FormData(passwordForm);
            post('/api/account/password', {
                currentPassword: fd.get('currentPassword'),
                newPassword: fd.get('newPassword')
            }).then(function (res) {
                if (res.status === 200 && res.data && res.data.ok) {
                    passwordForm.reset();
                    showStatus(passwordStatus, res.data.message || 'Password updated.', true);
                } else {
                    showStatus(passwordStatus, (res.data && res.data.error) || 'Could not change your password.', false);
                }
            }).catch(function () {
                showStatus(passwordStatus, 'Could not reach the server.', false);
            });
        });
    }

    // ---- resend verification ---------------------------------------------------
    var resendBtn = document.getElementById('resend-verify');
    if (resendBtn) {
        resendBtn.addEventListener('click', function () {
            resendBtn.disabled = true;
            post('/api/account/email/resend', {}).then(function (res) {
                showStatus(statusEl, res.data && res.data.ok ? 'Verification email sent.' : ((res.data && res.data.error) || 'Could not resend.'), !!(res.data && res.data.ok));
                resendBtn.disabled = false;
            }).catch(function () {
                showStatus(statusEl, 'Could not reach the server.', false);
                resendBtn.disabled = false;
            });
        });
    }

    // ---- email alerts toggle --------------------------------------------------
    var emailToggle = document.getElementById('email-alerts-toggle');
    if (emailToggle) {
        emailToggle.addEventListener('change', function () {
            var enabled = emailToggle.checked ? 1 : 0;
            post('/api/notifications/email/toggle', { enabled: enabled }).then(function (res) {
                if (!(res.status === 200 && res.data && res.data.ok)) {
                    emailToggle.checked = !emailToggle.checked; // revert
                    showStatus(statusEl, (res.data && res.data.error) || 'Could not update your preferences.', false);
                }
            }).catch(function () {
                emailToggle.checked = !emailToggle.checked;
                showStatus(statusEl, 'Could not reach the server.', false);
            });
        });
    }

    // ---- browser push ------------------------------------------------------------
    var pushSubscribe = document.getElementById('push-subscribe');
    var pushUnsubscribe = document.getElementById('push-unsubscribe');
    var pushState = document.getElementById('push-state');
    var vapidPublic = root.getAttribute('data-vapid-public') || '';
    var pushEnabledNow = root.getAttribute('data-push-enabled') === '1';

    function urlBase64ToUint8Array(base64String) {
        var padding = '='.repeat((4 - (base64String.length % 4)) % 4);
        var base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
        var raw = atob(base64);
        var output = new Uint8Array(raw.length);
        for (var i = 0; i < raw.length; ++i) output[i] = raw.charCodeAt(i);
        return output;
    }

    function refreshPushUi(on) {
        pushEnabledNow = on;
        if (pushSubscribe) pushSubscribe.hidden = on;
        if (pushUnsubscribe) pushUnsubscribe.hidden = !on;
        if (pushState) pushState.textContent = on ? 'On for this browser.' : 'Off. Enable to get alerts here.';
    }

    function applyPushSubscription(sub, subscribing) {
        var payload = sub ? {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.toJSON().keys.p256dh, auth: sub.toJSON().keys.auth }
        } : null;
        return post(subscribing ? '/api/notifications/push/subscribe' : '/api/notifications/push/unsubscribe', payload)
            .then(function (res) {
                if (!(res.status === 200 && res.data && res.data.ok)) {
                    throw new Error((res.data && res.data.error) || 'Push update failed.');
                }
                return res;
            });
    }

    function subscribePush() {
        if (!('serviceWorker' in navigator) || !('PushManager' in window) || !vapidPublic) {
            if (pushState) pushState.textContent = "Push isn't available in this connection.";
            return;
        }
        pushSubscribe.disabled = true;
        navigator.serviceWorker.register('/sw.js').then(function (reg) {
            return reg.pushManager.subscribe({
                userVisibleOnly: true,
                applicationServerKey: urlBase64ToUint8Array(vapidPublic)
            }).then(function (sub) {
                return applyPushSubscription(sub, true).then(function () {
                    refreshPushUi(true);
                    showStatus(statusEl, 'Push notifications enabled.', true);
                });
            });
        }).catch(function () {
            if (pushState) pushState.textContent = 'Push is blocked or unavailable.';
            showStatus(statusEl, 'Could not enable push notifications.', false);
        }).finally(function () {
            pushSubscribe.disabled = false;
        });
    }

    function unsubscribePush() {
        pushUnsubscribe.disabled = true;
        navigator.serviceWorker.getRegistration('/').then(function (reg) {
            if (!reg) return null;
            return reg.pushManager.getSubscription().then(function (sub) {
                if (!sub) return null;
                var endpoint = sub.endpoint;
                return sub.unsubscribe().then(function () {
                    return applyPushSubscription({ endpoint: endpoint }, false);
                });
            });
        }).then(function () {
            refreshPushUi(false);
            showStatus(statusEl, 'Push notifications disabled.', true);
        }).catch(function () {
            showStatus(statusEl, 'Could not disable push notifications.', false);
        }).finally(function () {
            pushUnsubscribe.disabled = false;
        });
    }

    if (pushSubscribe) pushSubscribe.addEventListener('click', subscribePush);
    if (pushUnsubscribe) pushUnsubscribe.addEventListener('click', unsubscribePush);
    refreshPushUi(pushEnabledNow);

    // ---- test notification --------------------------------------------------------
    var testBtn = document.getElementById('test-notification');
    if (testBtn) {
        testBtn.addEventListener('click', function () {
            testBtn.disabled = true;
            post('/api/notifications/test', {}).then(function (res) {
                var data = res.data || {};
                if (data.ok) {
                    var bits = [];
                    if (data.pushSent) bits.push('push sent');
                    if (data.emailSent) bits.push('email sent');
                    if (data.detail && data.detail.length) bits = bits.concat(data.detail.map(function (d) { return d.toLowerCase(); }));
                    showStatus(statusEl, (bits.length ? 'Test ' + bits.join(', ') + '.' : 'Nothing to send yet.'), bits.length > 0);
                } else {
                    showStatus(statusEl, (data.error) || 'Test failed.', false);
                }
                testBtn.disabled = false;
            }).catch(function () {
                showStatus(statusEl, 'Could not reach the server.', false);
                testBtn.disabled = false;
            });
        });
    }

    // ---- follows ---------------------------------------------------------------------
    var followAdd = document.getElementById('follow-add');
    var followStatus = document.getElementById('follow-status');
    if (followAdd) {
        followAdd.addEventListener('submit', function (e) {
            e.preventDefault();
            var input = document.getElementById('follow-input');
            var streamer = input ? input.value.trim() : '';
            if (!streamer) return;
            post('/api/account/follows/add', { streamer: streamer }).then(function (res) {
                if (res.status === 200 && res.data && res.data.ok) {
                    window.location.reload();
                } else {
                    showStatus(followStatus, (res.data && res.data.error) || 'Could not follow that streamer.', false);
                }
            }).catch(function () {
                showStatus(followStatus, 'Could not reach the server.', false);
            });
        });
    }

    document.querySelectorAll('.follow-remove').forEach(function (btn) {
        btn.addEventListener('click', function () {
            var row = btn.closest('.follow-row');
            var streamer = row ? row.getAttribute('data-streamer') : '';
            if (!streamer || !window.confirm('Unfollow ' + streamer + "? You won't get their live alerts.")) return;
            post('/api/account/follows/remove', { streamer: streamer }).then(function (res) {
                if (res.status === 200 && res.data && res.data.ok) window.location.reload();
                else showStatus(statusEl, (res.data && res.data.error) || 'Could not unfollow.', false);
            }).catch(function () {
                showStatus(statusEl, 'Could not reach the server.', false);
            });
        });
    });

    document.querySelectorAll('.follow-row input[type="checkbox"]').forEach(function (box) {
        box.addEventListener('change', function () {
            var row = box.closest('.follow-row');
            var streamer = row ? row.getAttribute('data-streamer') : '';
            if (!streamer) return;
            var twitch = row.querySelector('.follow-twitch');
            var youtube = row.querySelector('.follow-youtube');
            var body = {};
            if (box.classList.contains('follow-twitch')) body.notifyTwitch = box.checked ? 1 : 0;
            if (box.classList.contains('follow-youtube')) body.notifyYoutube = box.checked ? 1 : 0;
            post('/api/account/follows/' + encodeURIComponent(streamer) + '/settings', body).then(function (res) {
                if (!(res.status === 200 && res.data && res.data.ok)) {
                    // Revert both to the server-side truth is overkill; revert the one changed.
                    box.checked = !box.checked;
                    showStatus(statusEl, 'Could not update that toggle.', false);
                }
                void twitch;
                void youtube;
            }).catch(function () {
                box.checked = !box.checked;
                showStatus(statusEl, 'Could not reach the server.', false);
            });
        });
    });

    // ---- destructive confirmations (e.g. disconnecting a sign-in method) ------
    document.querySelectorAll('form[data-confirm]').forEach(function (form) {
        form.addEventListener('submit', function (e) {
            if (!window.confirm(form.getAttribute('data-confirm') || 'Are you sure?')) {
                e.preventDefault();
            }
        });
    });

    // ---- upgrades (Stripe checkout) -------------------------------------------
    document.querySelectorAll('.tier-upgrade').forEach(function (btn) {
        btn.addEventListener('click', function () {
            btn.disabled = true;
            post('/api/billing/checkout', { tier: btn.getAttribute('data-tier') || 'supporter' }).then(function (res) {
                btn.disabled = false;
                if (res.status === 200 && res.data && res.data.url) {
                    window.location.href = res.data.url;
                } else {
                    showStatus(statusEl, (res.data && res.data.error) || "Billing isn't ready yet.", false);
                }
            }).catch(function () {
                btn.disabled = false;
                showStatus(statusEl, 'Could not reach the server.', false);
            });
        });
    });
})();
