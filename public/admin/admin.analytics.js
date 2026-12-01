// Network Analytics tab — aggregate reach across Twitch, Discord, and YouTube.
async function renderAnalytics(container) {
    container.innerHTML = `
        <div class="card loading-container">
            <div class="loading-spinner"></div>
            <p>Loading network analytics...</p>
        </div>
    `;
    renderAnalyticsView(container);
}

async function renderAnalyticsView(container) {
    try {
        const data = await api('/api/admin/analytics/impact');
        const s = data.summary || {};

        const fmt = (n) => Number(n || 0).toLocaleString();
        const lastUpdated = s.lastUpdated ? new Date(s.lastUpdated).toLocaleString() : (data.refreshedAt ? new Date(data.refreshedAt).toLocaleString() : '—');

        container.innerHTML = `
            <div class="card">
                <div class="analytics-header" style="display: flex; justify-content: space-between; align-items: center; gap: 16px; flex-wrap: wrap;">
                    <div>
                        <h3 style="margin: 0;">Network Impact</h3>
                        <p style="color: #6b7280; margin: 6px 0 0 0; font-size: 0.9em;">Combined reach across the whole Washodo network.</p>
                    </div>
                    <div style="display: flex; align-items: center; gap: 12px;">
                        <span style="color: #6b7280; font-size: 0.8em;">Last refresh: <span id="impact-updated">${lastUpdated}</span></span>
                        <button class="btn-primary" id="impact-refresh" onclick="refreshImpact()">🔄 Refresh Metrics</button>
                    </div>
                </div>
                <div class="analytics-stat-grid" style="display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 16px; margin: 24px 0;">
                    ${statCard('Twitch Followers', fmt(s.twitchFollowers), 'Followers across all tracked streamers.')}
                    ${statCard('Discord Members', fmt(s.discordMembers), s.servers > 0 ? `Across ${s.servers} connected server${s.servers === 1 ? '' : 's'}.` : 'Members across all connected servers.')}
                    ${statCard('YouTube Subscribers', fmt(s.youtubeSubscribers), s.youtubeChannels > 0 ? `Across ${s.youtubeChannels} channel${s.youtubeChannels === 1 ? '' : 's'}.` : 'Subscribers across all tracked channels.')}
                    ${statCard('Streamers Tracked', fmt(s.streamers), 'Active community members & friends.')}
                </div>
                <div class="analytics-info" style="background: rgba(253, 78, 174, 0.06); border: 1px solid rgba(182, 0, 118, 0.2); border-radius: 12px; padding: 16px; margin-bottom: 24px; font-size: 0.9em; line-height: 1.6; color: #444748;">
                    <strong>What this means:</strong> These numbers are collected periodically (default: hourly) from the Twitch API, Discord, and YouTube, and cached in the database so the site stays fast and rate-limit-safe. "Refresh Metrics" runs a collection pass immediately. A number starting at 0 simply means its metric has not been collected yet.
                </div>
            </div>

            <div class="card">
                <h3 style="margin: 0 0 16px;">Twitch Followers</h3>
                <div class="table-responsive">
                    <table class="admin-table">
                        <thead>
                            <tr><th>Streamer</th><th>Category</th><th class="text-center">Followers</th></tr>
                        </thead>
                        <tbody id="impact-followers"></tbody>
                    </table>
                </div>
            </div>

            <div class="card">
                <h3 style="margin: 0 0 16px;">Discord Servers</h3>
                <div class="table-responsive">
                    <table class="admin-table">
                        <thead>
                            <tr><th>Server</th><th class="text-center">Status</th><th class="text-center">Members</th></tr>
                        </thead>
                        <tbody id="impact-discord"></tbody>
                    </table>
                </div>
            </div>

            <div class="card">
                <h3 style="margin: 0 0 16px;">YouTube Channels</h3>
                <div class="table-responsive">
                    <table class="admin-table">
                        <thead>
                            <tr><th>Channel</th><th>Streamer</th><th class="text-center">Subscribers</th></tr>
                        </thead>
                        <tbody id="impact-youtube"></tbody>
                    </table>
                </div>
            </div>

            <div class="card">
                <h3 style="margin: 0 0 16px;">Daily Snapshot History</h3>
                <p style="color: #6b7280; margin: 0 0 16px; font-size: 0.9em;">One row per day, showing how the network's aggregate reach has changed over time.</p>
                <div class="table-responsive">
                    <table class="admin-table">
                        <thead>
                            <tr>
                                <th>Date</th>
                                <th class="text-center">Twitch Followers</th>
                                <th class="text-center">Discord Members</th>
                                <th class="text-center">YouTube Subs</th>
                            </tr>
                        </thead>
                        <tbody id="impact-snapshots"></tbody>
                    </table>
                </div>
            </div>
        `;

        renderFollowers(data.followers || []);
        renderDiscord(data.discord || []);
        renderYoutube(data.youtube || []);
        renderSnapshots(data.snapshots || []);
    } catch (e) {
        container.innerHTML = `
            <div class="card empty-state">
                <div class="icon">📈</div>
                <h3>Could not load analytics</h3>
                <p>${e.message}</p>
            </div>
        `;
    }
}

function statCard(label, value, sub) {
    return `
        <div class="analytics-stat" style="background: var(--surface-subtle, #f5f3ee); padding: 20px; border-radius: 16px; border: 1px solid #e4e2dd; text-align: center;">
            <div style="color: #6b7280; font-size: 0.85em; margin-bottom: 8px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em;">${label}</div>
            <div style="font-size: 2em; font-weight: bold; color: #b60076;">${value}</div>
            <div style="color: #6b7280; font-size: 0.78em; margin-top: 6px;">${sub}</div>
        </div>
    `;
}

function renderFollowers(list) {
    const tbody = document.getElementById('impact-followers');
    if (!tbody) return;
    if (list.length === 0) {
        tbody.innerHTML = '<tr><td colspan="3" style="text-align:center;">No follower data yet. Run a metrics refresh.</td></tr>';
        return;
    }
    tbody.innerHTML = list.map(f => `
        <tr>
            <td><a href="https://twitch.tv/${f.username}" target="_blank" style="color: #1b1c19; text-decoration: none; font-weight: bold;">${f.username} ↗</a></td>
            <td><span class="status-pill pill-category" style="--pill-color: var(--vibe-${f.category === 'streamer' ? 'partner' : f.category})">${f.category}</span></td>
            <td class="text-center">${Number(f.followers || 0).toLocaleString()}</td>
        </tr>
    `).join('');
}

function renderDiscord(list) {
    const tbody = document.getElementById('impact-discord');
    if (!tbody) return;
    if (list.length === 0) {
        tbody.innerHTML = '<tr><td colspan="3" style="text-align:center;">No Discord servers connected yet.</td></tr>';
        return;
    }
    tbody.innerHTML = list.map(d => `
        <tr>
            <td style="font-weight: 600; color: #1b1c19;">${d.serverName}</td>
            <td class="text-center">
                <span class="status-pill" style="--pill-color: ${d.isActive ? '#22c55e' : '#6b7280'}">${d.isActive ? 'Active' : 'Inactive'}</span>
            </td>
            <td class="text-center">${Number(d.members || 0).toLocaleString()}</td>
        </tr>
    `).join('');
}

function renderYoutube(list) {
    const tbody = document.getElementById('impact-youtube');
    if (!tbody) return;
    if (list.length === 0) {
        tbody.innerHTML = '<tr><td colspan="3" style="text-align:center;">No YouTube channels tracked yet.</td></tr>';
        return;
    }
    tbody.innerHTML = list.map(c => `
        <tr>
            <td style="font-weight: 600; color: #1b1c19;">${c.channelName}</td>
            <td>${c.streamerId || '—'}</td>
            <td class="text-center">${Number(c.subscribers || 0).toLocaleString()}</td>
        </tr>
    `).join('');
}

function renderSnapshots(list) {
    const tbody = document.getElementById('impact-snapshots');
    if (!tbody) return;
    if (list.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" style="text-align:center;">No snapshots yet. Snapshots are recorded automatically each time aggregate numbers are collected.</td></tr>';
        return;
    }
    tbody.innerHTML = list.map(sp => `
        <tr>
            <td style="font-weight: 600;">${sp.date}</td>
            <td class="text-center">${Number(sp.twitch_followers || 0).toLocaleString()}</td>
            <td class="text-center">${Number(sp.discord_members || 0).toLocaleString()}</td>
            <td class="text-center">${Number(sp.youtube_subscribers || 0).toLocaleString()}</td>
        </tr>
    `).join('');
}

async function refreshImpact() {
    const btn = document.getElementById('impact-refresh');
    if (btn) {
        btn.disabled = true;
        btn.innerText = 'Refreshing...';
    }
    try {
        const result = await api('/api/admin/analytics/refresh', 'POST', {});
        notify('Metrics refresh complete!');
        const s = result.summary || {};
        const updatedEl = document.getElementById('impact-updated');
        if (updatedEl) updatedEl.innerText = new Date().toLocaleString();
        const container = document.getElementById('content-area');
        if (container) await renderAnalyticsView(container);
    } catch (e) {
        notify('Refresh failed: ' + e.message, 'error');
        if (btn) {
            btn.disabled = false;
            btn.innerText = '🔄 Refresh Metrics';
        }
    }
}
