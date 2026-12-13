import * as ejs from 'ejs';
import * as path from 'path';

const viewsDir = path.join(__dirname, '../views');

function render(view: string, locals: any): Promise<string> {
    return ejs.renderFile(path.join(viewsDir, view), locals);
}

/** The whole inline <script> block of a page (for syntax verification). */
function inlineScript(html: string): string {
    const m = html.match(/<script>([\s\S]*?)<\/script>/);
    return m ? m[1] : '';
}

describe('admin/oauth-callbacks.ejs (Warden OAuth Callbacks page)', () => {
    const locals = {
        env: 'development',
        pageTitle: 'OAuth Callbacks | Washodo Ward',
        active: 'oauth-callbacks',
        baseUrl: 'https://example.test',
        callbacks: [
            {
                id: 'twitch-clips',
                provider: 'twitch',
                label: 'Twitch clip downloads',
                flow: 'Connect the clip-download account — Warden → Clips.',
                console: 'Twitch Developer Console → your app → OAuth → Redirect URLs',
                scopes: 'clips:edit',
                envKeys: 'TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET',
                value: 'https://example.test/api/twitch/clips-callback',
            },
            {
                id: 'twitch-signin',
                provider: 'twitch',
                label: 'Twitch sign-in (member accounts)',
                flow: 'Members sign in or link their account with Twitch.',
                console: 'Twitch Developer Console → your app → OAuth → Redirect URLs',
                scopes: 'openid · user:read:email',
                envKeys: 'TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET',
                value: 'https://example.test/api/auth/oauth/twitch/callback',
            },
        ],
        oauth: {
            providers: [{
                provider: 'discord',
                label: 'Discord',
                configured: true,
                redirectUri: 'https://example.test/api/auth/oauth/discord/callback',
                discordApp: { kind: 'main', label: 'main Discord bot app', keys: 'DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET', fallback: true, clientId: '123' },
            }],
        },
    };

    it('renders the callback catalog', async () => {
        const html = await render('admin/oauth-callbacks.ejs', locals);
        expect(html).toContain('OAuth Callbacks');
        expect(html).toContain('https://example.test/api/twitch/clips-callback');
        expect(html).toContain('https://example.test/api/auth/oauth/twitch/callback');
    });

    it('includes the (moved) Account sign-in card with provider status', async () => {
        const html = await render('admin/oauth-callbacks.ejs', locals);
        expect(html).toContain('Account sign-in (OAuth)');
        expect(html).toContain('Configured');
        expect(html).toContain('https://example.test/api/auth/oauth/discord/callback');
        expect(html).toContain('DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET');
    });

    it('its inline script is valid JavaScript and wires the Test buttons + copy', async () => {
        const html = await render('admin/oauth-callbacks.ejs', locals);
        const src = inlineScript(html);
        expect(src.length).toBeGreaterThan(0);
        expect(() => new Function(src)).not.toThrow();
        expect(src).toContain('data-oauth-test');
        expect(src).toContain('/api/admin/oauth/test/');
        expect(src).toContain('data-copy-uri');
    });
});
