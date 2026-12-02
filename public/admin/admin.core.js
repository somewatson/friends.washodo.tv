const API_KEY = window.WARDEN_API_KEY || '';
const BASE_URL = window.location.origin;

async function api(path, method = 'GET', body = null) {
    // Abort after 15s so a hung upstream call surfaces a visible error
    // instead of leaving the panel on an eternal loading state.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
        const headers = { 'Content-Type': 'application/json' };
        // The admin panel authenticates via the warden_auth cookie, so the
        // API key header is only sent if this page actually sets one.
        if (API_KEY) headers['X-API-KEY'] = API_KEY;
        const options = { method, headers, signal: controller.signal };
        if (body) options.body = JSON.stringify(body);
        const res = await fetch(`${BASE_URL}${path}`, options);
        if (!res.ok) throw new Error(await res.text());
        return res.json();
    } finally {
        clearTimeout(timer);
    }
}

function toggleSidebar() {
    const sidebar = document.querySelector('.sidebar');
    const mainContent = document.querySelector('.main-content');
    const btn = document.querySelector('.collapse-btn span');
    
    sidebar.classList.toggle('collapsed');
    mainContent.classList.toggle('expanded');
    
    if (sidebar.classList.contains('collapsed')) {
        btn.textContent = '▶';
    } else {
        btn.textContent = '◀';
    }
}

function notify(message, type = 'success') {
    const toast = document.getElementById('notification-toast');
    toast.textContent = message;
    toast.className = type === 'success' ? 'toast-success' : 'toast-error';
    toast.classList.add('show');
    setTimeout(() => toast.classList.remove('show'), 4000);
}

async function handlePageLoad() {
    document.body.dataset.loaded = 'false';
    const path = window.location.pathname;
    const contentArea = document.getElementById('content-area');
    const titleEl = document.getElementById('page-title');
    const descEl = document.getElementById('page-desc');

    if (!document.documentElement.dataset.theme) {
        document.documentElement.dataset.theme = 'agency';
    }

    document.querySelectorAll('.nav-item').forEach(item => item.classList.remove('active'));
    
    let loadPromise;
    try {
        if (path === '/warden/streamers') {
            document.getElementById('nav-streamers').classList.add('active');
            titleEl.textContent = 'Manage Streamers';
            descEl.textContent = 'Add and organize tracked community members and friends.';
            loadPromise = renderStreamers(contentArea);
        } else if (path === '/warden/discord') {
            document.getElementById('nav-discord').classList.add('active');
            titleEl.textContent = 'Discord Integrations';
            descEl.textContent = 'Configure announcement channels for Discord servers.';
            loadPromise = Promise.all([renderDiscord(contentArea), updateDiscordGlobalStatus()]);
        } else if (path === '/warden/mattermost') {
            document.getElementById('nav-mattermost').classList.add('active');
            titleEl.textContent = 'Mattermost Configs';
            descEl.textContent = 'Configure webhooks for Mattermost servers.';
            loadPromise = renderMattermost(contentArea);
        } else if (path === '/warden/broadcasts') {
            document.getElementById('nav-broadcasts').classList.add('active');
            titleEl.textContent = 'Community Broadcasts';
            descEl.textContent = 'Manage global settings and scheduled announcements.';
            loadPromise = renderBroadcasts(contentArea);
        } else if (path === '/warden/analytics') {
            document.getElementById('nav-analytics').classList.add('active');
            titleEl.textContent = 'Network Analytics';
            descEl.textContent = 'Aggregate reach and impact across Twitch, Discord, and YouTube.';
            loadPromise = renderAnalytics(contentArea);
        } else if (path === '/warden/system') {
            document.getElementById('nav-system').classList.add('active');
            titleEl.textContent = 'System Tools';
            descEl.textContent = 'Database maintenance and portability tools.';
            loadPromise = renderSystem(contentArea);
        } else if (path === '/warden/logs') {
            document.getElementById('nav-logs').classList.add('active');
            titleEl.textContent = 'Application Logs';
            descEl.textContent = 'Review system events grouped by type.';
            loadPromise = renderLogs(contentArea);
        } else if (path === '/warden/discord-logs') {
            document.getElementById('nav-discord-logs').classList.add('active');
            titleEl.textContent = 'Discord Interaction Logs';
            descEl.textContent = 'Review messages and commands received by the Discord bot.';
            loadPromise = renderDiscordLogs(contentArea);
        } else {
            window.location.href = '/warden/streamers';
            return;
        }
    } catch (e) {
        // A missing/invalid page script must never leave a blank panel: show the
        // actual error on the page so it can't fail silently.
        const message = (e && e.message) ? e.message : String(e);
        showPageError(contentArea, message);
        notify('Page error: ' + message, 'error');
        document.body.dataset.loaded = 'true';
        return;
    }
    
    try {
        await (loadPromise || Promise.resolve());
    } catch (e) {
        // A broken page should never fail silently - show what went wrong.
        notify('Page error: ' + (e && e.message ? e.message : String(e)), 'error');
    }
    document.body.dataset.loaded = 'true';
}

function showPageError(container, message) {
    if (!container) return;
    container.innerHTML = `
        <div class="card empty-state">
            <div class="icon">⚠️</div>
            <h3>Page failed to load</h3>
            <p>${message} — a script probably failed to load. Try reloading.</p>
            <button class="btn-action" onclick="location.reload()">Reload</button>
        </div>`;
}

function setTheme(theme) {
    document.documentElement.dataset.theme = theme;
    notify(`Theme switched to ${theme}`);
}

window.addEventListener('popstate', handlePageLoad);
window.onload = handlePageLoad;

document.addEventListener('click', e => {
    // Close streamer search results if clicking outside the search area
    const searchInput = document.getElementById('streamer-user');
    const searchResults = document.getElementById('search-results');
    if (searchInput && searchResults && !searchInput.contains(e.target) && !searchResults.contains(e.target)) {
        searchResults.style.display = 'none';
    }
});

// Surface any unexpected JS error so a broken tab never fails silently.
window.addEventListener('unhandledrejection', function (event) {
    const reason = event.reason;
    notify('Unhandled error: ' + (reason && reason.message ? reason.message : String(reason)), 'error');
});
window.addEventListener('error', function (event) {
    if (event.message) notify('Script error: ' + event.message, 'error');
});

