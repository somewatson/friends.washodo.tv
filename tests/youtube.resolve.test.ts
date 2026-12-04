import { parseChannelPage } from '../src/routes/youtube.routes';

describe('parseChannelPage (channel id extraction)', () => {
    it('prefers the canonical og:url channel id over an earlier unrelated channelId', () => {
        const html = `
            <meta property="og:url" content="https://www.youtube.com/channel/UCjbhObMNiDa9EQeJ4YTndEA">
            <meta property="og:title" content="ShoDesu">
            <script>"channelId":"UCiJ7Y7vZBSSF77MXEtiTQqg"</script>
        `;
        expect(parseChannelPage(html, 'UCFALLBACK1234567890'.slice(0, 24)))
            .toEqual({ channel_id: 'UCjbhObMNiDa9EQeJ4YTndEA', channel_name: 'ShoDesu' });
    });

    it('falls back to externalId when og:url is absent', () => {
        const html = `<script>"externalId":"UCabcDEFGHIJKLMNOPQRSTUVWX" "channelId":"UCzzzQQQQQQQQQQQQQQQQQQQQQQQ"</script>`;
        expect(parseChannelPage(html, null).channel_id).toBe('UCabcDEFGHIJKLMNOPQRSTUVWX');
    });

    it('uses the first channelId only when no canonical source exists', () => {
        const html = `<script>"channelId":"UCfirstAAAAAAAAAAAAAAAAAAAAAAA"</script>`;
        expect(parseChannelPage(html, null).channel_id).toBe('UCfirstAAAAAAAAAAAAAAAAAAAAAAA');
    });

    it('falls back to the supplied channel id when nothing matches', () => {
        expect(parseChannelPage('no ids here', 'UCgivenBBBBBBBBBBBBBBBBBBBBBB'))
            .toEqual({ channel_id: 'UCgivenBBBBBBBBBBBBBBBBBBBBBB', channel_name: null });
    });
});
