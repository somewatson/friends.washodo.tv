import * as ejs from 'ejs';
import * as path from 'path';

const viewsDir = path.join(__dirname, '../views');

function render(view: string, locals: any): Promise<string> {
    return ejs.renderFile(path.join(viewsDir, view), locals);
}

const base = {
    env: 'development',
    umamiWebsiteId: 'test-id',
    umamiScriptUrl: 'https://test.local/script.js',
    bodyAttrs: ' data-loaded="true"',
    csrf: 'test-csrf',
    pageTitle: 'Streamer Tools | Test',
};

describe('Streamer Tools pages render without error', () => {
    it('tools/dashboard.ejs — owner with pages', async () => {
        const html = await render('tools/dashboard.ejs', {
            ...base,
            user: { id: 1, displayName: 'Alice' },
            isOwner: true,
            pages: [{ username: 'alice', followerCount: 1234, publicMoments: 2, missingCaptions: 3, chatCaptured: true }],
            claimable: [],
        });
        expect(html).toContain('Streamer Tools');
        expect(html).toContain('@alice');
        expect(html).toContain('/tools/alice/clips');
    });

    it('tools/dashboard.ejs — non-owner sees the claim UI', async () => {
        const html = await render('tools/dashboard.ejs', {
            ...base,
            user: { id: 2, displayName: 'Bob' },
            isOwner: false,
            pages: [],
            claimable: [{ username: 'carol', mayClaim: true, pending: false }],
        });
        expect(html).toContain('Claim your page');
        expect(html).toContain('@carol');
        expect(html).toContain('/api/tools/claim');
    });

    it('tools/links.ejs reuses the shared links card (scoped API)', async () => {
        const html = await render('tools/links.ejs', {
            ...base, streamer: 'alice', apiBase: '/api/tools/alice',
            links: [{ id: 1, label: 'Twitter', url: 'https://twitter.com/a', order_index: 0 }],
        });
        expect(html).toContain('action="/api/tools/alice/links"');
        expect(html).toContain('/api/tools/alice/links/1/refresh');
        expect(html).toContain('Twitter');
    });

    it('tools/youtube.ejs points resolve + toggles at the tools API', async () => {
        const html = await render('tools/youtube.ejs', {
            ...base, streamer: 'alice', apiBase: '/api/tools/alice',
            channels: [{ id: 1, channel_id: 'UCx', channel_name: 'Main', url: 'https://youtube.com/@main', is_visible: 1, notifications_enabled: 1, order_index: 0 }],
        });
        expect(html).toContain('data-resolve-url="/api/tools/youtube/resolve"');
        expect(html).toContain('/api/tools/alice/youtube/1/visibility');
        expect(html).toContain('/api/tools/alice/youtube/1/notify');
    });

    it('tools/clips.ejs renders cards with scoped actions', async () => {
        const html = await render('tools/clips.ejs', {
            ...base, streamer: 'alice', apiBase: '/api/tools',
            channels: ['alice'], activeChannel: 'alice', q: '', caption: 'all', sort: 'newest', tag: '', pub: '', missingCount: 1,
            sortOptions: [{ value: 'newest', label: 'Most recent' }],
            currentUrl: '/tools/alice/clips',
            clips: [{ clip_id: 'c1', title: 'funny moment', channel: 'alice', views: 99, caption: 'the laugh', hand_reviewed: 0, copyparty_saved: true, public_visible: 1, clipped_at: '2026-01-01T00:00:00Z', permalink: 'https://x/clip/c1' }],
        });
        expect(html).toContain('/api/tools/clips/c1/visibility');
        expect(html).toContain('/tools/alice/clips/c1');
        expect(html).toContain('funny moment');
    });

    it('tools/moments.ejs renders cards with scoped actions', async () => {
        const html = await render('tools/moments.ejs', {
            ...base, streamer: 'alice', apiBase: '/api/tools',
            clipsFilter: 'all', clipsStats: { total: 1, needs: 0, transcribed: 1, quiet: 0, ready: 0 }, sortViews: false,
            scribe: { configured: true, whisperReady: true, copypartyEnabled: true },
            clips: [{ id: 'm1', status: 'completed', title: 'clip it', vod_id: 'v1', caption: 'cap', hand_reviewed: 0, public_visible: 1, video_url: 'https://cp/v1.mp4', poster_url: null, chat_count: 5, views: 3 }],
        });
        expect(html).toContain('/api/tools/vod-clips/m1/public');
        expect(html).toContain('/tools/alice/moments/m1');
        expect(html).toContain('Cut a moment');
    });

    it('admin/clip-edit.ejs renders in tools mode with the scoped API', async () => {
        const html = await render('admin/clip-edit.ejs', {
            ...base, active: 'tools', toolsMode: true, streamer: 'alice',
            clip: { channel: 'alice', title: 'T', caption: 'C', description: 'D', public_visible: 0, hand_reviewed: 0, clipped_at: '2026-01-01T00:00:00Z', views: 5 },
            clipId: 'c1', tagsList: [], edits: [],
            publicPermalink: 'https://x/clip/c1', twitchUrl: 'https://twitch.tv/alice',
            backUrl: '/tools/alice/clips', apiBase: '/api/tools', redirectTo: '/tools/alice/clips/c1',
        });
        expect(html).toContain('action="/api/tools/llm/clips/c1"');
        expect(html).toContain('href="/tools/alice/clips"');
        expect(html).toContain('/api/tools/llm/clips/c1/visibility');
        expect(html).toContain('window.CLIP_EDIT');
    });

    it('admin/moment-edit.ejs renders in tools mode with the scoped API', async () => {
        const html = await render('admin/moment-edit.ejs', {
            ...base, active: 'tools', toolsMode: true, streamer: 'alice', channel: 'alice',
            m: { id: 'm1', title: 'T', caption: 'C', caption_desc: 'D', public_visible: 0, hand_reviewed: 0 },
            momentId: 'm1', chatLines: [], transcriptLines: [],
            captionRows: 2, descRows: 3, transcriptRows: 5,
            publicPermalink: 'https://x/moment/m1', twitchUrl: 'https://twitch.tv/alice', watchAt: null,
            backUrl: '/tools/alice/moments', apiBase: '/api/tools',
        });
        expect(html).toContain("window.MOMENT_EDIT = {");
        expect(html).toContain('"/api/tools"');
        expect(html).toContain('/tools/alice/moments');
    });

    it('admin/moment-editor.ejs renders in tools mode (cut workspace)', async () => {
        const html = await render('admin/moment-editor.ejs', {
            ...base, active: 'tools', toolsMode: true, streamer: 'alice', channel: 'alice',
            host: 'test.local', scribe: { configured: true, whisperReady: true, copypartyEnabled: true },
            vod: null, vodError: null, start: 30, dur: 30,
            backUrl: '/tools/alice/moments', apiBase: '/api/tools',
            momentsUrl: '/tools/alice/moments',
        });
        expect(html).toContain('window.MOMENT_EDITOR');
        expect(html).toContain('apiBase');
        expect(html).toContain('Cut a moment');
    });

    it('admin/chat-history.ejs renders in tools mode single-channel', async () => {
        const html = await render('admin/chat-history.ejs', {
            ...base, active: 'tools', toolsMode: true, streamer: 'alice',
            chatChannels: ['alice'], channel: 'alice', q: '', messages: [],
            nextBefore: null, hasBefore: false,
            adminChatApiBase: '/api/tools', adminChatOpen: '/tools/alice/moments/editor',
        });
        expect(html).toContain('window.ADMIN_CHAT');
        expect(html).toContain('/api/tools');
    });

    it('tools/need-verify.ejs renders the 403 state', async () => {
        const html = await render('tools/need-verify.ejs', {
            ...base, streamer: 'carol', ownerPages: ['alice'],
        });
        expect(html).toContain("isn't linked to your account");
        expect(html).toContain('Claim your page');
    });
});
