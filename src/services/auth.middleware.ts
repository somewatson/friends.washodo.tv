import { Request, Response, NextFunction } from 'express';
import { randomBytes } from 'node:crypto';
import { AuthService, SESSION_COOKIE } from './auth.service';
import { Logger } from './logger.service';

export const CSRF_COOKIE = 'csrf_token';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function cookieOptions(extra?: { maxAge?: number; httpOnly?: boolean }): Record<string, unknown> {
    return {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        ...(extra?.maxAge !== undefined ? { maxAge: extra.maxAge } : {}),
        ...(extra?.httpOnly !== undefined ? { httpOnly: extra.httpOnly } : {}),
    };
}

/** Set a session-lifetime cookie for the given opaque token. */
export function setSessionCookie(res: Response, token: string, ttlDays: number): void {
    res.cookie(SESSION_COOKIE, token, cookieOptions({ maxAge: ttlDays * 24 * 3600 * 1000 }));
}

export function clearSessionCookie(res: Response): void {
    res.clearCookie(SESSION_COOKIE, cookieOptions());
}

/**
 * Resolve the signed-in user on every request (from the `user_session` cookie).
 * Never throws / never blocks: a broken or expired session just means
 * `req.user` + `res.locals.currentUser` stay null. Views read `currentUser`
 * from locals without each handler passing it explicitly.
 */
export function sessionMiddleware(auth: AuthService) {
    return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        res.locals.currentUser = null;
        const token = req.cookies?.[SESSION_COOKIE];
        if (token) {
            try {
                const user = await auth.getUserFromSession(String(token));
                if (user) {
                    (req as any).user = user;
                    res.locals.currentUser = user;
                } else {
                    clearSessionCookie(res);
                }
            } catch (err: any) {
                Logger.warn('AUTH', `Session lookup failed | Context: ${err?.message || err}`);
            }
        }
        next();
    };
}

/** Page guard: redirects to the login page (preserving the intended destination). */
export function requireUserPage(req: Request, res: Response, next: NextFunction): void {
    if (!(req as any).user) {
        res.redirect(`/login?next=${encodeURIComponent(req.originalUrl || '/account')}`);
        return;
    }
    next();
}

/** API guard: 401 JSON when signed out. */
export function requireUserApi(req: Request, res: Response, next: NextFunction): void {
    if (!(req as any).user) {
        res.status(401).json({ error: 'Unauthorized: please sign in.' });
        return;
    }
    next();
}

/**
 * Double-submit CSRF for the account/auth routes.
 *  - sets a random `csrf_token` cookie when absent (readable by client JS,
 *    since it is a synchronizer token, not a credential);
 *  - rejects state-changing requests whose body `_csrf` field (or
 *    `X-CSRF-Token` header) does not match the cookie.
 */
/** Ensure the CSRF cookie exists and return the token (idempotent per request). */
export function ensureCsrfCookie(req: Request, res: Response): string {
    let token = (req as any).csrfToken || req.cookies?.[CSRF_COOKIE];
    if (!token) {
        token = randomBytes(24).toString('base64url');
        res.cookie(CSRF_COOKIE, token, { ...cookieOptions({ httpOnly: false }) });
    }
    // Always re-attach so the same request (and any middleware reading it)
    // sees the token it must validate against.
    (req as any).csrfToken = token;
    return token;
}

export function csrfMiddleware(req: Request, res: Response, next: NextFunction): void {
    ensureCsrfCookie(req, res);
    if (!SAFE_METHODS.has(req.method)) {
        // Admin API paths are a separate security domain from the member
        // account surface: they're gated by the warden_auth cookie (+ API key),
        // not the member session, and the admin panel does not carry a CSRF
        // token. These routers are root-mounted, so without this exemption the
        // member CSRF check would also reject legitimate admin POSTs that fall
        // through the warden router (e.g. /api/admin/analytics/refresh).
        if (req.path.startsWith('/api/admin')) return next();

        const token = (req as any).csrfToken;
        const body = (req.body as Record<string, unknown>) || {};
        const provided = (typeof req.headers['x-csrf-token'] === 'string' && req.headers['x-csrf-token']) ||
            (typeof body._csrf === 'string' && body._csrf);
        if (typeof provided !== 'string' || provided !== token) {
            Logger.warn('CSRF', `Rejected ${req.method} ${req.path} (bad or missing CSRF token).`);
            res.status(403).json({ error: 'Session validation failed. Please reload the page and try again.' });
            return;
        }
    }
    next();
}

/** Read the CSRF token set by csrfMiddleware (for embedding in forms/JS). */
export function csrfTokenFor(req: Request): string {
    return String((req as any).csrfToken || req.cookies?.[CSRF_COOKIE] || '');
}
