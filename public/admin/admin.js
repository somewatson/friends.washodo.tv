// Washodo Ward Admin — server-rendered pages + thin action helper.
// This is NOT an SPA: every page is rendered by the server; this script only
// submits actions (toggles, saves, deletes) and reloads.
const BASE_URL = window.location.origin;

// --- Sidebar nav: retain scroll position across page loads ------------------
// The warden sidebar (div.nav-menu) scrolls inside a fixed-height sidebar; on
// every page load it starts at the top. Remember where the operator was and
// put it back, so clicking a nav link deep in the list doesn't lose their spot.
(function () {
    var KEY = 'wardo_warden_nav_scroll';
    var nav = document.querySelector('.nav-menu');
    if (!nav) return;
    var saved = null;
    try { saved = parseInt(sessionStorage.getItem(KEY), 10); } catch (e) { /* blocked storage */ }
    var save = function () {
        try { sessionStorage.setItem(KEY, String(nav.scrollTop || 0)); } catch (e) { /* blocked storage */ }
    };
    var restore = function () {
        if (saved && saved > 0 && nav.scrollHeight > saved) {
            nav.scrollTop = saved;
            return;
        }
        // First visit (or a fresh tab): instead of a remembered offset, keep the
        // current page's nav item in view.
        var active = nav.querySelector('.nav-item.active');
        if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
    };
    if (document.readyState !== 'loading') restore();
    else document.addEventListener('DOMContentLoaded', restore);
    window.addEventListener('load', function () { setTimeout(restore, 0); }); // late layout shifts
    var t = null;
    nav.addEventListener('scroll', function () {
        clearTimeout(t);
        t = setTimeout(save, 120);
    }, { passive: true });
    window.addEventListener('pagehide', save); // link-click leaves the page
    // Click a nav link while scrolled somewhere — persist before navigating.
    nav.addEventListener('click', function (e) {
        if (e.target && e.target.closest && e.target.closest('a')) save();
    });
})();

// --- Localize [data-utc] timestamps (recap rows, clip cards, etc.) ----------
// Render the visitor's local time in their browser zone, keeping the UTC
// anchor visible alongside and in the hover title — dual context.
(function () {
    function pad(n) { return String(n).padStart(2, '0'); }
    function localize(el) {
        if (el.dataset && el.dataset.localized) return;
        el.dataset.localized = '1';
        var iso = el.getAttribute('data-utc');
        if (!iso) return;
        var d = new Date(iso);
        if (isNaN(d.getTime())) return;
        var utc = d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) + ' ' +
            pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ' UTC';
        var local = d.toLocaleString();
        var sep = document.createElement('span');
        sep.textContent = ' · ' + utc;
        sep.style.opacity = '0.6';
        sep.style.fontSize = '0.92em';
        el.textContent = local + ' ';
        el.appendChild(sep);
        el.title = 'Local: ' + local + ' — ' + utc;
    }
    document.querySelectorAll('[data-utc]').forEach(localize);
    // Images/tables can inject later nodes — one pass on load catches stragglers.
    window.addEventListener('load', function () { document.querySelectorAll('[data-utc]').forEach(localize); });
})();

function notify(message, type = 'success') {
    if (type === 'error') console.error('[admin]', message);
    let text = typeof message === 'string' ? message
        : (message && typeof message === 'object' ? JSON.stringify(message) : String(message || ''));
    if (!text) text = 'Done';
    const toast = document.getElementById('notification-toast');
    if (!toast) return;
    toast.textContent = text;
    toast.className = type === 'success' ? 'toast-success' : 'toast-error';
    toast.classList.add('show');
    clearTimeout(toast._hideTimer);
    // Errors stay up longer so the reason is actually readable.
    toast._hideTimer = setTimeout(() => toast.classList.remove('show'), type === 'error' ? 8500 : 4000);
}

async function api(path, method = 'GET', body = null) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
        const options = { method, headers: { 'Content-Type': 'application/json' }, signal: controller.signal };
        if (body !== null && body !== undefined) options.body = JSON.stringify(body);
        let res;
        try {
            res = await fetch(BASE_URL + path, options);
        } catch (err) {
            // Network/DNS/CORS failures surface as a bare 'Failed to fetch' —
            // name the call so the toast (and logs) say what actually failed.
            const why = err && err.name === 'AbortError' ? 'Timed out' : ((err && err.message) || 'Failed to fetch');
            throw new Error(why + ' (' + method + ' ' + path + ')', { cause: err });
        }
        if (!res.ok) {
            let message = '';
            try {
                const data = await res.json();
                if (data && typeof data.error === 'string' && data.error) message = data.error;
            } catch { /* body is not JSON */ }
            if (!message) {
                try { message = (await res.text()).trim().slice(0, 200); } catch { message = ''; }
            }
            if (res.status === 401) message = message || 'Not authorized.';
            else if (res.status === 403) message = message || 'Request rejected (403).';
            else if (res.status === 429) message = 'Rate limited — try again in a moment.';
            else if (res.status >= 500) message = 'Server error — check the logs.';
            throw new Error((message || ('HTTP ' + res.status)) + ' (' + method + ' ' + path + ')');
        }
        return res.json();
    } finally {
        clearTimeout(timer);
    }
}

function redirectTo(url) {
    if (url) window.location.href = url;
    else window.location.reload();
}

function rememberFlash(msg, type) {
    try { sessionStorage.setItem('admin-flash', JSON.stringify({ m: msg, t: type || 'success' })); } catch { /* ignore */ }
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

// Endpoints that reply "HTTP 200 with { ok: false, … }" are business errors
// (e.g. a failed Copyparty test) — they must toast red, not green.
function isErrorResult(data) {
    return !!(data && typeof data === 'object' && data.ok === false);
}

// Generic action buttons (POST / DELETE with params, optional confirm/redirect).
document.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-action]');
    if (!el) return;
    const actionUrl = el.getAttribute('data-url');
    if (!actionUrl) { console.warn('[admin] action element is missing data-url', el); return; }
    e.preventDefault();
    if (el.getAttribute('data-confirm') && !window.confirm(el.getAttribute('data-confirm'))) return;

    const method = (el.getAttribute('data-action') === 'del' ? 'DELETE' : 'POST').toUpperCase();
    const params = resolveChecked(parseParams(el), true);
    try {
        const data = await api(actionUrl, method, params);
        const flash = buildFlash(el, method, data);
        const type = isErrorResult(data) ? 'error' : undefined;
        rememberFlash(flash, type);
        notify(flash, type);
        redirectTo(el.getAttribute('data-redirect'));
    } catch (err) {
        notify(err.message, 'error');
    }
});

// Toggle switches (checkboxes) — submit immediately.
document.addEventListener('change', async (e) => {
    const el = e.target.closest('[data-change-action]');
    if (!el) return;
    const changeUrl = el.getAttribute('data-url');
    if (!changeUrl) { console.warn('[admin] change element is missing data-url', el); return; }
    const params = parseParams(el);
    // Selects post their chosen value via a `__VALUE__` placeholder (checked
    // doesn't exist on a <select>; e.g. the per-streamer mod-override control).
    if (el.tagName === 'SELECT') {
        for (const k of Object.keys(params)) {
            if (params[k] === '__VALUE__') params[k] = el.value;
        }
    }
    const resolved = resolveChecked(params, el.checked);
    const previous = el.checked;
    try {
        const data = await api(changeUrl, 'POST', resolved);
        const flash = buildFlash(el, 'POST', data);
        const type = isErrorResult(data) ? 'error' : undefined;
        rememberFlash(flash, type);
        notify(flash, type);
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
        const formAction = form.getAttribute('action');
        if (!formAction) { console.warn('[admin] form is missing action', form); return; }
        const result = await api(formAction, 'POST', data);
        const type = isErrorResult(result) ? 'error' : 'success';
        rememberFlash(type === 'error' ? (result.error || 'Save failed.') : 'Saved', type);
        notify(type === 'error' ? (result.error || 'Save failed.') : 'Saved', type === 'error' ? 'error' : undefined);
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
    const raw = sessionStorage.getItem('admin-flash');
    if (raw) {
        sessionStorage.removeItem('admin-flash');
        let msg = raw;
        let type;
        try { const j = JSON.parse(raw); if (j && typeof j.m === 'string') { msg = j.m; type = j.t; } } catch { /* legacy plain-string flash */ }
        setTimeout(() => notify(msg, type === 'error' ? 'error' : undefined), 50);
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
            const explain = r && r.explain ? ` — "${r.explain}"` : '';
            if (el) { el.textContent = '✅ ' + label + explain; el.style.color = '#16a34a'; }
            if (nextEl) nextEl.textContent = 'Next run: ' + label + explain;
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
        if (advanced) advanced.value = cron;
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
        // Typing in the advanced field must never rewrite its own value — that
        // ate spaces and jumped the cursor on every keystroke.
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
        // advanced IS the stored cron field here — never rewrite its own value
        // while typing (that ate spaces / jumped the cursor); the server gets
        // it verbatim on save and the preview validates it live.
        advanced.addEventListener('input', () => {
            const cron = advanced.value.trim();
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

// Shared escaped-HTML helper (used by all client-rendered previews; titles and
// channel names come from external services).
function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Renders a message preview payload (server-composed title/lines/thumbnail) plus
// the "who will receive this" summary, styled like the digest preview panel.
function renderMessagePreview(data) {
    if (!data || !data.message) return '<div style="color:#6b7280;">No preview available.</div>';
    const targets = data.targets || { receiving: { total: 0, discord: 0, mattermost: 0 } };
    const total = targets.receiving ? targets.receiving.total : 0;
    const head = `${total > 0 ? '✅' : '⚠'} Will reach ${total} server(s) ` +
        `(${targets.receiving.discord || 0} Discord · ${targets.receiving.mattermost || 0} Mattermost).`;
    const lines = (data.message.lines || []).map((l) => `<div>${escapeHtml(l)}</div>`).join('');
    return `
        <div style="display:flex; align-items:center; gap:10px; padding:8px 12px; border:1px solid #e4e2dd; border-radius:8px; background:${total > 0 ? 'rgba(22,163,74,0.06)' : 'rgba(180,83,9,0.06)'}; margin-bottom:10px;">
            <span style="font-size:0.85rem; color:#374151;">${escapeHtml(head)}</span>
        </div>
        <div style="display:flex; gap:14px; align-items:flex-start; border:1px solid #e4e2dd; border-radius:10px; padding:12px; background:#f5f3ee;">
            ${data.message.thumbnail ? `<img src="${escapeHtml(data.message.thumbnail)}" alt="" loading="lazy" style="width:120px; flex:none; border-radius:6px;">` : ''}
            <div style="font-family:monospace; font-size:0.9em; color:#1b1c19; white-space:pre-wrap; min-width:0;">
                <div style="font-weight:700;">${escapeHtml(data.message.title || '')}</div>
                ${lines}
                ${data.message.footer ? `<div style="margin-top:8px; color:#6b7280; font-size:0.85em;">${escapeHtml(data.message.footer)}</div>` : ''}
            </div>
        </div>`;
}

// "Preview next digest" — fetches the exact upcoming digest payload and renders
// it inline. Never sends anything. All dynamic text is escaped (titles come
// from YouTube).
function initDigestPreview() {
    const container = document.getElementById('digest-preview');
    const btn = document.querySelector('[data-digest-preview]');
    if (!container) return;

    const render = (data) => {
        if (!data || !data.items || !data.items.length) {
            container.innerHTML = '<div style="padding:12px 14px; border:1px solid #e4e2dd; border-radius:10px; background:#f5f3ee;">No new videos to report — the digest will not be sent.</div>';
            return;
        }
        const rows = data.items.map((i) => `
            <div style="display:flex; gap:10px; align-items:center; padding:8px 0; border-bottom:1px solid #eee;">
                ${i.thumbnail ? `<img src="${escapeHtml(i.thumbnail)}" alt="" loading="lazy" style="width:64px; height:36px; object-fit:cover; border-radius:4px; flex:none;">` : ''}
                <div style="min-width:0;">
                    <div style="font-weight:600;"><a href="${escapeHtml(i.url)}" target="_blank" rel="noopener" style="color:#a970ff;">${escapeHtml(i.title || 'Untitled video')}</a></div>
                    <div style="color:#6b7280; font-size:0.85em;">${escapeHtml(i.channel_name || i.channel_id)}</div>
                </div>
            </div>`).join('');
        container.innerHTML = `
            <div style="border:1px solid #e4e2dd; border-radius:10px; overflow:hidden;">
                <div style="padding:8px 12px; background:#f5f3ee; font-size:0.85em; color:#374151;">${data.items.length} channel(s) will be in the next digest.</div>
                ${rows}
            </div>`;
    };

    const load = async () => {
        try {
            const data = await api('/api/admin/youtube/digest/preview', 'GET');
            render(data);
        } catch (err) {
            container.innerHTML = `<span style="color:var(--danger-color);">Preview failed: ${escapeHtml(err.message)}</span>`;
        }
    };

    if (btn) btn.addEventListener('click', (e) => { e.preventDefault(); load(); });
    load();
}

// Per-announcement broadcast preview (expand/collapse on the Broadcasts page).
function initAnnouncementPreviews() {
    document.querySelectorAll('[data-ann-preview-btn]').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
            e.preventDefault();
            const id = btn.getAttribute('data-ann-preview-btn');
            const panel = document.getElementById('ann-preview-' + id);
            if (!panel) return;
            if (!panel.hidden) { panel.hidden = true; return; }
            panel.hidden = false;
            panel.innerHTML = '<span style="color:#6b7280;">Loading…</span>';
            try {
                const data = await api('/api/admin/announcements/' + encodeURIComponent(id) + '/preview', 'GET');
                panel.innerHTML = renderMessagePreview(data);
            } catch (err) {
                panel.innerHTML = '<span style="color:var(--danger-color);">Preview failed: ' + escapeHtml(err.message) + '</span>';
            }
        });
    });
}

// Twitch go-live alert preview (single instance on the streamer detail page).
function initLivePreview() {
    const btn = document.querySelector('[data-live-preview]');
    if (!btn) return;
    const panel = document.querySelector(btn.getAttribute('data-render') || '#live-preview-panel');
    btn.addEventListener('click', async (e) => {
        e.preventDefault();
        if (!panel) return;
        if (!panel.hidden) { panel.hidden = true; return; }
        panel.hidden = false;
        panel.innerHTML = '<span style="color:#6b7280;">Loading…</span>';
        try {
            const data = await api(btn.getAttribute('data-url'), 'GET');
            panel.innerHTML = renderMessagePreview(data);
        } catch (err) {
            panel.innerHTML = '<span style="color:var(--danger-color);">Preview failed: ' + escapeHtml(err.message) + '</span>';
        }
    });
}

// Per-channel immediate YouTube live-alert preview (YouTube page rows).
function initYtLivePreview() {
    const panel = document.getElementById('yt-live-preview-panel');
    if (!panel) return;
    document.querySelectorAll('[data-yt-live-preview]').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
            e.preventDefault();
            panel.hidden = false;
            panel.innerHTML = '<span style="color:#6b7280;">Loading…</span>';
            try {
                const data = await api(btn.getAttribute('data-url'), 'GET');
                panel.innerHTML = renderMessagePreview(data);
            } catch (err) {
                panel.innerHTML = '<span style="color:var(--danger-color);">Preview failed: ' + escapeHtml(err.message) + '</span>';
            }
            panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        });
    });
}

// Analytics "Refresh Metrics": fire-and-forget once (the server returns
// immediately), then poll /api/analytics/summary until lastUpdated advances,
// and finally reload. Gives real feedback instead of the old request that would
// stall past the client's 20s timeout and fail with an error.
function initAnalyticsRefresh() {
    const btn = document.querySelector('[data-refresh-metrics]');
    if (!btn) return;
    const baseline = btn.getAttribute('data-updated-at') || '';
    const originalHtml = btn.innerHTML;
    const status = document.getElementById('analytics-refresh-status');

    const setStatus = (text, color) => {
        if (status) { status.textContent = text; status.style.color = color || '#6b7280'; }
    };

    const pollUntilUpdated = () => new Promise((resolve) => {
        const deadline = Date.now() + 120000; // give the Twitch-paced pass up to 2 min
        const tick = async () => {
            if (Date.now() > deadline) return resolve(false);
            try {
                const sum = await api('/api/analytics/summary', 'GET');
                if (sum && sum.lastUpdated && sum.lastUpdated !== baseline) return resolve(true);
            } catch { /* transient; keep polling */ }
            setTimeout(tick, 2500);
        };
        setTimeout(tick, 1500);
    });

    btn.addEventListener('click', async (e) => {
        e.preventDefault();
        if (btn.disabled) return;
        btn.disabled = true;
        btn.innerHTML = '⏳ Refreshing…';
        setStatus('Collecting Twitch, Discord &amp; YouTube — this can take a while…', '#b45309');
        try {
            await api('/api/admin/analytics/refresh', 'POST', {});
            rememberFlash('Analytics refreshed');
            notify('Analytics refreshed');
            const updated = await pollUntilUpdated();
            if (!updated) setStatus('Still running in the background — reloading to show what we have.', '#6b7280');
            else setStatus('Done.', '#16a34a');
            setTimeout(() => window.location.reload(), 250);
        } catch (err) {
            btn.disabled = false;
            btn.innerHTML = originalHtml;
            setStatus('', '');
            notify('Metrics refresh failed to start: ' + err.message, 'error');
        }
    });
}

// "Verify channel IDs": compares every channel's stored channel_id against the
// canonical id its URL/@handle resolves to, then lets you re-point mismatches.
function initYtVerify() {
    const btn = document.querySelector('[data-yt-verify]');
    if (!btn) return;
    const panel = document.querySelector(btn.getAttribute('data-render') || '#yt-verify-panel');
    if (!panel) return;

    const row = (c) => {
        const mm = c.status === 'mismatch';
        const pill = c.status === 'ok' ? '<span class="status-pill" style="--pill-color:#16a34a;">OK</span>'
            : c.status === 'mismatch' ? '<span class="status-pill" style="--pill-color:#dc2626;">Mismatch</span>'
            : '<span class="status-pill" style="--pill-color:#b45309;">Error</span>';
        const fix = mm
            ? `<button class="btn-danger" data-yt-fix data-id="${escapeHtml(String(c.id))}" data-channel-id="${escapeHtml(String(c.resolvedId))}" data-name="${escapeHtml(c.resolvedName || '')}" data-url="${escapeHtml(c.url || '')}">Fix → ${escapeHtml(c.channel_id || '')}</button>`
            : '';
        return `
            <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap; padding:8px 0; border-bottom:1px solid #eee;">
                ${pill}
                <div style="min-width:0;">
                    <div style="font-weight:600;">${escapeHtml(c.channel_name || c.channel_id)}</div>
                    <div style="color:#6b7280; font-size:0.85em;">
                        stored <code>${escapeHtml(c.channel_id || '')}</code>
                        ${mm ? ` → correct <code>${escapeHtml(c.resolvedId || '')}</code>` : ''}
                        ${c.status === 'error' ? `<span style="color:var(--danger-color);">${escapeHtml(c.error || 'could not resolve')}</span>` : ''}
                    </div>
                </div>
                <span style="margin-left:auto;">${fix}</span>
            </div>`;
    };

    const render = (data) => {
        const list = (data && data.results) || [];
        const mm = list.filter((c) => c.status === 'mismatch').length;
        const err = list.filter((c) => c.status === 'error').length;
        panel.innerHTML = `
            <div style="border:1px solid #e4e2dd; border-radius:10px; overflow:hidden;">
                <div style="padding:8px 12px; background:#f5f3ee; font-size:0.85em; color:#374151;">
                    ${list.length} channel(s) · ${mm} mismatch(es) · ${err} error(s)${mm ? ' — Fix repoints the row to the correct channel.' : ''}
                </div>
                ${list.map(row).join('')}
            </div>`;
    };

    btn.addEventListener('click', async (e) => {
        e.preventDefault();
        panel.hidden = false;
        panel.innerHTML = '<span style="color:#6b7280;">Verifying…</span>';
        try {
            render(await api('/api/admin/youtube/verify', 'POST', {}));
        } catch (err) {
            panel.innerHTML = '<span style="color:var(--danger-color);">Verify failed: ' + escapeHtml(err.message) + '</span>';
            notify(err.message, 'error');
        }
    });

    // "Fix" buttons are injected after render, so delegate.
    document.addEventListener('click', async (e) => {
        const fix = e.target.closest('[data-yt-fix]');
        if (!fix) return;
        e.preventDefault();
        const prev = fix.innerHTML;
        fix.disabled = true;
        fix.innerHTML = 'Fixing…';
        try {
            await api('/api/admin/youtube/repoint', 'POST', {
                id: fix.getAttribute('data-id'),
                channel_id: fix.getAttribute('data-channel-id'),
                channel_name: fix.getAttribute('data-name') || null,
                url: fix.getAttribute('data-url') || null,
            });
            rememberFlash('Channel repointed — refreshed');
            notify('Channel repointed');
            window.location.reload();
        } catch (err) {
            fix.disabled = false;
            fix.innerHTML = prev;
            notify('Repoint failed: ' + err.message, 'error');
        }
    });
}

// Mentions autocomplete for the feed post form: typing @ in the post textarea
// pops a picker of tracked streamers. Click or ArrowUp/Down + Enter/Tab inserts
// "@username". Only initializes when the feed post textarea is present.
function initMentionsPicker() {
    var textarea = document.getElementById('feed-post-text');
    if (!textarea) return;
    var host = [];

    var wrapper = document.createElement('div');
    wrapper.style.position = 'relative';
    textarea.parentNode.insertBefore(wrapper, textarea);
    wrapper.appendChild(textarea);

    var picker = document.createElement('div');
    picker.className = 'feed-mention-picker';
    picker.setAttribute('role', 'listbox');
    picker.hidden = true;
    wrapper.appendChild(picker);

    var matches = [];
    var selected = 0;

    // The partial @query right before the caret, or null when not in a mention.
    function currentQuery() {
        var before = textarea.value.slice(0, textarea.selectionStart);
        var at = before.lastIndexOf('@');
        if (at === -1) return null;
        var tail = before.slice(at + 1);
        if (!/^[A-Za-z0-9_]*$/.test(tail)) return null;
        return tail.toLowerCase();
    }

    function close() {
        picker.hidden = true;
        picker.innerHTML = '';
        matches = [];
    }

    function insert(username) {
        if (!username) return;
        var before = textarea.value.slice(0, textarea.selectionStart);
        var at = before.lastIndexOf('@');
        if (at === -1) return;
        textarea.value = before.slice(0, at) + '@' + username + ' ' + textarea.value.slice(textarea.selectionStart);
        textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
        close();
        textarea.focus();
        notify('Mentioned @' + username);
    }

    function highlight() {
        Array.prototype.forEach.call(picker.children, function (el, i) {
            el.classList.toggle('selected', i === selected);
        });
    }

    function render() {
        // Read lazily so the picker works regardless of script order (the admin
        // bundle runs before the FEED_STREAMERS embed on some pages).
        var streamers = window.FEED_STREAMERS;
        host = (Array.isArray(streamers) ? streamers : []).filter(Boolean);

        var q = currentQuery();
        if (q === null) { close(); return; }
        matches = host.filter(function (u) { return u.indexOf(q) === 0; }).slice(0, 8);
        if (!matches.length) { close(); return; }
        selected = 0;
        picker.innerHTML = '';
        matches.forEach(function (u) {
            var option = document.createElement('button');
            option.type = 'button';
            option.className = 'feed-mention-option';
            option.setAttribute('role', 'option');
            option.textContent = '@' + u;
            option.addEventListener('mousedown', function (e) { e.preventDefault(); insert(u); });
            picker.appendChild(option);
        });
        highlight();
        picker.hidden = false;
    }

    textarea.addEventListener('input', render);

    textarea.addEventListener('keydown', function (e) {
        if (picker.hidden) return;
        if (e.key === 'ArrowDown') { e.preventDefault(); selected = (selected + 1) % matches.length; highlight(); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); selected = (selected - 1 + matches.length) % matches.length; highlight(); }
        else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); insert(matches[selected]); }
        else if (e.key === 'Escape') { e.preventDefault(); close(); }
    });

    textarea.addEventListener('blur', function () { setTimeout(close, 120); });
}

// In-place editing for admin posts in the feed moderation table: toggles an
// inline edit row (✏️), Save posts to /api/admin/feed/:id/edit and reloads.
function initFeedPostEdit() {
    document.querySelectorAll('[data-feed-edit]').forEach(function (btn) {
        btn.addEventListener('click', function () {
            var row = document.getElementById('feed-edit-' + btn.getAttribute('data-feed-edit'));
            if (!row) return;
            row.hidden = !row.hidden;
            if (!row.hidden) {
                var first = row.querySelector('[name="text"]');
                if (first) first.focus();
            }
        });
    });

    document.addEventListener('click', async function (e) {
        var save = e.target.closest('[data-feed-save]');
        if (!save) return;
        var row = document.getElementById('feed-edit-' + save.getAttribute('data-feed-save'));
        if (!row) return;
        var text = (row.querySelector('[name="text"]').value || '').trim();
        var url = (row.querySelector('[name="url"]').value || '').trim();
        if (!text) return notify('Post text is required', 'error');
        save.disabled = true;
        try {
            await api('/api/admin/feed/' + save.getAttribute('data-feed-save') + '/edit', 'POST', { text: text, url: url || null });
            rememberFlash('Post updated');
            window.location.reload();
        } catch (err) {
            save.disabled = false;
            notify(err.message, 'error');
        }
    });

    document.addEventListener('click', function (e) {
        var cancel = e.target.closest('[data-feed-cancel]');
        if (!cancel) return;
        var row = document.getElementById('feed-edit-' + cancel.getAttribute('data-feed-cancel'));
        if (row) row.hidden = true;
    });
}

// GitHub-style type-to-confirm destructive actions. The confirmation PAGE is the
// guard: the button stays disabled until the typed text exactly matches
// data-expect, and the server re-verifies the match before deleting anything.
// Optional `data-confirm` shows a final confirm popup after the typed check
// (used where destructive scope is hard to undo — e.g. deleting Discord
// channels, whereas the streamer flow deliberately has no popup). Optional
// `data-flash` overrides the success toast (may use {response} fields).
function initTypedDelete() {
    document.querySelectorAll('[data-typed-del]').forEach((btn) => {
        const input = document.querySelector(btn.getAttribute('data-confirm-input'));
        if (!input) return;
        const expect = String(btn.getAttribute('data-expect') || '').trim().toLowerCase();
        const originalLabel = btn.textContent;

        const setState = () => {
            btn.disabled = input.value.trim().toLowerCase() !== expect;
        };
        input.addEventListener('input', setState);
        setState();

        btn.addEventListener('click', async (e) => {
            e.preventDefault();
            if (btn.disabled) return;
            const typed = input.value.trim();
            if (typed.toLowerCase() !== expect) {
                notify("Type the streamer's name exactly to confirm", 'error');
                return;
            }
            const confirmMsg = btn.getAttribute('data-confirm');
            if (confirmMsg && !window.confirm(confirmMsg)) return;
            btn.disabled = true;
            btn.textContent = 'Removing…';
            try {
                const data = await api(btn.getAttribute('data-url'), 'POST', { confirm: typed });
                const r = (data && data.removed) || {};
                const parts = [];
                if (Number(r.youtubeChannels) > 0) parts.push(Number(r.youtubeChannels) + (Number(r.youtubeChannels) === 1 ? ' YouTube channel' : ' YouTube channels'));
                if (Number(r.links) > 0) parts.push(Number(r.links) + (Number(r.links) === 1 ? ' link' : ' links'));
                if (Number(r.pending) > 0) parts.push(Number(r.pending) + ' pending');
                let flash = btn.getAttribute('data-flash')
                    || 'Removed ' + expect + (parts.length ? ' — ' + parts.join(', ') : '');
                if (data && typeof data === 'object') {
                    flash = flash.replace(/\{(\w+)\}/g, (match, key) =>
                        data[key] !== undefined && data[key] !== null ? String(data[key]) : match);
                }
                rememberFlash(flash);
                notify(flash);
                window.location.href = btn.getAttribute('data-redirect') || '/warden/streamers';
            } catch (err) {
                btn.disabled = false;
                btn.textContent = originalLabel;
                notify(err.message, 'error');
            }
        });
    });
}

initDigestTimezone();
initTimezoneClocks();
initAnnouncementTimezone();
initListFilters();
initDigestPreview();
initAnnouncementPreviews();
initLivePreview();
initYtLivePreview();
initYtVerify();
initAnalyticsRefresh();
initMentionsPicker();
initFeedPostEdit();
initTypedDelete();

// Keeps the active nav item in view. The left sidebar scrolls independently,
// so after landing on a deep page the current item would otherwise sit out of
// sight at the top. Scrolls only the sidebar (never the page) so the active
// link stays roughly 6px from the top of the visible area.
(function initNavScrollRestore() {
    const side = document.querySelector('.sidebar');
    const active = side ? side.querySelector('.nav-item.active') : null;
    if (!side || !active) return;
    const r = active.getBoundingClientRect();
    const b = side.getBoundingClientRect();
    const absTop = (r.top - b.top) + side.scrollTop; // offset within the full content
    const absBottom = absTop + r.height;
    if (absTop < side.scrollTop || absBottom > side.scrollTop + side.clientHeight) {
        side.scrollTop = Math.max(0, absTop - 6);
    }
})();
