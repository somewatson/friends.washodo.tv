// Shared data preparation for the server-rendered Warden admin and the
// admin JSON APIs. Both the pages and /api/admin/* endpoints call these so
// the rendered lists and the API responses can never drift apart.

export interface WardenDataDeps {
    stateRepo: any;
    twitch: any;
    mainApp: any;
    ytRepo: any;
}

/**
 * Data for the /warden/youtube page and GET /api/admin/youtube — hydrated
 * channels (owner name/category + cached subscriber counts), owner options for
 * the add form, the daily-digest settings, and the digest delivery targets
 * (which Discord/Mattermost servers will actually receive it), so the page and
 * the JSON API can never drift apart.
 */
export async function prepYoutube(deps: { stateRepo: any, ytRepo: any, mainApp?: any }): Promise<any> {
    const [allChannels, tracked, metrics, settings] = await Promise.all([
        (deps.ytRepo?.getAllChannels?.() || Promise.resolve([])),
        deps.stateRepo.getStreamers(),
        deps.stateRepo.getReachMetrics(),
        (deps.ytRepo?.getDigestSettings?.() || Promise.resolve(null)),
    ]);

    const ownerMap = new Map<string, { username: string, category: string }>();
    for (const t of tracked || []) {
        const u = String(t.username || '').toLowerCase();
        ownerMap.set(u, { username: t.username, category: t.category || 'streamer' });
    }

    const metricBySource: Record<string, any> = {};
    for (const m of metrics || []) metricBySource[String(m.source)] = m;

    const channels = (allChannels || []).map((c: any) => {
        const owner = ownerMap.get(String(c.streamer_id || '').toLowerCase()) || null;
        const id = String(c.channel_id || '');
        const subMetric = metricBySource[`youtube:${id}`];
        const viewsMetric = metricBySource[`youtube:${id}:views`];
        const videosMetric = metricBySource[`youtube:${id}:videos`];
        const subscriberCount = subMetric ? Number(subMetric.value) || 0 : 0;
        const viewCount = viewsMetric ? Number(viewsMetric.value) || 0 : 0;
        const videoCount = videosMetric ? Number(videosMetric.value) || 0 : 0;
        return {
            ...c,
            owner_name: owner?.username || c.streamer_id,
            owner_category: owner?.category || null,
            has_metric: Boolean(subMetric) || Boolean(viewsMetric) || Boolean(videosMetric),
            subscriberCount,
            viewCount,
            videoCount,
            viewsPerSubscriber: subscriberCount > 0 ? viewCount / subscriberCount : 0,
        };
    });

    const pendingCounts: Record<string, number> = (await deps.ytRepo?.getPendingCountsByStreamer?.()) || {};
    const pendingTotal = Object.values(pendingCounts).reduce((s: number, n: any) => s + Number(n), 0);

    const settingsRow = (settings as any) || null;
    const digestSettings = settingsRow
        ? {
            cron_schedule: settingsRow.cron_schedule || '0 21 * * *',
            is_enabled: Boolean(settingsRow.is_enabled),
            last_run_at: settingsRow.last_run_at || null,
        }
        : { cron_schedule: '0 21 * * *', is_enabled: false, last_run_at: null };

    const owners = [...ownerMap.values()].sort((a, b) => String(a.username).localeCompare(String(b.username)));

    // Which Discord/Mattermost servers will actually receive the digest.
    const digestTargets = await prepTargets(deps, 'youtube');

    return { channels, owners, digestSettings, pendingCounts, pendingTotal, digestTargets };
}

/**
 * Hydrated delivery targets (Discord + Mattermost) for one notification kind,
 * each marked with whether it will receive that kind. Used by the digest card
 * and by the broadcast / go-live / YouTube-live previews.
 */
export async function prepTargets(deps: { stateRepo: any, mainApp?: any }, flag: 'twitch' | 'youtube' | 'broadcasts'): Promise<any> {
    const [discordRows, mattermostRows] = await Promise.all([
        deps.stateRepo.getDiscordIntegrations(),
        deps.stateRepo.getMattermostConfigs(),
    ]);
    const flagKey = flag === 'twitch' ? 'notify_twitch' : flag === 'youtube' ? 'notify_youtube' : 'notify_broadcasts';

    const discordNotifier = deps.mainApp?.discordNotifier;
    const rateLimited = (discordNotifier?.isRateLimited)
        ? await discordNotifier.isRateLimited().catch(() => false)
        : false;
    const discord = await Promise.all((discordRows || []).map(async (i: any) => {
        let name: string | null = null;
        if (!rateLimited && discordNotifier?.getGuildDetails) {
            try {
                const details = await discordNotifier.getGuildDetails(i.guild_id, i.bot_token || process.env.DISCORD_BOT_TOKEN);
                name = details?.name || null;
            } catch { name = null; }
        }
        return { id: i.guild_id, name: name || i.guild_id, is_active: Boolean(i.is_active), enabled: Boolean(i[flagKey]) };
    }));
    // Mattermost: action-centric — the channels assigned to the matching
    // action ('live' for go-live, 'youtube' for the digest), resolved against
    // the server-identity configs for names / active state. Nothing fans out
    // to every config.
    const mmAction = flag === 'twitch' ? 'live' : flag === 'youtube' ? 'youtube' : '';
    let mattermost: any[] = [];
    if (mmAction) {
        const actionRows = (await deps.stateRepo.getActionChannels?.(mmAction).catch(() => [])) || [];
        mattermost = (actionRows || []).map((r: any) => {
            const cfg = (mattermostRows || []).find((m: any) => String(m.server_url || '').trim() === String(r?.server_url || '').trim());
            const name = cfg?.label || cfg?.server_url || r?.server_url || `channel-${r?.id}`;
            return {
                id: r?.channel_id,
                name: `${name} (…${String(r?.channel_id || '').slice(-6)})`,
                is_active: cfg ? Boolean(cfg.is_active) : false,
                enabled: true,
            };
        });
    }

    const receiving = (list: any[]) => list.filter((t: any) => t.is_active && t.enabled);
    const dr = receiving(discord).length;
    const mr = receiving(mattermost).length;
    return {
        discord,
        mattermost,
        receiving: { discord: dr, mattermost: mr, total: dr + mr },
    };
}

/**
 * Real-time live logins for all tracked streamers (lowercased, deduped),
 * queried from Twitch exactly like the public homepage (`getLiveStreamers`),
 * so the admin list and the stat card can never drift from what visitors see.
 * A precomputed set is passed in from the route when the caller already has
 * it, avoiding a duplicate API call per page view.
 */
async function liveSetFor(deps: WardenDataDeps, provided?: Set<string>): Promise<Set<string>> {
    if (provided) return provided;
    const streamers = await deps.stateRepo.getStreamers().catch(() => []);
    const usernames = (streamers || []).map((s: any) => String(s.username || '')).filter(Boolean);
    const liveList = await deps.twitch.getLiveStreamers(usernames).catch(() => []);
    return new Set((liveList || []).map((s: any) => String(s.user_login || s.user_name || '').toLowerCase()).filter(Boolean));
}

export async function prepStreamers(deps: WardenDataDeps, liveSetOverride?: Set<string>): Promise<any[]> {
    const streamers = await deps.stateRepo.getStreamers();
    const usernames = (streamers || []).map((s: any) => String(s.username || '')).filter(Boolean);
    const userMap = new Map<string, any>();
    if (usernames.length) {
        const users = await deps.twitch.getUsers(usernames);
        for (const u of users) userMap.set(String(u.login || '').toLowerCase(), u);
    }
    const metrics = await deps.stateRepo.getReachMetrics();
    const metricBySource: Record<string, any> = {};
    for (const m of metrics || []) metricBySource[String(m.source)] = m;

    const liveSet = await liveSetFor(deps, liveSetOverride);

    return (streamers || []).map((s: any) => {
        const lowerUser = String(s.username || '').toLowerCase();
        const user = userMap.get(lowerUser);
        const cached = metricBySource[`twitch:${lowerUser}`];
        return {
            username: s.username,
            category: s.category || 'streamer',
            platform: s.platform || 'twitch',
            notify_enabled: Boolean(s.notify_enabled),
            show_on_page: Boolean(s.show_on_page),
            chat_bot: Number(s.chat_bot) !== 0,
            mod_status: Number(s.mod_status) === 1,
            mod_checked_at: s.mod_checked_at || null,
            followerCount: cached ? Number(cached.value) || 0 : 0,
            profileImage: user?.profile_image_url || null,
            profileUrl: `https://twitch.tv/${lowerUser}`,
            isLive: liveSet.has(lowerUser),
        };
    });
}

/** At-a-glance numbers for the top of the streamers page (all local DB reads except the real-time live count). */
export async function prepDashboardStats(deps: WardenDataDeps, liveSetOverride?: Set<string>): Promise<any> {
    const [streamers, channels, pending, integrations] = await Promise.all([
        deps.stateRepo.getStreamers(),
        (deps.ytRepo?.getAllChannels?.() || Promise.resolve([])),
        (deps.ytRepo?.getPendingCountsByStreamer?.() || Promise.resolve({})),
        deps.stateRepo.getDiscordIntegrations(),
    ]);
    const pendingUploads = Object.values(pending).reduce((s: number, n: any) => s + Number(n), 0);
    return {
        tracked: (streamers || []).length,
        live: (await liveSetFor(deps, liveSetOverride)).size,
        youtubeChannels: (channels || []).length,
        pendingUploads,
        discordServers: (integrations || []).filter((i: any) => i.is_active).length,
    };
}

export async function prepStreamer(deps: WardenDataDeps, username: string): Promise<any> {
    const lowerUser = username.toLowerCase();
    const metrics = await deps.stateRepo.getReachMetrics();
    const cached = (metrics || []).find((m: any) => m.source === `twitch:${lowerUser}`);
    const users = await deps.twitch.getUsers([username]);
    const user = users[0];
    const youtube = await (deps.ytRepo?.getChannelsByStreamer?.(lowerUser) || Promise.resolve([]));
    const links = await (deps.ytRepo?.getLinksByStreamer?.(lowerUser) || Promise.resolve([]));
    return {
        username,
        profile: {
            displayName: user?.display_name || username,
            profileImage: user?.profile_image_url || null,
            followerCount: cached ? Number(cached.value) || 0 : 0,
            profileUrl: `https://twitch.tv/${lowerUser}`,
        },
        youtube,
        links,
    };
}

export async function prepDiscord(deps: WardenDataDeps): Promise<{ status: any, integrations: any[] }> {
    const status = await deps.mainApp.discordNotifier.getStatus();
    const integrations = await deps.stateRepo.getDiscordIntegrations();
    const rateLimited = await deps.mainApp.discordNotifier.isRateLimited().catch(() => false);
    const hydrated = await Promise.all((integrations || []).map(async (integration: any) => {
        try {
            if (rateLimited) throw new Error('Rate limited');
            const details = await deps.mainApp.discordNotifier.getGuildDetails(
                integration.guild_id, integration.bot_token || process.env.DISCORD_BOT_TOKEN
            );
            return { ...integration, serverName: details.name, memberCount: details.memberCount, serverIcon: details.icon };
        } catch {
            return { ...integration, serverName: 'Unknown Server', memberCount: 0, serverIcon: null };
        }
    }));
    return { status, integrations: hydrated };
}

export async function analyticsReport(deps: WardenDataDeps): Promise<any> {
    const summary = await deps.stateRepo.getReachSummary();
    const metrics = await deps.stateRepo.getReachMetrics();
    const streamers = await deps.stateRepo.getStreamers();
    const integrations = await deps.stateRepo.getDiscordIntegrations();
    const snapshots = await deps.stateRepo.getReachSnapshots(30);
    const youtubeChannels = await (deps.ytRepo?.getEnabledChannels?.() || Promise.resolve([]));

    const metricBySource: Record<string, any> = {};
    for (const m of metrics || []) metricBySource[String(m.source)] = m;

    const followers = (streamers || []).filter((s: any) => s.show_on_page).map((s: any) => {
        const username = String(s.username || '');
        const metric = metricBySource[`twitch:${username.toLowerCase()}`];
        return { username, followers: metric ? Number(metric.value) || 0 : 0 };
    }).sort((a: any, b: any) => b.followers - a.followers);

    const discord = (integrations || []).map((integration: any) => {
        const metric = metricBySource[`discord:${integration.guild_id}`];
        return {
            guildId: integration.guild_id,
            serverName: 'Server ' + integration.guild_id,
            isActive: Boolean(integration.is_active),
            members: metric ? Number(metric.value) || 0 : 0,
        };
    }).sort((a: any, b: any) => b.members - a.members);

    const youtube = (youtubeChannels || []).map((c: any) => {
        const id = String(c.channel_id || '');
        const subMetric = metricBySource[`youtube:${id}`];
        const viewsMetric = metricBySource[`youtube:${id}:views`];
        const videosMetric = metricBySource[`youtube:${id}:videos`];
        const subscribers = subMetric ? Number(subMetric.value) || 0 : 0;
        const views = viewsMetric ? Number(viewsMetric.value) || 0 : 0;
        const videos = videosMetric ? Number(videosMetric.value) || 0 : 0;
        return { channelId: id, channelName: c.channel_name || id, subscribers, views, videos, ratio: subscribers > 0 ? views / subscribers : 0 };
    }).sort((a: any, b: any) => b.subscribers - a.subscribers);

    // Self-tracked Twitch streaming analytics (hours streamed, viewer stats).
    // Best-effort: the repo is optional and failures never break the report.
    let twitchStreams: any[] = [];
    let liveSessions: any[] = [];
    try {
        const streamStatsRepo = deps.mainApp?.streamStatsRepo;
        if (streamStatsRepo) {
            twitchStreams = (await streamStatsRepo.getStats().catch(() => [])) || [];
            liveSessions = (await streamStatsRepo.getLiveSessions().catch(() => [])) || [];
        }
    } catch { /* keep empty */ }

    return { summary, followers, discord, youtube, snapshots: (snapshots || []).slice(0, 30), twitchStreams, liveSessions };
}

export function buildTrendSvg(snapshots: any[]): string {
    const data = (snapshots || []).slice().sort((a: any, b: any) => (String(a.date) < String(b.date) ? -1 : 1));
    const series = [
        { key: 'twitch_followers', color: '#b60076' },
        { key: 'discord_members', color: '#3c86d9' },
        { key: 'youtube_subscribers', color: '#a16207' },
        { key: 'youtube_views', color: '#dc2626' },
    ].filter(m => data.some(d => Number(d[m.key]) > 0));
    if (data.length < 2 || series.length === 0) return '';

    const W = 640, H = 200, padL = 34, padR = 12, padT = 34, padB = 26;
    const iw = W - padL - padR, ih = H - padT - padB;
    const x = (i: number) => padL + (i / (data.length - 1)) * iw;
    const y = (v: number, min: number, max: number) => padT + ih - (max === min ? 0.5 : ((v - min) / (max - min)) * ih);

    const parts: string[] = [];
    // Normalized % gridlines (each series is mapped onto its own min->max
    // range, so the axis is 0-100% of range - label it as such).
    [0, 0.5, 1].forEach((p) => {
        const yy = padT + ih * (1 - p);
        parts.push(`<line x1="${padL}" y1="${yy.toFixed(1)}" x2="${W - padR}" y2="${yy.toFixed(1)}" stroke="#e4e2dd" stroke-width="1"></line>`);
        parts.push(`<text x="${padL - 4}" y="${(yy + 3).toFixed(1)}" text-anchor="end" font-size="9" fill="#9aa0a6">${Math.round(p * 100)}</text>`);
    });
    // Legend.
    const LEGEND: Record<string, string> = { twitch_followers: 'Twitch', discord_members: 'Discord', youtube_subscribers: 'YouTube', youtube_views: 'YouTube views' };
    let lx = padL;
    for (const m of series) {
        const label = LEGEND[m.key] || m.key;
        parts.push(`<circle cx="${lx + 4}" cy="13" r="3.5" fill="${m.color}"></circle>`);
        parts.push(`<text x="${lx + 12}" y="${16}" font-size="10" fill="#374151">${label}</text>`);
        lx += 12 + label.length * 6.5;
    }
    for (const m of series) {
        const vals = data.map(d => Number(d[m.key]) || 0);
        const min = Math.min(...vals), max = Math.max(...vals);
        const pts = vals.map((v, i) => `${x(i).toFixed(1)},${y(v, min, max).toFixed(1)}`);
        const line = `M${pts.join(' L')}`;
        parts.push(`<path d="${line} L${x(data.length - 1).toFixed(1)},${padT + ih} L${x(0).toFixed(1)},${padT + ih} Z" fill="${m.color}" opacity="0.08"></path>`);
        parts.push(`<path d="${line}" fill="none" stroke="${m.color}" stroke-width="2"></path>`);
    }
    const mid = Math.floor((data.length - 1) / 2);
    [0, mid, data.length - 1].forEach((i, idx) => {
        parts.push(`<text x="${x(i).toFixed(1)}" y="${H - 7}" text-anchor="${idx === 0 ? 'start' : idx === 2 ? 'end' : 'middle'}" font-size="10" fill="#6b7280">${String(data[i].date).slice(5)}</text>`);
    });
    return `<svg viewBox="0 0 ${W} ${H}" style="width:100%; min-width:460px; display:block;" role="img" aria-label="Reach trend chart">${parts.join('')}</svg>`;
}
