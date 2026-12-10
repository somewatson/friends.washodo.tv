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

describe('admin/system.ejs (Warden System page)', () => {
    const locals = {
        env: 'development',
        pageTitle: 'System Tools | Washodo Ward',
        active: 'system',
        runtime: {
            'App Environment': 'development',
            'Database': './data/streamers.db',
            'Base URL': 'https://example.test',
        },
        db: { path: './data/streamers.db', exists: true, writable: true, sizeMb: 1, modified: '2026-12-10', walMb: 0, journalMode: 'wal' },
        email: {
            smtpConfigured: false,
            from: 'Washodo Friends <no-reply@washodo.tv>',
            mode: 'dev-transport',
            settings: {
                smtpHost: 'smtp.resend.com',
                smtpPort: 587,
                smtpUser: 'resend',
                emailFrom: '',
                dailyCap: 100,
                passwordConfigured: true,
            },
        },
        emailBudget: null,
        stripe: { configured: false, supporterPrice: false, vipPrice: false, webhookSecret: false },
        oauth: {
            providers: [{
                provider: 'discord',
                label: 'Discord',
                configured: true,
                redirectUri: 'https://example.test/api/auth/oauth/discord/callback',
                discordApp: { kind: 'main', label: 'main Discord bot app', keys: 'DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET', fallback: true, clientId: '123' },
            }],
        },
        koFi: {
            webhookUrl: 'https://example.test/api/webhooks/ko-fi',
            tokenConfigured: true,
            rewards: [],
            forwards: [{ id: 1, label: 'staging', url: 'https://staging.test/api/webhooks/ko-fi', token: 'staging-secret', is_active: true }],
            support: { supportEmail: '', supportDiscordUrl: 'https://discord.gg/test' },
        },
    };

    it('renders without error', async () => {
        const html = await render('admin/system.ejs', locals);
        expect(html).toContain('System Tools');
    });

    it('its inline script is valid JavaScript (regression: system:462 SyntaxError)', async () => {
        const html = await render('admin/system.ejs', locals);
        const src = inlineScript(html);
        expect(src.length).toBeGreaterThan(0);
        expect(() => new Function(src)).not.toThrow();
    });
});
