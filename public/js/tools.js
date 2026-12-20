/* Streamer Tools page JS — self-contained counterpart to the Warden admin.js.
   Owns the same generic behaviours (data-action posts, data-change-action
   toggles, data-form records, data-resolve-channel lookups, toasts) but for the
   scoped /api/tools namespace: every request carries the double-submit CSRF
   token (read from the non-httpOnly csrf_token cookie set by csrfMiddleware),
   because the tools router enforces it (unlike /api/admin which is exempt). */
(function () {
    'use strict';

    function csrfToken() {
        var m = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/);
        return m ? decodeURIComponent(m[1]) : '';
    }

    function notify(message, type) {
        if (type === 'error') console.error('[tools]', message);
        var text = typeof message === 'string' ? message : (message && typeof message === 'object' ? JSON.stringify(message) : String(message || ''));
        if (!text) text = 'Done';
        var toast = document.getElementById('notification-toast');
        if (!toast) return;
        toast.textContent = text;
        toast.className = type === 'success' ? 'toast-success' : 'toast-error';
        toast.classList.add('show');
        clearTimeout(toast._hideTimer);
        toast._hideTimer = setTimeout(function () { toast.classList.remove('show'); }, type === 'error' ? 8500 : 4000);
    }

    function errText(res, fallback) {
        return res.json().catch(function () { return null; }).then(function (data) {
            if (data && typeof data.error === 'string' && data.error) return data.error;
            if (data && typeof data.message === 'string' && data.message) return data.message;
            return fallback || ('HTTP ' + res.status);
        });
    }

    async function api(path, method, body) {
        var controller = new AbortController();
        var timer = setTimeout(function () { controller.abort(); }, 20000);
        try {
            var options = { method: method || 'GET', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken() }, signal: controller.signal, credentials: 'same-origin' };
            if (body !== null && body !== undefined) options.body = JSON.stringify(body);
            var res = await fetch(path, options);
            if (!res.ok) {
                var message = await errText(res);
                throw new Error(message + ' (' + (method || 'GET') + ' ' + path + ')');
            }
            return res.json();
        } catch (err) {
            if (err && err.name === 'AbortError') throw new Error('Timed out (POST ' + path + ')', { cause: err });
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    function redirectTo(url) { if (url) window.location.href = url; else window.location.reload(); }

    function parseParams(el) {
        try { return JSON.parse(el.getAttribute('data-params') || '{}'); } catch { return {}; }
    }

    function resolveChecked(params, checked) {
        for (var k of Object.keys(params)) { if (params[k] === '__CHECKED__') params[k] = checked; }
        return params;
    }

    function buildFlash(el, method, data) {
        var tpl = el.getAttribute('data-flash') || (method === 'POST' ? 'Saved' : 'Removed');
        if (data && typeof data === 'object') {
            tpl = tpl.replace(/\{(\w+)\}/g, function (match, key) {
                return data[key] !== undefined && data[key] !== null ? String(data[key]) : match;
            });
        }
        return tpl;
    }

    function isErrorResult(data) { return !!(data && typeof data === 'object' && data.ok === false); }

    document.addEventListener('click', async function (e) {
        var el = e.target && e.target.closest ? e.target.closest('[data-action]') : null;
        if (!el) return;
        var actionUrl = el.getAttribute('data-url');
        if (!actionUrl) { console.warn('[tools] action element is missing data-url', el); return; }
        e.preventDefault();
        if (el.getAttribute('data-confirm') && !window.confirm(el.getAttribute('data-confirm'))) return;
        var method = (el.getAttribute('data-action') === 'del' ? 'DELETE' : 'POST').toUpperCase();
        var params = resolveChecked(parseParams(el), true);
        try {
            var data = await api(actionUrl, method, params);
            notify(buildFlash(el, method, data), isErrorResult(data) ? 'error' : undefined);
            redirectTo(el.getAttribute('data-redirect'));
        } catch (err) { notify(err.message, 'error'); }
    });

    document.addEventListener('change', async function (e) {
        var el = e.target && e.target.closest ? e.target.closest('[data-change-action]') : null;
        if (!el) return;
        var changeUrl = el.getAttribute('data-url');
        if (!changeUrl) { console.warn('[tools] change element is missing data-url', el); return; }
        var params = parseParams(el);
        if (el.tagName === 'SELECT') {
            for (var k of Object.keys(params)) { if (params[k] === '__VALUE__') params[k] = el.value; }
        }
        params = resolveChecked(params, el.checked);
        try {
            var res = await api(changeUrl, 'POST', params);
            if (el.getAttribute('data-confirm')) { await api(el.getAttribute('data-confirm'), 'POST', {}); }
            notify(isErrorResult(res) ? (res.error || 'Failed') : 'Saved', isErrorResult(res) ? 'error' : undefined);
        } catch (err) { notify(err.message, 'error'); }
    });

    document.addEventListener('submit', async function (e) {
        var form = e.target && e.target.closest ? e.target.closest('form[data-form]') : null;
        if (!form) return;
        e.preventDefault();
        var data = {};
        new FormData(form).forEach(function (value, key) { data[key] = value; });
        form.querySelectorAll('input[type=checkbox]').forEach(function (cb) { if (data[cb.name] === undefined) data[cb.name] = false; });
        var formAction = form.getAttribute('action');
        if (!formAction) { console.warn('[tools] form is missing action', form); return; }
        try {
            var result = await api(formAction, 'POST', data);
            notify(isErrorResult(result) ? (result.error || 'Save failed.') : 'Saved', isErrorResult(result) ? 'error' : undefined);
            redirectTo(form.getAttribute('data-redirect'));
        } catch (err) { notify(err.message, 'error'); }
    });

    // YouTube channel lookup (mirror of the Warden page, scoped resolver).
    document.addEventListener('click', async function (e) {
        var btn = e.target && e.target.closest ? e.target.closest('[data-resolve-channel]') : null;
        if (!btn) return;
        e.preventDefault();
        var lookup = document.getElementById(btn.getAttribute('data-lookup') || 'yt-channel-lookup');
        if (!lookup || !lookup.value.trim()) return notify('Paste a YouTube link or @handle first', 'error');
        btn.disabled = true;
        try {
            var resolveUrl = btn.getAttribute('data-resolve-url') || '/api/tools/youtube/resolve';
            var data = await api(resolveUrl, 'POST', { url: lookup.value.trim() });
            var fill = {};
            try { fill = JSON.parse(btn.getAttribute('data-fill') || '{}'); } catch { /* ignore */ }
            for (var id of Object.keys(fill)) {
                var el = document.getElementById(id);
                if (el && data[fill[id]] !== undefined && data[fill[id]] !== null) el.value = data[fill[id]];
            }
            notify('Channel found: ' + (data.channel_name || data.channel_id));
        } catch (err) { notify(err.message, 'error'); }
        finally { btn.disabled = false; }
    });

    window.notify = notify;
    window.toolsApi = api;
})();
