import * as ejs from 'ejs';
import * as path from 'path';

const viewsDir = path.join(__dirname, '../views');

function render(view: string, locals: any): Promise<string> {
    return ejs.renderFile(path.join(viewsDir, view), locals);
}

describe('EJS views render without error', () => {
    const base = {
        env: 'development',
        umamiWebsiteId: 'test-id',
        umamiScriptUrl: 'https://test.local/script.js',
        bodyAttrs: ' data-loaded="true" data-route="status"',
        title: 'Test Title',
        description: 'Test description',
    };

    it('status.ejs', async () => {
        const html = await render('status.ejs', {
            ...base,
            stats: [{ label: 'Streamers', metric: 'streamers', value: '5' }],
            updatedNote: 'updated today',
            members: [{ username: 'a', isLive: false, uptimeText: '', profilePic: '', thumbnail: '', title: '', tagline: '' }],
            friends: [],
            alwaysOn: [],
        });
        expect(html).toContain('Washodo Friends');
        expect(html).toContain('24/7 Streamers');
        expect(html).toContain('data-route="status"');
        // Umami tracker wired through the shared head partial
        expect(html).toContain('src="https://test.local/script.js"');
        expect(html).toContain('data-website-id="test-id"');
    });

    it('status.ejs — homepage digest strip (queued fallback)', async () => {
        const html = await render('status.ejs', {
            ...base,
            stats: [],
            updatedNote: 'updated today',
            members: [],
            friends: [],
            alwaysOn: [],
            latestDigest: [{ url: '#', thumbnail: '', channel_name: 'puddoTV', title: 'Vid' }],
            latestDigestQueued: true,
        });
        expect(html).toContain('digest-strip');
        expect(html).toContain('(queued)');
        expect(html).toContain('/digest');
    });

    it('streamer-detail.ejs', async () => {
        const html = await render('streamer-detail.ejs', {
            ...base,
            pageTitle: 'a | Washodo Stream Status',
            stats: [],
            updatedNote: 'updated today',
            username: 'a',
            profilePic: '',
            isLive: false,
            uptimeText: '',
            thumbnail: '',
            streamTitle: 'Offline',
            tagline: '',
            twitchUrl: 'https://twitch.tv/a',
            youtubeChannels: [],
            links: [],
            jsonLdPerson: JSON.stringify({ '@context': 'https://schema.org', '@type': 'Person', name: 'a', sameAs: ['https://twitch.tv/a'] }),
        });
        expect(html).toContain('detail-username');
        expect(html).toContain('application/ld+json');
        expect(html).toContain('"@type":"Person"');
        expect(html).toContain('https://twitch.tv/a');
    });

    it('feed.ejs', async () => {
        const html = await render('feed.ejs', {
            ...base,
            bodyAttrs: ' data-loaded="true" data-route="feed"',
            activeNav: 'feed',
            activeFilter: '',
            activeActor: '',
            feedAvatars: { a: 'https://example.com/a.png' },
            pinnedItems: [],
            community: [{ text: 'Community night this Friday!' }],
            liveNow: [{ user_login: 'a', displayName: 'A', title: 'Live stream', profile_image_url: '', thumb: '' }],
            groups: [
                {
                    label: 'Today',
                    items: [
                        {
                            id: 1, type: 'twitch_live', actor: 'a', occurredAt: new Date().toISOString(), relative: '2h ago',
                            displayName: 'A', profilePic: '', thumb: '',
                            payload: { title: 'Evening stream', game: 'RPG', viewer_count: 12, thumbnail: null },
                        },
                        {
                            id: 2, type: 'milestone', actor: 'b', occurredAt: new Date().toISOString(), relative: '3h ago',
                            displayName: 'B', profilePic: '', thumb: '',
                            payload: { source: 'twitch', value: 1000 },
                        },
                        {
                            id: 3, type: 'admin_post', actor: 'warden', occurredAt: new Date().toISOString(), relative: '1h ago',
                            displayName: 'Washodo Ward', profilePic: '', thumb: '',
                            textHtml: 'Come watch <a class="feed-mention" href="/streamer/shodesu">@shodesu</a> Friday!',
                            payload: {
                                text: 'Come watch @shodesu Friday!',
                                url: 'https://www.youtube.com/watch?v=abcdefghijk',
                                author: 'Washodo Ward',
                                mentions: ['shodesu'],
                                meta: { title: 'A Great Video', description: 'Watch this thing', iconUrl: 'https://example.com/icon.png', imageUrl: null },
                            },
                        },
                    ],
                },
            ],
            nextBefore: 1,
        });
        expect(html).toContain('For You');
        expect(html).toContain('data-route="feed"');
        expect(html).toContain('Live now');
        expect(html).toContain('feed-card');
        expect(html).toContain('MILESTONE');
        expect(html).toContain('Evening stream');
        expect(html).toContain('Washodo Ward');
        // Community broadcasts strip + new-items pill + RSS link.
        expect(html).toContain('Community night this Friday!');
        expect(html).toContain('feed-community-card');
        expect(html).toContain('id="feed-new-pill"');
        expect(html).toContain('href="/feed.xml"');
        // Admin post: @mention link + link preview card (metadata-driven).
        expect(html).toContain('href="/streamer/shodesu"');
        expect(html).toContain('feed-post-preview');
        expect(html).toContain('A Great Video');
        expect(html).toContain('window.FEED_AVATARS');
        expect(html).toContain('/js/feed.js');
    });

    it('admin/feed.ejs', async () => {
        const html = await render('admin/feed.ejs', {
            env: 'development',
            active: 'feed',
            pageTitle: 'Feed Moderation | Washodo Ward',
            stats: { total: 2, hidden: 1, byType: { milestone: 1, twitch_live: 1 } },
            events: [
                {
                    id: 1, type: 'twitch_live', actor: 'shodesu',
                    occurredAt: '2026-12-04T10:00:00.000Z', hidden: 0,
                    payload: { title: 'Evening stream' }, summary: 'Evening stream',
                },
                {
                    id: 2, type: 'milestone', actor: 'puddotv',
                    occurredAt: '2026-12-04T09:00:00.000Z', hidden: 1,
                    payload: { source: 'twitch', value: 1000 }, summary: 'Reached 1,000 Twitch followers',
                },
                {
                    id: 3, type: 'admin_post', actor: 'warden',
                    occurredAt: '2026-12-04T08:00:00.000Z', hidden: 0, pinned: 1,
                    payload: { text: 'Old note', url: 'https://example.com/x' },
                    summary: 'Old note',
                },
            ],
            nextBefore: null,
            hasBefore: false,
            currentUrl: '/warden/feed',
            feedStreamers: ['shodesu', 'puddotv'],
        });
        expect(html).toContain('Feed Moderation');
        expect(html).toContain('data-route="warden-feed"');
        expect(html).toContain("What's tracked");
        expect(html).toContain('Post to the feed');
        expect(html).toContain('name="text"');
        expect(html).toContain('name="url"');
        expect(html).toContain('id="feed-post-text"');
        expect(html).toContain('mention a streamer');
        expect(html).toContain('window.FEED_STREAMERS');
        expect(html).toContain('"shodesu"');
        expect(html).toContain('⟳ Refresh');
        expect(html).toContain('data-url="/api/admin/feed/1/hide"');
        expect(html).toContain('data-url="/api/admin/feed/2"');
        expect(html).toContain('/api/admin/feed/3/refresh');
        expect(html).toContain('Fetch preview');
        expect(html).toContain('data-url="/api/admin/feed/3/pin"');
        expect(html).toContain('data-feed-edit="3"');
        expect(html).toContain('feed-edit-3');
        expect(html).toContain('📌 Pinned');
        expect(html).toContain('Clear all events');
        expect(html).toContain('Milestone');
    });

    it('discord-setup.ejs', async () => {
        const html = await render('discord-setup.ejs', { ...base, bodyAttrs: '' });
        expect(html).toContain('Authorize Washodo Ward');
    });

    it('admin/streamers.ejs', async () => {
        const html = await render('admin/streamers.ejs', {
            env: 'development',
            active: 'streamers',
            pageTitle: 'Manage Streamers | Washodo Ward',
            streamers: [{ username: 'a', category: 'member', notify_enabled: true, show_on_page: true, followerCount: 10, profileImage: null, profileUrl: 'https://twitch.tv/a', isLive: true }],
            stats: { tracked: 1, live: 1, youtubeChannels: 3, pendingUploads: 2, discordServers: 1 },
        });
        expect(html).toContain('Washodo Ward');
        expect(html).toContain('data-route="warden-streamers"');
        // At-a-glance status strip + live badge + the client-side filter box.
        expect(html).toContain('Live now');
        expect(html).toContain('LIVE');
        expect(html).toContain('data-list-filter="#streamers-table"');
        expect(html).toContain('Digest queue');
    });

    it('admin/discord.ejs', async () => {
        const html = await render('admin/discord.ejs', {
            env: 'development',
            active: 'discord',
            pageTitle: 'Discord Integrations | Washodo Ward',
            status: { connected: true, rateLimited: false, botCount: 1, bots: [{ tag: 'Bot#1', status: 'online' }] },
            integrations: [{
                guild_id: 'g1', channel_id: 'c1', owner_id: 'me',
                is_active: true, notify_twitch: true, notify_youtube: false, notify_broadcasts: true,
                serverName: 'Washodo HQ', memberCount: 5, serverIcon: null,
            }],
        });
        expect(html).toContain('Discord Integrations');
        expect(html).toContain('Washodo HQ');
        expect(html).toContain('Go Live');
        expect(html).toContain('Broadcasts');
        expect(html).toContain('/api/admin/discord/toggle-twitch');
        expect(html).toContain('/api/admin/discord/toggle-broadcasts');
    });

    it('admin/mattermost.ejs', async () => {
        const html = await render('admin/mattermost.ejs', {
            env: 'development',
            active: 'mattermost',
            pageTitle: 'Mattermost Configs | Washodo Ward',
            configs: [{
                id: 1, label: 'Ops', server_url: 'https://mm.example', channel_id: 'c1',
                is_active: true, bot_token: 'bot', notify_twitch: true, notify_youtube: false, notify_broadcasts: true,
            }],
        });
        expect(html).toContain('Where messages go');
        expect(html).toContain('Batch collab check');
        expect(html).toContain('YouTube digest');
        expect(html).toContain('/api/admin/mattermost/toggle');
        expect(html).toContain('/api/admin/action-channels');
    });

    it('admin/chat-history.ejs', async () => {
        const html = await render('admin/chat-history.ejs', {
            env: 'development',
            active: 'chat-history',
            pageTitle: 'Twitch Chat History | Washodo Ward',
            chatChannels: ['alice', 'bob'],
            channel: 'alice',
        });
        expect(html).toContain('data-route="warden-chat-history"');
        expect(html).toContain('Twitch Chat History');
        expect(html).toContain('adm-chat-feed');
        expect(html).toContain('adm-chips');
        expect(html).toContain('/js/admin-chat.js');
    });

    it('admin/twitch-logs.ejs', async () => {
        const html = await render('admin/twitch-logs.ejs', {
            env: 'development',
            active: 'twitch-logs',
            pageTitle: 'Twitch Bot Interactions | Washodo Ward',
            logs: [
                { channel: 'alice', username: 'bob', display_name: 'Bob', kind: 'chatback', message: '@washodobot hey', bot_reply: 'Heyy hey! 👋', command: null, created_at: new Date().toISOString() },
            ],
            channel: null,
            kind: null,
        });
        expect(html).toContain('data-route="warden-twitch-logs"');
        expect(html).toContain('Twitch Bot Interactions');
        expect(html).toContain('Heyy hey');
        expect(html).toContain('chatback');
    });

    it('admin/bot.ejs', async () => {
        const html = await render('admin/bot.ejs', {
            env: 'development',
            active: 'bot',
            pageTitle: 'Chat Rules | Washodo Ward',
            settings: {
                enabled: true, channels: true, mentioned: true, pleasantries: true, cooldownSeconds: 60,
                gifOn: false,
                gifs: { greeting: ['/images/hey-hey-heyyy.gif'], thanks: [], bye: [], wellbeing: [] },
            },
            recapStatus: [
                { platform: 'Discord', kind: 'friends', target: 'Server …123456', targetId: 'chan-1', lastSent: '2h ago', listing: '3 live', next: '≤ 60m (sooner with news)' },
            ],
        });
        expect(html).toContain('data-route="warden-bot"');
        expect(html).toContain('Chat Rules');
        expect(html).toContain('name="channels"');
        expect(html).toContain('name="mentioned"');
        expect(html).toContain('name="cooldown"');
        expect(html).toContain('name="pleasantries"');
        expect(html).toContain('📡 Recap status');
        expect(html).toContain('Server …123456');
        expect(html).toContain('≤ 60m (sooner with news)');
    });

    it('chat.ejs', async () => {
        const html = await render('chat.ejs', {
            ...base,
            bodyAttrs: ' data-loaded="true" data-route="chat"',
            activeNav: 'chat',
            streamers: [
                { username: 'alice', displayName: 'Alice', profilePic: '', isLive: true },
                { username: 'bob', displayName: 'Bob', profilePic: '', isLive: true },
            ],
            sharedChats: [{ session_id: 's1', host: 'alice', participants: ['alice', 'bob'] }],
            initialChannels: ['alice', 'bob'],
            initialPanels: [{ type: 'shared', sessionId: 's1', host: 'alice', participants: ['alice', 'bob'], label: 'Shared Chat: alice × bob' }],
            maxChats: 12,
            parentHost: 'localhost:3000',
        });
        expect(html).toContain('data-route="chat"');
        expect(html).toContain('data-chat-feed');
        expect(html).toContain('Combined Chat');
        expect(html).toContain('/js/chat.js');
        expect(html).toContain('data-embeds-list');
    });

    it('digest.ejs', async () => {
        const html = await render('digest.ejs', {
            ...base,
            bodyAttrs: ' data-loaded="true" data-route="digest"',
            activeNav: '',
            digests: [{
                id: 2,
                sent_at: '2026-12-07T00:00:00.000Z',
                total_items: 1,
                items: [{
                    channel_name: 'Alpha',
                    title: 'Vid One',
                    url: 'https://youtu.be/v1',
                    thumbnail: 'https://img.example/th.jpg',
                    is_short: false,
                    viewsLabel: '1.2K',
                    likesLabel: '34',
                    commentsLabel: '5',
                    durationText: '4:05',
                    publishedLabel: '7 Dec',
                }],
            }],
            nextBefore: null,
            upcoming: [],
            showQueued: true,
        });
        expect(html).toContain('data-route="digest"');
        expect(html).toContain('Vid One');
        expect(html).toContain('👁');
        expect(html).toContain('Alpha');
        expect(html).toContain('Nothing queued right now');
    });

    it('admin/logs.ejs', async () => {
        const html = await render('admin/logs.ejs', {
            env: 'development',
            active: 'logs',
            pageTitle: 'Application Logs | Washodo Ward',
            logs: [{ timestamp: new Date().toISOString(), type: 'SYSTEM', level: 'INFO', message: 'hello' }],
            type: '',
        });
        expect(html).toContain('hello');
    });

    it('admin/analytics.ejs', async () => {
        const html = await render('admin/analytics.ejs', {
            env: 'development',
            active: 'analytics',
            pageTitle: 'Network Analytics | Washodo Ward',
            summary: { twitchFollowers: 0, discordMembers: 0, youtubeSubscribers: 0, streamers: 0, lastUpdated: null },
            followers: [],
            discord: [],
            youtube: [],
            snapshots: [],
            trendSvg: '',
            twitchStreams: [],
            liveSessions: [],
        });
        expect(html).toContain('Network Impact');
        // Async refresh: button is hand-rolled (spinner + poll) not a flash-redirect action.
        expect(html).toContain('data-refresh-metrics');
        expect(html).toContain('id="analytics-refresh-status"');
    });

    it('admin/youtube.ejs', async () => {
        const html = await render('admin/youtube.ejs', {
            env: 'development',
            active: 'youtube',
            pageTitle: 'YouTube Channels | Washodo Ward',
            owners: [{ username: 'shodesu', category: 'member' }],
            channels: [{
                id: 1,
                streamer_id: 'shodesu',
                channel_id: 'UC123abc',
                channel_name: 'Shodesu Channel',
                url: 'https://www.youtube.com/channel/UC123abc',
                notification_type: 'live',
                is_visible: 1,
                notifications_enabled: 1,
                owner_name: 'shodesu',
                owner_category: 'member',
                has_metric: true,
                subscriberCount: 1234,
                viewCount: 250000,
                videoCount: 40,
                viewsPerSubscriber: 202.6,
            }],
            digestSettings: { cron_schedule: '0 21 * * *', is_enabled: true, last_run_at: null },
            pendingCounts: { shodesu: 2 },
            pendingTotal: 2,
            digestTargets: {
                discord: [{ id: 'g1', name: 'Washodo HQ', is_active: true, notify_youtube: true }],
                mattermost: [{ id: 1, name: 'Ops', is_active: true, notify_youtube: false }],
                receiving: { discord: 1, mattermost: 0, total: 1 },
            },
            ytApiStatus: { configured: true, active: true, message: 'YouTube API key is active.' },
        });
        // Correct route handshake so the visual loop can verify it.
        expect(html).toContain('data-route="warden-youtube"');
        expect(html).toContain('data-loaded="true"');
        // Page chrome + the hydrated channel table row.
        expect(html).toContain('YouTube Channels');
        expect(html).toContain('Shodesu Channel');
        expect(html).toContain('1,234');
        // The digest card with the dual-zone time UX.
        expect(html).toContain('Daily YouTube Digest');
        expect(html).toContain('tz-clock-utc');
        expect(html).toContain('tz-clock-local');
        expect(html).toContain('digest-local-time');
        expect(html).toContain('Stored as UTC:');
        // Delivery-target transparency: shows who actually receives the digest.
        expect(html).toContain('Who receives the digest');
        expect(html).toContain('Washodo HQ');
        expect(html).toContain('1 server(s) will get the digest');
        // The next-digest preview panel + its refresh trigger.
        expect(html).toContain('Preview next digest');
        expect(html).toContain('data-digest-preview');
        // Per-channel immediate-live-alert preview.
        expect(html).toContain('data-yt-live-preview');
        expect(html).toContain('yt-live-preview-panel');
        // On-demand subscriber refresh.
        expect(html).toContain('/api/admin/youtube/refresh-metrics');
        // Channel-id verification + re-pointing.
        expect(html).toContain('data-yt-verify');
        expect(html).toContain('yt-verify-panel');
    });

    it('oauth-callback.ejs', async () => {
        const html = await render('warden-gate.ejs', { env: base.env });
        expect(html).toContain('Warden Login');
    });

    it('oauth-callback.ejs', async () => {
        const html = await render('oauth-callback.ejs', { env: base.env, umamiWebsiteId: base.umamiWebsiteId, umamiScriptUrl: base.umamiScriptUrl, title: '✅ OK', content: 'Done', isError: false });
        expect(html).toContain('Return to Setup');
    });

    it('message.ejs', async () => {
        const html = await render('message.ejs', { ...base, body: 'Something happened' });
        expect(html).toContain('Something happened');
    });

    it('pricing.ejs', async () => {
        const pricingFaq = [
            { q: 'Can I cancel anytime?', a: 'Yes.' },
            { q: 'Do I get email and browser push on free?', a: 'Both.' },
        ];
        const html = await render('pricing.ejs', {
            ...base,
            bodyAttrs: ' data-loaded="true" data-route="pricing"',
            activeNav: 'pricing',
            csrf: 'tok',
            billingEnabled: false,
            pricingFaq,
            jsonLdFaq: JSON.stringify({ '@context': 'https://schema.org', '@type': 'FAQPage' }),
            tiers: [
                { slug: 'free', name: 'Free', price_cents: 0, daily_post_limit: 0, pin_eligible: 0 },
                { slug: 'supporter', name: 'Supporter', price_cents: 500, daily_post_limit: 1, pin_eligible: 0 },
                { slug: 'vip', name: 'VIP', price_cents: 1000, daily_post_limit: 5, pin_eligible: 1 },
            ],
        });
        expect(html).toContain('data-route="pricing"');
        expect(html).toContain('Free to follow.<span class="hero-title-sub">Ko-fi supporters get featured posts &amp; more.</span>');
        expect(html).toContain('Featured posts on the feed');
        expect(html).toContain('$5');
        expect(html).toContain('$10');
        expect(html).toContain('Supporter');
        expect(html).toContain('VIP');
        expect(html).toContain('Create a free account');
        expect(html).toContain('Ko-fi');
        expect(html).toContain('/js/pricing.js');
        // FAQ renders from the shared array and is exposed as FAQPage JSON-LD.
        expect(html).toContain('Can I cancel anytime?');
        expect(html).toContain('application/ld+json');
        expect(html).toContain('FAQPage');
        // Channel points are intentionally NOT promoted on the pricing page.
        expect(html).not.toContain('channel points');
        // With billing unconfigured, Stripe must not be offered anywhere.
        expect(html).not.toContain('Stripe');
        expect(html).toContain('By supporting us on');
        expect(html).toContain('ko-fi.com/washodo');
    });

    it('pricing.ejs references Stripe only when billing is configured', async () => {
        const html = await render('pricing.ejs', {
            ...base,
            bodyAttrs: ' data-loaded="true" data-route="pricing"',
            activeNav: 'pricing',
            csrf: 'tok',
            billingEnabled: true,
            pricingFaq: [{ q: 'Can I cancel anytime?', a: 'Yes. Stripe subscriptions are managed from the account page billing portal.' }],
            jsonLdFaq: '',
            tiers: [
                { slug: 'free', name: 'Free', price_cents: 0, daily_post_limit: 0, pin_eligible: 0 },
                { slug: 'supporter', name: 'Supporter', price_cents: 500, daily_post_limit: 1, pin_eligible: 0 },
                { slug: 'vip', name: 'VIP', price_cents: 1000, daily_post_limit: 5, pin_eligible: 1 },
            ],
        });
        expect(html).toContain('Stripe');
    });
});
