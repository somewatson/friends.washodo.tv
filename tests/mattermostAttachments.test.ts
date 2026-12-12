import { mmAttachments, mmColor, mmField, mmShortTitle } from '../src/utils/mattermostAttachments';

describe('mattermostAttachments builders', () => {
    it('normalizes single + array forms and drops empty attachments', () => {
        const one = mmAttachments({ title: 'Hi', text: 'body', color: '#dc2626' });
        expect(one).toHaveLength(1);
        expect(one[0]).toEqual({ title: 'Hi', text: 'body', color: '#dc2626' });

        const many = mmAttachments([
            { title: 'A', fields: [mmField('k', 'v')] },
            { title: '', text: '' }, // filtered out (nothing to show)
            { color: mmColor('green'), text: 'B' },
        ]);
        expect(many).toHaveLength(2);
        expect(many[1]!.color).toBe('#16a34a');
    });

    it('builds fields with the short flag and falls back for empty values', () => {
        const f = mmField('Name', '', true);
        expect(f).toEqual({ title: 'Name', value: '—', short: true });
        const f2 = mmField('Link', 'https://x.test');
        expect(f2.short).toBeUndefined();
    });

    it('shortens titles to one line', () => {
        expect(mmShortTitle('first line\nsecond line')).toBe('first line');
        expect(mmShortTitle('x'.repeat(200)).length).toBeLessThanOrEqual(140);
    });
});
