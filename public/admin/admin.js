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

// Build the after-action flash message. data-flash may contain {field}
// placeholders that are filled from the response JSON (e.g. "Sent digest:
// {sent} streamer(s)"), defaulting to Saved/Removed.
function buildFlash(el, method, data) {
    let tpl = el.getAttribute('data-flash') || (method === 'POST' ? 'Saved' : 'Removed');
    if (data && typeof data === 'object') {
        tpl = tpl.replace(/\{(\w+)\}/g, (match, key) =>
            data[key] !== undefined && data[key] !== null ? String(data[key]) : match);
    }
    return tpl;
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
        const data = await api(el.getAttribute('data-url'), method, params);
        const flash = buildFlash(el, method, data);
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
        const data = await api(el.getAttribute('data-url'), 'POST', params);
        const flash = buildFlash(el, 'POST', data);
        rememberFlash(flash);
        notify(flash);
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

// ---------------------------------------------------------------------------
// Time-zone helpers + the daily YouTube digest schedule UX.
// Rule: crons are stored/executed in UTC; the admin never does conversions.
// Every control on /warden/youtube shows the same moment in BOTH zones. These
// helpers only bind to elements that exist, so other admin pages are untouched.
// ---------------------------------------------------------------------------

function pad2(n) { return String(n).padStart(2, '0'); }

function utcStamp(d) {
    return d.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '') + ' UTC';
}

function localStamp(d) {
    try {
        return d.toLocaleString(undefined, {
            weekday: 'short', year: 'numeric', month: 'short', day: 'numeric',
            hour: 'numeric', minute: '2-digit', second: '2-digit'
        });
    } catch { return d.toLocaleString(); }
}

function tzLabel() {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'local time'; }
    catch { return 'local time'; }
}

// "HH:MM" in the admin's local zone -> cron "M H * * *" in UTC. Constructs a
// Date at that local wall-clock time today, then reads the UTC components.
function localTimeToCron(value) {
    if (!value) return null;
    const m = String(value).match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const d = new Date();
    d.setHours(Number(m[1]), Number(m[2]), 0, 0);
    return `${d.getUTCMinutes()} ${d.getUTCHours()} * * *`;
}

// cron "M H * * *" (UTC) -> "HH:MM" in the admin's local zone.
function cronToLocalTime(cron) {
    const m = String(cron || '').trim().match(/^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/);
    if (!m) return null;
    const d = new Date();
    d.setUTCHours(Number(m[2]), Number(m[1]), 0, 0);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

let cronPreviewTimer = null;

// Ask the server to expand the cron to its next run (existing /api/admin/cron-next),
// then render it in both UTC and the admin's local time. `els` lets the
// announcement form reuse the digest card's machinery.
async function renderCronPreview(cron, els) {
    els = els || {};
    const el = els.preview || document.getElementById('digest-cron-preview');
    const nextEl = els.nextRun || document.getElementById('digest-next-run');
    const caption = els.caption || document.getElementById('digest-utc-caption');
    const advanced = els.advanced || document.getElementById('digest-cron-advanced');

    if (advanced && advanced.value !== cron) advanced.value = cron;

    if (caption) {
        const t = cronToLocalTime(cron);
        caption.textContent = t
            ? `= ${cron} UTC · ${t} your local (${tzLabel()})`
            : 'Pick a local time above — we convert it to UTC for you.';
    }
    if (el) el.textContent = 'Checking…';
    if (nextEl) nextEl.textContent = 'Checking…';

    clearTimeout(cronPreviewTimer);
    cronPreviewTimer = setTimeout(async () => {
        try {
            const r = await api('/api/admin/cron-next?schedule=' + encodeURIComponent(cron), 'GET');
            const next = new Date(r.next);
            const label = `${utcStamp(next)} · ${localStamp(next)} (${tzLabel()})`;
            if (el) { el.textContent = '✅ ' + label; el.style.color = '#16a34a'; }
            if (nextEl) nextEl.textContent = 'Next run: ' + label;
        } catch (err) {
            if (el) { el.textContent = '⚠ Invalid cron: ' + err.message; el.style.color = '#dc2626'; }
            if (nextEl) nextEl.textContent = 'Invalid cron — save will be rejected';
        }
    }, 350);
}

function initDigestTimezone() {
    const cronInput = document.getElementById('digest-cron');
    const timeInput = document.getElementById('digest-local-time');
    const advanced = document.getElementById('digest-cron-advanced');
    if (!cronInput) return;

    const sync = (cron) => {
        cronInput.value = cron;
        const t = cronToLocalTime(cron);
        if (timeInput && t) timeInput.value = t;
        renderCronPreview(cron);
    };

    document.querySelectorAll('[data-cron-preset]').forEach((btn) => {
        btn.addEventListener('click', () => sync(btn.getAttribute('data-cron-preset')));
    });

    if (timeInput) {
        timeInput.addEventListener('input', () => {
            const cron = localTimeToCron(timeInput.value);
            if (cron) sync(cron);
        });
    }
    if (advanced) {
        advanced.addEventListener('input', () => {
            const cron = advanced.value.trim();
            cronInput.value = cron;
            const t = cronToLocalTime(cron);
            if (timeInput && t) timeInput.value = t;
            renderCronPreview(cron);
        });
    }

    // Initial state from the stored (server-rendered) cron.
    sync(cronInput.value || '0 21 * * *');
}

function initTimezoneClocks() {
    const utcEl = document.getElementById('tz-clock-utc');
    const localEl = document.getElementById('tz-clock-local');
    if (!utcEl && !localEl) return;
    const tick = () => {
        const now = new Date();
        if (utcEl) utcEl.textContent = utcStamp(now);
        if (localEl) localEl.textContent = localStamp(now) + ' · ' + tzLabel();
        setTimeout(tick, 1000);
    };
    tick();
}

// Client-side guard for the digest settings form: never let an obviously empty
// cron through; the server validates the real syntax. Also sync the enabled
// state so the hidden cron always reflects the latest choice.
document.addEventListener('submit', (e) => {
    const cronInput = document.getElementById('digest-cron');
    const advanced = document.getElementById('digest-cron-advanced');
    if (!cronInput || !advanced) return;
    const form = e.target.closest('form[data-form]');
    if (!form) return;
    const action = String(form.getAttribute('action') || '');
    if (!action.includes('/youtube/digest/settings')) return;
    cronInput.value = advanced.value.trim();
    if (!cronInput.value) {
        e.preventDefault();
        notify('Enter a digest time or cron before saving', 'error');
    }
});

// The announcement/broadcast form gets the same dual-zone cron UX as the
// digest card: pick a LOCAL time -> the UTC cron + live next-run preview.
function initAnnouncementTimezone() {
    const form = document.querySelector('form[data-ann-cron]');
    if (!form) return;
    const cronInput = form.querySelector('[name="cron_schedule"]');
    const timeInput = form.querySelector('[data-cron-time]');
    const advanced = form.querySelector('[data-cron-advanced]');
    if (!cronInput || !timeInput) return;

    const els = {
        preview: form.querySelector('[data-cron-preview]'),
        nextRun: form.querySelector('[data-cron-next-run]'),
        caption: form.querySelector('[data-cron-caption]'),
        advanced,
    };

    const sync = (cron) => {
        cronInput.value = cron;
        const t = cronToLocalTime(cron);
        if (t) timeInput.value = t;
        renderCronPreview(cron, els);
    };

    form.querySelectorAll('[data-cron-preset]').forEach((btn) => {
        btn.addEventListener('click', () => sync(btn.getAttribute('data-cron-preset')));
    });

    timeInput.addEventListener('input', () => {
        const cron = localTimeToCron(timeInput.value);
        if (cron) sync(cron);
    });

    if (advanced) {
        advanced.addEventListener('input', () => {
            const cron = advanced.value.trim();
            cronInput.value = cron;
            const t = cronToLocalTime(cron);
            if (t) timeInput.value = t;
            renderCronPreview(cron, els);
        });
    }

    if (cronInput.value) sync(cronInput.value);
}

// Live client-side filtering for long lists/tables/card feeds.
// Usage: <input data-list-filter="#table-id" data-list-filter-item="tbody > tr">
function initListFilters() {
    document.querySelectorAll('[data-list-filter]').forEach((input) => {
        const list = document.querySelector(input.getAttribute('data-list-filter'));
        if (!list) return;
        const itemSel = input.getAttribute('data-list-filter-item') || 'tbody > tr';
        const apply = () => {
            const q = input.value.trim().toLowerCase();
            list.querySelectorAll(itemSel).forEach((item) => {
                const show = !q || (item.textContent || '').toLowerCase().includes(q);
                item.style.display = show ? '' : 'none';
            });
        };
        input.addEventListener('input', apply);
    });
}

initDigestTimezone();
initTimezoneClocks();
initAnnouncementTimezone();
initListFilters();
