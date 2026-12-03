// Washodo Ward Admin — server-rendered pages + thin action helper.
// This is NOT an SPA: every page is rendered by the server; this script only
// submits actions (toggles, saves, deletes) and reloads.
const BASE_URL = window.location.origin;

function notify(message, type = 'success') {
    const toast = document.getElementById('notification-toast');
    if (!toast) return;
    toast.textContent = message;
    toast.className = type === 'success' ? 'toast-success' : 'toast-error';
    toast.classList.add('show');
    setTimeout(() => toast.classList.remove('show'), 4000);
}

async function api(path, method = 'GET', body = null) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
        const options = { method, headers: { 'Content-Type': 'application/json' }, signal: controller.signal };
        if (body !== null && body !== undefined) options.body = JSON.stringify(body);
        const res = await fetch(BASE_URL + path, options);
        if (!res.ok) throw new Error((await res.text()) || (method + ' failed'));
        return res.json();
    } finally {
        clearTimeout(timer);
    }
}

function redirectTo(url) {
    if (url) window.location.href = url;
    else window.location.reload();
}

function rememberFlash(msg) {
    try { sessionStorage.setItem('admin-flash', msg); } catch { /* ignore */ }
}

function parseParams(el) {
    try { return JSON.parse(el.getAttribute('data-params') || '{}'); }
    catch { return {}; }
}

function resolveChecked(params, checked) {
    for (const k of Object.keys(params)) {
        if (params[k] === '__CHECKED__') params[k] = checked;
    }
    return params;
}

// Generic action buttons (POST / DELETE with params, optional confirm/redirect).
document.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-action]');
    if (!el) return;
    e.preventDefault();
    if (el.getAttribute('data-confirm') && !window.confirm(el.getAttribute('data-confirm'))) return;

    const method = (el.getAttribute('data-action') === 'del' ? 'DELETE' : 'POST').toUpperCase();
    const params = resolveChecked(parseParams(el), true);
    try {
        await api(el.getAttribute('data-url'), method, params);
        const flash = method === 'POST' ? 'Saved' : 'Removed';
        rememberFlash(flash);
        notify(flash);
        redirectTo(el.getAttribute('data-redirect'));
    } catch (err) {
        notify(err.message, 'error');
    }
});

// Toggle switches (checkboxes) — submit immediately.
document.addEventListener('change', async (e) => {
    const el = e.target.closest('[data-change-action]');
    if (!el) return;
    const params = resolveChecked(parseParams(el), el.checked);
    const previous = el.checked;
    try {
        await api(el.getAttribute('data-url'), 'POST', params);
        redirectTo(el.getAttribute('data-redirect'));
    } catch (err) {
        el.checked = previous;
        notify(err.message, 'error');
    }
});

// Simple forms (serialize to JSON, POST to form.action).
document.addEventListener('submit', async (e) => {
    const form = e.target.closest('form[data-form]');
    if (!form) return;
    e.preventDefault();

    const data = {};
    new FormData(form).forEach((value, key) => { data[key] = value; });
    form.querySelectorAll('input[type=checkbox]').forEach((cb) => {
        if (data[cb.name] === undefined) data[cb.name] = false;
    });

    try {
        await api(form.getAttribute('action'), 'POST', data);
        rememberFlash('Saved');
        notify('Saved');
        redirectTo(form.getAttribute('data-redirect'));
    } catch (err) {
        notify(err.message, 'error');
    }
});

// YouTube channel lookup: paste a link/@handle, the server resolves it to a
// channel id + name, and the add-channel form fields are filled in.
document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-resolve-channel]');
    if (!btn) return;
    e.preventDefault();
    const lookup = document.getElementById(btn.getAttribute('data-lookup') || 'yt-channel-lookup');
    if (!lookup || !lookup.value.trim()) return notify('Paste a YouTube link or @handle first', 'error');

    btn.disabled = true;
    try {
        const data = await api('/api/admin/youtube/resolve', 'POST', { url: lookup.value.trim() });
        let fill = {};
        try { fill = JSON.parse(btn.getAttribute('data-fill') || '{}'); } catch { /* ignore */ }
        for (const [id, key] of Object.entries(fill)) {
            const el = document.getElementById(id);
            if (el && data[key] !== undefined && data[key] !== null) el.value = data[key];
        }
        notify('Channel found: ' + (data.channel_name || data.channel_id));
    } catch (err) {
        notify(err.message, 'error');
    } finally {
        btn.disabled = false;
    }
});

// Raw-JSON actions (e.g. database import from a textarea).
document.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-raw-action="import"]');
    if (!el) return;
    const area = document.getElementById('import-json');
    if (!area) return notify('Import textarea not found', 'error');
    let json;
    try { json = JSON.parse(area.value); }
    catch { return notify('Invalid JSON in the import box', 'error'); }
    try {
        await api(el.getAttribute('data-url'), 'POST', json);
        rememberFlash('Database imported');
        notify('Database imported');
        redirectTo(el.getAttribute('data-redirect'));
    } catch (err) {
        notify(err.message, 'error');
    }
});

// Surface any unexpected error instead of failing silently.
window.addEventListener('unhandledrejection', (event) => {
    notify('Unhandled error: ' + (event.reason && event.reason.message ? event.reason.message : String(event.reason)), 'error');
});
window.addEventListener('error', (event) => {
    if (event.message) notify('Script error: ' + event.message, 'error');
});

// Replay a flash message left by a redirect (e.g. "Saved" after a toggle reload).
try {
    const flash = sessionStorage.getItem('admin-flash');
    if (flash) {
        sessionStorage.removeItem('admin-flash');
        setTimeout(() => notify(flash), 50);
    }
} catch { /* ignore */ }
