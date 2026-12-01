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
                <div id="impact-trend-chart" style="margin-bottom: 20px;"></div>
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
        renderTrendChart(document.getElementById('impact-trend-chart'), data.snapshots || []);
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

// Lightweight SVG trend chart for daily snapshots. No chart library: each metric
// is normalized to its own min/max range so the shape of the trend stays readable
// even when follower counts dwarf YouTube subscriber counts.
function renderTrendChart(container, snapshots) {
    if (!container) return;

    const data = (snapshots || []).slice().sort((a, b) => (String(a.date) < String(b.date) ? -1 : 1));
    const metrics = [
        { key: 'twitch_followers', label: 'Twitch Followers', color: '#b60076' },
        { key: 'discord_members', label: 'Discord Members', color: '#3c86d9' },
        { key: 'youtube_subscribers', label: 'YouTube Subs', color: '#a16207' }
    ];
    const series = metrics.filter(m => data.some(d => Number(d[m.key]) > 0));

    if (data.length < 2 || series.length === 0) {
        container.innerHTML = `
            <p style="color: #6b7280; font-size: 0.9em; margin: 8px 0;">
                A trend line needs at least two daily snapshots. Snapshots are recorded automatically once per day as metrics are collected, so this chart will fill in after a couple of days with data.
            </p>
        `;
        return;
    }

    const W = 640, H = 200, padL = 10, padR = 10, padT = 16, padB = 26;
    const iw = W - padL - padR;
    const ih = H - padT - padB;
    const x = i => padL + (data.length === 1 ? iw / 2 : (i / (data.length - 1)) * iw);
    const y = (v, min, max) => padT + ih - (max === min ? 0.5 : ((v - min) / (max - min)) * ih);

    const legend = metrics.map(m => {
        const last = data[data.length - 1];
        const val = last ? Number(last[m.key] || 0).toLocaleString() : '—';
        return `
            <span style="display: inline-flex; align-items: center; gap: 6px; margin-right: 16px; font-size: 0.85em; color: #444748;">
                <span style="width: 10px; height: 10px; border-radius: 3px; background: ${m.color}; display: inline-block;"></span>
                ${m.label}: <strong>${val}</strong>
            </span>`;
    }).join('');

    const paths = [];
    for (const m of series) {
        const vals = data.map(d => Number(d[m.key]) || 0);
        const min = Math.min.apply(null, vals);
        const max = Math.max.apply(null, vals);
        const pts = vals.map((v, i) => `${x(i).toFixed(1)},${y(v, min, max).toFixed(1)}`);
        const line = `M${pts.join(' L')}`;
        const area = `${line} L${x(data.length - 1).toFixed(1)},${(padT + ih)} L${x(0).toFixed(1)},${(padT + ih)} Z`;
        paths.push(`
            <path d="${area}" fill="${m.color}" opacity="0.08"></path>
            <path d="${line}" fill="none" stroke="${m.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"></path>
            <circle cx="${x(data.length - 1).toFixed(1)}" cy="${y(vals[vals.length - 1], min, max).toFixed(1)}" r="3.5" fill="${m.color}"></circle>
        `);
    }

    const lastIdx = data.length - 1;
    const midIdx = Math.floor(lastIdx / 2);
    const labelIndexes = [0, midIdx, lastIdx].filter((v, i, a) => a.indexOf(v) === i);
    const labels = labelIndexes.map(i => `
        <text x="${x(i).toFixed(1)}" y="${H - 7}" text-anchor="${i === 0 ? 'start' : i === lastIdx ? 'end' : 'middle'}" font-size="10" fill="#6b7280">${String(data[i].date).slice(5)}</text>
    `).join('');

    container.innerHTML = `
        <h4 style="margin: 0 0 8px; color: #1b1c19;">Reach over time</h4>
        <p style="color: #6b7280; font-size: 0.85em; margin: 0 0 12px;">Daily aggregate reach. Each line is normalized to its own range so the shape of the trend is visible regardless of magnitude; end values are shown in the legend.</p>
        <div style="margin-bottom: 10px;">${legend}</div>
        <div style="overflow-x: auto;">
            <svg viewBox="0 0 ${W} ${H}" style="width: 100%; min-width: 460px; display: block;" role="img" aria-label="Reach trend chart for Twitch followers, Discord members and YouTube subscribers">
                ${paths.join('')}
                ${labels}
            </svg>
        </div>
    `;
}

async function refreshImpact() {    const btn = document.getElementById('impact-refresh');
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
