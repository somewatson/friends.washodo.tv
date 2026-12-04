import { escapeHtml, extractMentions, linkifyMentions } from '../src/utils/feedText';

describe('extractMentions', () => {
    it('finds @mentions, lowercases and dedupes them', () => {
        expect(extractMentions('Catch @Shodesu and @puddotv tonight, then @shodesu again'))
            .toEqual(['shodesu', 'puddotv']);
    });

    it('ignores too-short tokens and returns [] for empty text', () => {
        expect(extractMentions('hi @a')).toEqual([]);
        expect(extractMentions('')).toEqual([]);
        expect(extractMentions('no mentions here')).toEqual([]);
    });
});

describe('linkifyMentions', () => {
    it('links every validated mention to its profile page (case-insensitive)', () => {
        const html = linkifyMentions('Watch @Shodesu and @puddotv tonight!', ['shodesu', 'puddotv']);
        expect(html).toContain('<a class="feed-mention" href="/streamer/shodesu">@shodesu</a>');
        expect(html).toContain('<a class="feed-mention" href="/streamer/puddotv">@puddotv</a>');
        expect(html).toContain('tonight!');
    });

    it('never links mentions that were not validated', () => {
        const html = linkifyMentions('Go @shodesu @stranger', ['shodesu']);
        expect(html).toContain('href="/streamer/shodesu"');
        expect(html).not.toContain('href="/streamer/stranger"');
        expect(html).toContain('@stranger');
    });

    it('does not link @ inside words/emails (e.g. contact@somewatson.com)', () => {
        const html = linkifyMentions('Email us at contact@somewatson.com or @puddotv', ['puddotv', 'somewatson']);
        expect(html).toContain('contact@somewatson.com');
        expect(html).not.toContain('href="/streamer/somewatson"');
        expect(html).toContain('href="/streamer/puddotv"');
    });

    it('escapes everything else (no HTML injection via text or bad usernames)', () => {
        const html = linkifyMentions('<script>alert(1)</script> & "quotes" @shodesu', ['shodesu']);
        expect(html).not.toContain('<script>');
        expect(html).toContain('&lt;script&gt;');
        expect(html).toContain('&amp;');
        expect(html).toContain('&quot;');
        expect(html).toContain('href="/streamer/shodesu"');
    });

    it('returns escaped text unchanged when there are no mentions', () => {
        expect(linkifyMentions('a < b', [])).toBe('a &lt; b');
    });
});

describe('escapeHtml', () => {
    it('escapes the five HTML-sensitive characters and handles null', () => {
        expect(escapeHtml(`<a href="x">'&`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;');
        expect(escapeHtml(null)).toBe('');
        expect(escapeHtml(undefined)).toBe('');
    });
});
