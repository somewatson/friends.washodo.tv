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

    router.get('/moments', async (_req, res) => {
        const moments = (llmRepo()?.listPublicMoments?.(60) || []) as Array<Record<string, any>>;
        res.render('moments', {
            env: getEnv(),
            title: 'Moments | Washodo Friends',
            description: 'Moments cut from the Washodo Friends crew’s streams — see what happened, and when chat reacted.',
            umamiWebsiteId: umami(),
            moments,
        });
    });

    router.get('/moment/:id', async (req, res) => {
        const row = llmRepo()?.getInternalClip?.(String(req.params.id || '')) || null;
        if (!row || Number(row.public_visible) !== 1) {
            return res.status(404).redirect('/moments');
        }
        let chat: Array<{ u: string | null, m: string }> = [];
        try {
            const sn = JSON.parse(String(row.chat_snippet || '[]'));
            if (Array.isArray(sn)) chat = sn.slice(0, 10).map((x: any) => ({ u: x?.u || null, m: String(x?.m || '').slice(0, 200) }));
        } catch { /* none */ }
        let transcriptLines: Array<{ stamp: string, text: string }> = [];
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
                        return { stamp: h ? `${h}:${pad(m0)}:${pad(s0)}` : `${pad(m0)}:${pad(s0)}`, text: String(s.text).slice(0, 200) };
                    });
            }
        } catch { /* none */ }
        res.render('moment', {
            env: getEnv(),
            title: `${String(row.title || 'Moment')} | Washodo Friends`,
            description: String(row.caption || row.caption_desc || `#${String(row.channel || '')} — a moment the crew cut from a stream`).slice(0, 200),
            umamiWebsiteId: umami(),
            m: row,
            chat,
            transcriptLines,
        });
    });

    return router;
}
