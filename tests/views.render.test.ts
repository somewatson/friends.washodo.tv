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
        });
        expect(html).toContain('Washodo Friends');
        expect(html).toContain('data-route="status"');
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
        const html = await render('discord-setup.ejs', { env: base.env, umamiWebsiteId: base.umamiWebsiteId, bodyAttrs: '' });
        expect(html).toContain('Authorize Washodo Ward');
    });

    it('admin.ejs', async () => {
        const html = await render('admin.ejs', { env: base.env, bodyAttrs: ' data-route="warden-discord"' });
        expect(html).toContain('Washodo Ward Admin');
        expect(html).toContain('warden-discord');
    });

    it('warden-gate.ejs', async () => {
        const html = await render('warden-gate.ejs', { env: base.env });
        expect(html).toContain('Warden Login');
    });

    it('oauth-callback.ejs', async () => {
        const html = await render('oauth-callback.ejs', { env: base.env, umamiWebsiteId: base.umamiWebsiteId, title: '✅ OK', content: 'Done', isError: false });
        expect(html).toContain('Return to Setup');
    });

    it('message.ejs', async () => {
        const html = await render('message.ejs', { ...base, body: 'Something happened' });
        expect(html).toContain('Something happened');
    });
});
