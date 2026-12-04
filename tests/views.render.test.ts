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
        });
        expect(html).toContain('detail-username');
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
            streamers: [{ username: 'a', category: 'member', notify_enabled: true, show_on_page: true, followerCount: 10, profileImage: null, profileUrl: 'https://twitch.tv/a' }],
        });
        expect(html).toContain('Washodo Ward');
        expect(html).toContain('data-route="warden-streamers"');
    });

    it('admin/discord.ejs', async () => {
        const html = await render('admin/discord.ejs', {
            env: 'development',
            active: 'discord',
            pageTitle: 'Discord Integrations | Washodo Ward',
            status: { connected: true, rateLimited: false, botCount: 1, bots: [{ tag: 'Bot#1', status: 'online' }] },
            integrations: [],
        });
        expect(html).toContain('Discord Integrations');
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
        });
        expect(html).toContain('Network Impact');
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
});
