/* global localStorage, atob */
/* Soft push-notification invite: a dismissible one-time banner on the account
 * and feed pages. The browser permission prompt is only ever triggered by the
 * user clicking Enable (not a popup-on-login), and "Not now" stops the offer
 * on this device. */

(function () {
    'use strict';

    var DISMISS_KEY = 'pushInviteDismissed';

    var banner = document.getElementById('push-invite');
    if (!banner) return;
    if (!('Notification' in window) || !('PushManager' in window) || !('serviceWorker' in navigator)) return;
    if (localStorage.getItem(DISMISS_KEY)) return;

    function csrfToken() {
        var account = document.querySelector('[data-account]');
        if (account) return account.getAttribute('data-csrf') || '';
        var composer = document.querySelector('.feed-composer');
        return composer ? composer.getAttribute('data-csrf') || '' : '';
    }

    function urlBase64ToUint8Array(base64String) {
        var padding = '='.repeat((4 - (base64String.length % 4)) % 4);
        var base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
        var raw = atob(base64);
        var out = new Uint8Array(raw.length);
        for (var i = 0; i < raw.length; ++i) out[i] = raw.charCodeAt(i);
        return out;
    }

    function dismiss() {
        localStorage.setItem(DISMISS_KEY, '1');
        banner.hidden = true;
    }

    function enable() {
        fetch('/api/notifications/push/vapid-public-key').then(function (r) { return r.json(); }).then(function (data) {
            if (!data.key) { dismiss(); return; }
            var publicKey = data.key;
            navigator.serviceWorker.register('/sw.js').then(function (reg) {
                return reg.pushManager.subscribe({
                    userVisibleOnly: true,
                    applicationServerKey: urlBase64ToUint8Array(publicKey)
                });
            }).then(function (sub) {
                return fetch('/api/notifications/push/subscribe', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken() },
                    body: JSON.stringify({
                        endpoint: sub.endpoint,
                        keys: { p256dh: sub.toJSON().keys.p256dh, auth: sub.toJSON().keys.auth }
                    })
                });
            }).then(function (res) {
                if (!res.ok) throw new Error('subscribe failed');
                localStorage.setItem(DISMISS_KEY, '1');
                banner.hidden = true;
                var status = document.getElementById('push-invite-status');
                if (status) { status.hidden = false; status.textContent = 'Notifications enabled for this device.'; }
            }).catch(function () { dismiss(); });
        }).catch(function () { /* leave the banner; can retry */ });
    }

    var enableBtn = document.getElementById('push-invite-enable');
    var dismissBtn = document.getElementById('push-invite-dismiss');
    if (enableBtn) enableBtn.addEventListener('click', enable);
    if (dismissBtn) dismissBtn.addEventListener('click', dismiss);

    // Only offer when push isn't already on for this browser.
    navigator.serviceWorker.getRegistration('/').then(function (reg) {
        if (!reg) return null;
        return reg.pushManager.getSubscription();
    }).then(function (sub) {
        if (sub) return;
        var status = document.getElementById('push-invite-status');
        if (status && status.textContent) return; // already enabled via this flow
        banner.hidden = false;
    });
})();
