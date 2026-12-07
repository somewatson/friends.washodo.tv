/* Account page: in-place display-name editing, password change and the
 * "resend verification" button. All state changes go through /api/account/*
 * with the CSRF token from the page's data-csrf attribute. */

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
        el.hidden = false;
        el.textContent = message;
        el.className = 'auth-status ' + (ok ? 'ok' : 'err');
        window.setTimeout(function () { el.hidden = true; }, 6000);
    }

    // ---- "member since" (UTC, rendered client-side to stay in local tz) ----
    var memberSince = document.getElementById('member-since');
    if (memberSince && memberSince.parentElement) {
        var created = document.querySelector('[data-account]');
        var createdAt = created ? created.getAttribute('data-created-at') : '';
        if (createdAt) {
            var d = new Date(createdAt);
            memberSince.textContent = isNaN(d.getTime()) ? '' : d.toLocaleDateString();
        }
    }

    // ---- display name (in-place edit) ---------------------------------------
    var nameRow = document.getElementById('display-name');
    var editBtn = document.getElementById('display-name-edit');
    var editForm = document.getElementById('display-name-form');
    var nameInput = document.getElementById('display-name-input');
    var cancelBtn = document.getElementById('display-name-cancel');
    var statusEl = document.getElementById('account-status');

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
                    if (statusEl) showStatus(statusEl, 'Display name updated.', true);
                } else {
                    if (statusEl) showStatus(statusEl, (res.data && res.data.error) || 'Could not save.', false);
                }
            }).catch(function () {
                if (statusEl) showStatus(statusEl, 'Could not reach the server.', false);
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
                    if (passwordStatus) showStatus(passwordStatus, res.data.message || 'Password updated.', true);
                } else {
                    if (passwordStatus) showStatus(passwordStatus, (res.data && res.data.error) || 'Could not change your password.', false);
                }
            }).catch(function () {
                if (passwordStatus) showStatus(passwordStatus, 'Could not reach the server.', false);
            });
        });
    }

    // ---- resend verification ---------------------------------------------------
    var resendBtn = document.getElementById('resend-verify');
    if (resendBtn) {
        resendBtn.addEventListener('click', function () {
            resendBtn.disabled = true;
            post('/api/account/email/resend', {}).then(function (res) {
                if (statusEl) showStatus(statusEl, res.data && res.data.ok ? 'Verification email sent.' : ((res.data && res.data.error) || 'Could not resend.'), !!(res.data && res.data.ok));
                resendBtn.disabled = false;
            }).catch(function () {
                if (statusEl) showStatus(statusEl, 'Could not reach the server.', false);
                resendBtn.disabled = false;
            });
        });
    }

    // ---- destructive confirmations (e.g. disconnecting a sign-in method) ------
    document.querySelectorAll('form[data-confirm]').forEach(function (form) {
        form.addEventListener('submit', function (e) {
            if (!window.confirm(form.getAttribute('data-confirm') || 'Are you sure?')) {
                e.preventDefault();
            }
        });
    });
})();
