import { buildCrewCheckContent } from '../src/utils/crewCheck';

describe('buildCrewCheckContent (batch "more coming?" card)', () => {
    it('lists the batch members, count, and question with the profile picture as thumb', () => {
        const content = buildCrewCheckContent(
            [
                { displayName: 'Washodo', profileImageUrl: 'https://static-cdn.jtvnw.net/.../washodo-300x300.png' },
                { displayName: 'DropsCollectors' },
            ],
        );
        expect(content.message).toContain('More coming?');
        const att: any = (content.attachments || [])[0];
        expect(att.pretext).toContain('Washodo, DropsCollectors');
        expect(att.pretext).toContain('2 streamers going live');
        // Stable CDN avatar — never the signed/expiring live preview.
        expect(att.thumb_url).toBe('https://static-cdn.jtvnw.net/.../washodo-300x300.png');
    });

    it('omits the thumbnail entirely when no profile picture is available', () => {
        const content = buildCrewCheckContent([{ displayName: 'Washodo' }, { displayName: 'DropsCollectors' }]);
        const att: any = (content.attachments || [])[0];
        expect(att.thumb_url).toBeUndefined();
    });

    it('renders the shared-chat variant when a collab session was detected', () => {
        const content = buildCrewCheckContent([{ displayName: 'A' }, { displayName: 'B' }], { sharedChat: true });
        expect(JSON.stringify(content.attachments)).toContain('shared-chat collab');
    });

    it('marks test posts and handles an empty batch', () => {
        const content = buildCrewCheckContent([], { test: true });
        expect(content.message).toContain('[TEST]');
        const att: any = (content.attachments || [])[0];
        expect(att.pretext).toContain('a few streamers');
        expect(att.thumb_url).toBeUndefined();
    });
});
