import { Router } from 'express';

/**
 * Public "Moments" library — internal VOD clips the operator chose to publish.
 * Deliberately DIFFERENT from the Twitch clip library (/clips): a moment plays
 * INLINE from our Copyparty file (no Twitch embed), and the card leads with
 * provenance ("cut from <stream> · window") + captured chat instead of creator/
 * views. Only rows with public_visible = 1 are ever served.
 */

export function createMomentsPublicRouter(deps: { mainApp?: any }): Router {
    const router = Router();
    const llmRepo = () => (deps.mainApp as any)?.llmRepo;
    const getEnv = () => process.env.APP_ENV || 'development';
    const umami = () => process.env.UMAMI_WEBSITE_ID || '';

    router.get('/moments', async (req, res) => {
        const channel = String((req.query || {}).channel || '').toLowerCase().replace(/^#/, '').slice(0, 40).trim();
        let moments = (llmRepo()?.listPublicMoments?.(200) || []) as Array<Record<string, any>>;
        if (channel) moments = moments.filter((m) => String(m.channel || '').toLowerCase() === channel);
        res.render('moments', {
            env: getEnv(),
            title: 'Moments | Washodo Friends',
            description: 'Moments cut from the Washodo Friends crew’s streams — see what happened, and when chat reacted.',
            umamiWebsiteId: umami(),
            moments: moments.slice(0, 60),
            channel,
        });
    });

    router.get('/moment/:id', async (req, res) => {
        const row = llmRepo()?.getInternalClip?.(String(req.params.id || '')) || null;
        if (!row || Number(row.public_visible) !== 1) {
            return res.status(404).redirect('/moments');
        }
        // Make @name mentions link to the streamer's profile page here.
        const linkMentions = (text: string): string => {
            const esc = (s: string) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
            return String(text || '').replace(/@([A-Za-z0-9_]{2,30})/g, (_all, uname) => {
                const u = String(uname).toLowerCase();
                return `<a href="/streamer/${encodeURIComponent(u)}" class="post-link">@${esc(String(uname))}</a>`;
            });
        };
        // Twitch "watch the VOD at this exact moment" deep link (?t=HhMmSs).
        const watchAt = (() => {
            const secs = Math.max(0, Math.floor(Number(row.start_seconds) || 0));
            const h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60), s = secs % 60;
            const vodId = String(row.vod_id || '');
            return vodId ? { url: `https://www.twitch.tv/videos/${vodId}?t=${h}h${m}m${s}s`, label: `⏱ watch the VOD at ${h ? `${h}h ` : ''}${m}m ${s}s` } : null;
        })();
        let chat: Array<{ u: string | null, m: string, html: string }> = [];
        try {
            const sn = JSON.parse(String(row.chat_snippet || '[]'));
            if (Array.isArray(sn)) {
                chat = sn.slice(0, 10).map((x: any) => {
                    const u = x?.u || null;
                    const m = String(x?.m || '').slice(0, 200);
                    return { u, m, html: linkMentions(m) };
                });
            }
        } catch { /* none */ }
        let transcriptLines: Array<{ stamp: string, text: string, html: string }> = [];
        try {
            const tr = JSON.parse(String(row.transcript || '{}'));
            if (Array.isArray(tr.segments)) {
                transcriptLines = tr.segments
                    .filter((s: any) => String(s?.text || '').trim())
                    .slice(0, 20)
                    .map((s: any) => {
                        const secs = Math.max(0, Math.floor(Number(s?.start) || 0));
                        const h = Math.floor(secs / 3600), m0 = Math.floor((secs % 3600) / 60), s0 = secs % 60;
                        const pad = (n: number) => String(n).padStart(2, '0');
                        const text = String(s.text || '').slice(0, 200);
                        return { stamp: h ? `${h}:${pad(m0)}:${pad(s0)}` : `${pad(m0)}:${pad(s0)}`, text, html: linkMentions(text) };
                    });
            }
        } catch { /* none */ }
        res.render('moment', {
            env: getEnv(),
            title: `${String(row.title || 'Moment')} | Washodo Friends`,
            description: String(row.caption || row.caption_desc || `#${String(row.channel || '')} — a moment the crew cut from a stream`).slice(0, 200),
            umamiWebsiteId: umami(),
            m: row,
            channel: String(row.channel || '').replace(/^#/, '').toLowerCase(),
            profileUrl: `/streamer/${encodeURIComponent(String(row.channel || '').replace(/^#/, '').toLowerCase())}`,
            twitchUrl: `https://www.twitch.tv/${encodeURIComponent(String(row.channel || '').replace(/^#/, '').toLowerCase())}`,
            watchAt,
            chat,
            transcriptLines,
        });
    });

    return router;
}
