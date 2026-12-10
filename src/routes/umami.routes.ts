import { Router } from 'express';
import { Logger } from '../services/logger.service';
import { UmamiApiError, UmamiAdminClient, UmamiSettingsService } from '../services/umami.service';
import { EMAIL_PIXEL_KINDS, EmailPixelKind } from '../repositories/umamiSettingsRepository';

/**
 * Warden → Umami: connection settings + per-email-kind tracking pixels.
 *
 * Self-contained so it mounts cleanly into the warden router (same
 * warden_auth cookie guard) while staying small and unit-testable alone:
 * the API routes are guarded here AND by the parent router — belt and braces.
 *
 * The API key never crosses this surface: it is an env secret (`UMAMI_API_KEY`)
 * read server-side by the admin client. The panel only ever stores the base
 * URL, website id, enabled flag, and the kind → pixel map (all in SQLite).
 */
export function createUmamiRouter(deps: { mainApp: any }): Router {
    const { mainApp } = deps;
    const router = Router();

    const svc = (): UmamiSettingsService | undefined => (mainApp as any)?.umamiSettingsService;
    const admin = (): UmamiAdminClient | undefined => (mainApp as any)?.umamiAdminClient;

    const requireAuth = (fn: (req: any, res: any) => Promise<void> | void) =>
        (req: any, res: any) => {
            if (!req.cookies['warden_auth']) return res.redirect('/warden-gate');
            return fn(req, res);
        };

    const badRequest = (res: any, message: string) => res.status(400).json({ error: message });

    const handleApiError = (res: any, err: any) => {
        const msg = err instanceof UmamiApiError ? err.message : String(err?.message || err);
        Logger.warn('WARDEN_UMAMI', `Umami API call failed | Context: ${msg}`);
        return res.status(500).json({ error: msg });
    };

    const emptyModel = () => ({
        baseUrl: '',
        websiteId: '',
        enabled: false,
        apiKeyConfigured: Boolean(process.env.UMAMI_API_KEY),
        emailPixels: {},
    });

    /** Best-effort pixel list for the page render (fails softly, shows the error). */
    async function fetchPixels(): Promise<{ pixels: any[]; error: string }> {
        if (!admin()) return { pixels: [], error: 'Umami admin client is not wired up.' };
        try {
            return { pixels: await admin()!.listPixels(), error: '' };
        } catch (err: any) {
            return { pixels: [], error: err instanceof UmamiApiError ? err.message : String(err?.message || err) };
        }
    }

    // Guard the admin API with the warden login cookie (self-contained).
    router.use('/api/admin/umami', (req, res, next) => {
        if (req.cookies['warden_auth']) return next();
        Logger.warn('Warden Auth', `Rejected ${req.method} ${req.path} (missing warden_auth cookie).`);
        return res.status(401).json({ error: 'Unauthorized: Please login via /admin-login' });
    });

    // ----- page -------------------------------------------------------------

    router.get('/warden/umami', requireAuth(async (req, res) => {
        const { pixels, error } = await fetchPixels();
        res.render('admin/umami', {
            env: process.env.APP_ENV || 'development',
            active: 'umami',
            pageTitle: 'Umami Analytics | Washodo Ward',
            settings: svc() ? svc()!.toPageModel() : emptyModel(),
            kinds: EMAIL_PIXEL_KINDS,
            pixels,
            pixelsError: error,
            baseUrl: process.env.BASE_URL || '',
        });
    }));

    // ----- connection settings (DB row) -------------------------------------

    router.post('/api/admin/umami/settings', async (req, res) => {
        const service = svc();
        if (!service) return badRequest(res, 'Umami settings service is not wired up.');
        const baseUrl = String(req.body?.baseUrl || '').trim().replace(/\/+$/, '');
        const websiteId = String(req.body?.websiteId || '').trim();
        if (baseUrl && !/^https?:\/\/[^\s/]+$/i.test(baseUrl)) {
            return badRequest(res, 'Base URL must look like https://umami.example.com');
        }
        const enabled = req.body?.enabled === true || req.body?.enabled === 1 || req.body?.enabled === '1';
        service.save({ baseUrl, websiteId, enabled });
        return res.json({ ok: true, settings: service.toPageModel() });
    });

    router.post('/api/admin/umami/test', async (req, res) => {
        if (!admin()) return badRequest(res, 'Umami admin client is not wired up.');
        try {
            const result = await admin()!.testConnection();
            return res.json({ ok: true, count: result.count, websites: result.websites });
        } catch (err: any) {
            return handleApiError(res, err);
        }
    });

    // ----- websites (read-only, drives the website picker) -------------------

    router.get('/api/admin/umami/websites', async (req, res) => {
        if (!admin()) return badRequest(res, 'Umami admin client is not wired up.');
        try {
            const websites = await admin()!.listWebsites();
            return res.json({ ok: true, websites });
        } catch (err: any) {
            return handleApiError(res, err);
        }
    });

    // ----- pixels CRUD + per-kind assignment --------------------------------

    router.get('/api/admin/umami/pixels', async (req, res) => {
        if (!admin()) return badRequest(res, 'Umami admin client is not wired up.');
        try {
            const pixels = await admin()!.listPixels();
            return res.json({ ok: true, pixels });
        } catch (err: any) {
            return handleApiError(res, err);
        }
    });

    router.post('/api/admin/umami/pixels', async (req, res) => {
        if (!admin()) return badRequest(res, 'Umami admin client is not wired up.');
        try {
            const pixel = await admin()!.createPixel({
                name: String(req.body?.name || ''),
                ...(req.body?.slug ? { slug: String(req.body.slug) } : {}),
            });
            // Auto-publish convenience: assign straight to a kind when given.
            const kind = String(req.body?.kind || '');
            if (kind && EMAIL_PIXEL_KINDS.includes(kind as EmailPixelKind) && svc()) {
                svc()!.setEmailPixel(kind as EmailPixelKind, { id: pixel.id, slug: pixel.slug, name: pixel.name });
            }
            return res.json({ ok: true, pixel });
        } catch (err: any) {
            return handleApiError(res, err);
        }
    });

    /** Assign (or clear) the pixel used by one email kind.
     *  Registered BEFORE the /:id routes so `pixels/assign` is never captured
     *  by the generic `pixels/:id` handler (Express matches in order). */
    router.post('/api/admin/umami/pixels/assign', async (req, res) => {
        const service = svc();
        if (!service) return badRequest(res, 'Umami settings service is not wired up.');
        const kind = String(req.body?.kind || '') as EmailPixelKind;
        if (!EMAIL_PIXEL_KINDS.includes(kind)) return badRequest(res, `Unknown email kind "${kind}".`);
        const pixelId = req.body?.pixelId ? String(req.body.pixelId) : '';
        if (!pixelId) {
            service.setEmailPixel(kind, null);
            return res.json({ ok: true, settings: service.toPageModel() });
        }
        if (!admin()) return badRequest(res, 'Umami admin client is not wired up.');
        try {
            const pixels = await admin()!.listPixels();
            const pixel = pixels.find((p: any) => String(p.id) === pixelId);
            if (!pixel) return badRequest(res, 'Unknown pixel id.');
            service.setEmailPixel(kind, { id: pixel.id, slug: String(pixel.slug || ''), name: String(pixel.name || pixel.slug || 'pixel') });
            return res.json({ ok: true, settings: service.toPageModel() });
        } catch (err: any) {
            return handleApiError(res, err);
        }
    });

    /**
     * Attach an EXISTING pixel by slug (e.g. one created directly in the Umami
     * dashboard) without calling the API. The pixel id is looked up
     * best-effort for the stats button; the assignment is saved even when the
     * account listing can't be fetched. Must stay registered BEFORE the
     * generic `pixels/:id` handler. */
    router.post('/api/admin/umami/pixels/attach', async (req, res) => {
        const service = svc();
        if (!service) return badRequest(res, 'Umami settings service is not wired up.');
        const kind = String(req.body?.kind || '') as EmailPixelKind;
        if (!EMAIL_PIXEL_KINDS.includes(kind)) return badRequest(res, `Unknown email kind "${kind}".`);
        const slug = String(req.body?.slug || '').trim().replace(/^\/+|\/+$/g, '');
        if (!slug || slug.length > 100) return badRequest(res, 'Pixel slug is required (the slug shown in the Umami dashboard).');
        const name = String(req.body?.name || '').trim();

        let id = '';
        if (admin()) {
            try {
                const pixels = await admin()!.listPixels();
                const found = pixels.find((p: any) => String(p.slug) === slug);
                if (found) id = String(found.id || '');
            } catch { /* best-effort: still attach by slug */ }
        }
        service.setEmailPixel(kind, { id, slug, name: name || slug });
        Logger.info('WARDEN_UMAMI', `Attached existing pixel by slug for kind ${kind} | Context: ${slug}`);
        return res.json({ ok: true, settings: service.toPageModel() });
    });

    router.post('/api/admin/umami/pixels/:id', async (req, res) => {
        if (!admin()) return badRequest(res, 'Umami admin client is not wired up.');
        try {
            const update: { name?: string; slug?: string } = {};
            if (req.body?.name) update.name = String(req.body.name);
            if (req.body?.slug) update.slug = String(req.body.slug);
            const pixel = await admin()!.updatePixel(String(req.params.id), update);
            return res.json({ ok: true, pixel });
        } catch (err: any) {
            return handleApiError(res, err);
        }
    });

    router.delete('/api/admin/umami/pixels/:id', async (req, res) => {
        if (!admin()) return badRequest(res, 'Umami admin client is not wired up.');
        try {
            await admin()!.deletePixel(String(req.params.id));
            // Unmap any email kind that referenced the deleted pixel.
            svc()?.clearPixelByUmamiId(String(req.params.id));
            return res.json({ ok: true });
        } catch (err: any) {
            return handleApiError(res, err);
        }
    });

    router.get('/api/admin/umami/pixels/:id/stats', async (req, res) => {
        if (!admin()) return badRequest(res, 'Umami admin client is not wired up.');
        const period = typeof req.query.period === 'string' && /^(24h|7d|30d|1m)$/.test(req.query.period) ? req.query.period : '30d';
        try {
            const stats = await admin()!.getPixelStats(String(req.params.id), period);
            return res.json({ ok: true, period, stats });
        } catch (err: any) {
            return handleApiError(res, err);
        }
    });

    return router;
}
