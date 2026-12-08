import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { Logger } from '../services/logger.service';

/** Raw row in `users` (password hash and other secrets included). */
export interface UserRow {
    id: number;
    email: string;
    password_hash: string | null;
    display_name: string;
    avatar_url: string | null;
    tier: string;
    tier_expires_at: string | null;
    email_verified: number;
    is_admin: number;
    stripe_customer_id: string | null;
    created_at: string;
    updated_at: string | null;
}

/** Safe-to-serialize account shape (never carries password material). */
export interface PublicUser {
    id: number;
    email: string;
    displayName: string;
    avatarUrl: string;
    tier: string;
    emailVerified: boolean;
    isAdmin: boolean;
    createdAt: string;
}

export type AuthTokenPurpose = 'email_verification' | 'password_reset';

export function toPublicUser(row: UserRow): PublicUser {
    return {
        id: row.id,
        email: row.email,
        displayName: row.display_name,
        avatarUrl: row.avatar_url || '',
        tier: row.tier,
        emailVerified: Number(row.email_verified) === 1,
        isAdmin: Number(row.is_admin) === 1,
        createdAt: row.created_at,
    };
}

/** Opaque high-entropy token (kept in cookies / emailed links). */
export function randomToken(): string {
    return randomBytes(32).toString('base64url');
}

/** SHA-256 of a token — the ONLY thing we ever persist. */
export function hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
}

/**
 * User accounts, sessions and one-time auth tokens. Sessions/tokens are always
 * stored as hashes; the plaintext only lives in the browser cookie or the
 * emailed link. Same inline-schema style as the other repositories.
 */
export class UserRepository {
    private db: DatabaseSync | null = null;
    private dbPath = process.env.DATABASE_PATH || './data/streamers.db';

    async init(): Promise<void> {
        this.db = new DatabaseSync(this.dbPath);
        try {
            this.db.exec('PRAGMA journal_mode = WAL');
            this.db.exec('PRAGMA synchronous = NORMAL');
        } catch (err) {
            Logger.warn('UserRepository', `WAL journal mode unavailable; using default journal mode. | Context: ${(err as Error)?.message}`);
        }
        this.db.exec('PRAGMA busy_timeout = 5000');

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                email TEXT NOT NULL UNIQUE,
                password_hash TEXT,
                display_name TEXT NOT NULL DEFAULT '',
                avatar_url TEXT,
                tier TEXT NOT NULL DEFAULT 'free',
                tier_expires_at TEXT,
                email_verified INTEGER NOT NULL DEFAULT 0,
                is_admin INTEGER NOT NULL DEFAULT 0,
                stripe_customer_id TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT
            )
        `);

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS user_sessions (
                token_hash TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                created_at TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                last_seen_at TEXT,
                user_agent TEXT,
                revoked INTEGER NOT NULL DEFAULT 0
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions (user_id)');

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS auth_tokens (
                token_hash TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                purpose TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                used_at TEXT,
                created_at TEXT NOT NULL
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_auth_tokens_user ON auth_tokens (user_id)');

        // Migration for databases created before stripe_customer_id existed.
        try { this.db.exec('ALTER TABLE users ADD COLUMN stripe_customer_id TEXT'); } catch { /* column already exists */ }

        // Third-party logins (Twitch / Discord / Google). Identity metadata only;
        // provider access tokens are intentionally NOT persisted for now.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS user_oauth_identities (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                provider TEXT NOT NULL,
                provider_user_id TEXT NOT NULL,
                provider_email TEXT,
                display_name TEXT,
                avatar_url TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT,
                UNIQUE (provider, provider_user_id)
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_user_oauth_user ON user_oauth_identities (user_id)');

        // Notification delivery. The email channel row gates live-alert emails;
        // browser push is enabled by the mere presence of push_subscriptions.
        // `mobile_push` rows keep the channel model future-proof for the app.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS notification_channels (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                channel_type TEXT NOT NULL,
                identifier TEXT NOT NULL,
                is_active INTEGER NOT NULL DEFAULT 1,
                verified_at TEXT,
                created_at TEXT NOT NULL,
                UNIQUE (user_id, channel_type, identifier)
            )
        `);
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS push_subscriptions (
                endpoint TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                p256dh TEXT NOT NULL,
                auth TEXT NOT NULL,
                user_agent TEXT,
                created_at TEXT NOT NULL,
                last_active_at TEXT
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions (user_id)');
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS user_follows (
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                streamer_username TEXT NOT NULL,
                notify_twitch INTEGER NOT NULL DEFAULT 1,
                notify_youtube INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL,
                PRIMARY KEY (user_id, streamer_username)
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_user_follows_streamer ON user_follows (streamer_username)');
        // Per-user per-event dedup (mirrors notification_log for targets): a
        // single go-live delivers at most once per user per channel.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS user_notification_log (
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                event_type TEXT NOT NULL,
                event_key TEXT NOT NULL,
                channel_type TEXT NOT NULL,
                sent_at TEXT NOT NULL,
                PRIMARY KEY (user_id, event_type, event_key, channel_type)
            )
        `);
    }

    private requireDb(): DatabaseSync {
        if (!this.db) throw new Error('UserRepository not initialized');
        return this.db;
    }

    private now(): string {
        return new Date().toISOString();
    }

    // ----- users -----------------------------------------------------------------

    async createUser(input: { email: string; passwordHash: string | null; displayName: string }): Promise<UserRow> {
        const db = this.requireDb();
        const created = this.now();
        const res = db.prepare(`
            INSERT INTO users (email, password_hash, display_name, created_at)
            VALUES (?, ?, ?, ?)
        `).run(input.email, input.passwordHash, input.displayName, created);
        const row = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(res.lastInsertRowid)) as UserRow | undefined;
        if (!row) throw new Error('Failed to load created user');
        return row;
    }

    getUserByEmail(email: string): UserRow | undefined {
        const row = this.requireDb().prepare('SELECT * FROM users WHERE email = ?').get(email) as UserRow | undefined;
        return row;
    }

    getUserById(id: number): UserRow | undefined {
        const row = this.requireDb().prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
        return row;
    }

    getPublicUserById(id: number): PublicUser | undefined {
        const row = this.getUserById(id);
        return row ? toPublicUser(row) : undefined;
    }

    /** A user linked to the given Stripe customer id (for webhook lookups). */
    getUserByStripeCustomer(customerId: string): PublicUser | undefined {
        const row = this.requireDb().prepare('SELECT * FROM users WHERE stripe_customer_id = ?').get(String(customerId || '')) as UserRow | undefined;
        return row ? toPublicUser(row) : undefined;
    }

    updateUser(id: number, fields: { displayName?: string; passwordHash?: string; emailVerified?: boolean; avatarUrl?: string | null; tier?: string; tierExpiresAt?: string | null; stripeCustomerId?: string | null }): boolean {
        const db = this.requireDb();
        const sets: string[] = [];
        const params: Array<string | number | null> = [];
        if (fields.displayName !== undefined) { sets.push('display_name = ?'); params.push(fields.displayName); }
        if (fields.passwordHash !== undefined) { sets.push('password_hash = ?'); params.push(fields.passwordHash); }
        if (fields.emailVerified !== undefined) { sets.push('email_verified = ?'); params.push(fields.emailVerified ? 1 : 0); }
        if (fields.avatarUrl !== undefined) { sets.push('avatar_url = ?'); params.push(fields.avatarUrl); }
        if (fields.tier !== undefined) { sets.push('tier = ?'); params.push(fields.tier); }
        if (fields.tierExpiresAt !== undefined) { sets.push('tier_expires_at = ?'); params.push(fields.tierExpiresAt); }
        if (fields.stripeCustomerId !== undefined) { sets.push('stripe_customer_id = ?'); params.push(fields.stripeCustomerId); }
        if (!sets.length) return false;
        sets.push('updated_at = ?');
        params.push(this.now());
        params.push(id);
        const res = db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...params);
        return Number(res.changes) > 0;
    }

    // ----- sessions ----------------------------------------------------------------

    async createSession(userId: number, opts: { userAgent?: string; ttlDays?: number }): Promise<{ token: string; expiresAt: string }> {
        const token = randomToken();
        const ttlDays = opts.ttlDays || Number(process.env.SESSION_TTL_DAYS) || 30;
        const createdAt = this.now();
        const expiresAt = new Date(Date.now() + ttlDays * 24 * 3600 * 1000).toISOString();
        this.requireDb().prepare(`
            INSERT INTO user_sessions (token_hash, user_id, created_at, expires_at, user_agent, revoked)
            VALUES (?, ?, ?, ?, ?, 0)
        `).run(hashToken(token), userId, createdAt, expiresAt, opts.userAgent || null);
        return { token, expiresAt };
    }

    getUserFromSession(tokenHash: string): PublicUser | null {
        const row = this.requireDb().prepare(`
            SELECT u.* FROM user_sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.token_hash = ? AND s.revoked = 0 AND s.expires_at > ?
        `).get(tokenHash, this.now()) as UserRow | undefined;
        return row ? toPublicUser(row) : null;
    }

    deleteSession(tokenHash: string): void {
        this.requireDb().prepare('DELETE FROM user_sessions WHERE token_hash = ?').run(tokenHash);
    }

    /** Remove a user's sessions (all of them, or all but one — e.g. the current one on a password change). */
    deleteUserSessions(userId: number, keepHash?: string): number {
        const keep = keepHash || null;
        const res = keep
            ? this.requireDb().prepare('DELETE FROM user_sessions WHERE user_id = ? AND token_hash != ?').run(userId, keep)
            : this.requireDb().prepare('DELETE FROM user_sessions WHERE user_id = ?').run(userId);
        return Number(res.changes);
    }

    deleteExpiredSessions(): number {
        const res = this.requireDb().prepare('DELETE FROM user_sessions WHERE expires_at < ?').run(this.now());
        return Number(res.changes);
    }

    /** Book-keeping only; reading a session already enforces the expiry. */
    touchSession(tokenHash: string): void {
        try {
            this.requireDb().prepare('UPDATE user_sessions SET last_seen_at = ? WHERE token_hash = ?').run(this.now(), tokenHash);
        } catch { /* non-critical */ }
    }

    // ----- one-time auth tokens ------------------------------------------------------

    async createAuthToken(userId: number, purpose: AuthTokenPurpose, ttlMs: number): Promise<{ token: string; expiresAt: string }> {
        const token = randomToken();
        const expiresAt = new Date(Date.now() + ttlMs).toISOString();
        this.requireDb().prepare(`
            INSERT INTO auth_tokens (token_hash, user_id, purpose, expires_at, created_at)
            VALUES (?, ?, ?, ?, ?)
        `).run(hashToken(token), userId, purpose, expiresAt, this.now());
        return { token, expiresAt };
    }

    /** Returns the user id when the token is valid (existing, right purpose, unexpired, unused). */
    getUserIdByToken(tokenHash: string, purpose: AuthTokenPurpose): number | undefined {
        const row = this.requireDb().prepare(`
            SELECT user_id FROM auth_tokens
            WHERE token_hash = ? AND purpose = ? AND expires_at > ? AND used_at IS NULL
        `).get(tokenHash, purpose, this.now()) as { user_id: number } | undefined;
        return row ? Number(row.user_id) : undefined;
    }

    markTokenUsed(tokenHash: string): boolean {
        const res = this.requireDb().prepare('UPDATE auth_tokens SET used_at = ? WHERE token_hash = ?').run(this.now(), tokenHash);
        return Number(res.changes) > 0;
    }

    deleteExpiredTokens(): number {
        const res = this.requireDb().prepare('DELETE FROM auth_tokens WHERE expires_at < ?').run(this.now());
        return Number(res.changes);
    }

    // ----- third-party identities (OAuth) -------------------------------------------

    /** The user behind a provider identity, if any. */
    findUserByOAuthIdentity(provider: string, providerUserId: string): PublicUser | undefined {
        const row = this.requireDb().prepare(`
            SELECT u.* FROM user_oauth_identities i
            JOIN users u ON u.id = i.user_id
            WHERE i.provider = ? AND i.provider_user_id = ?
        `).get(provider, providerUserId) as UserRow | undefined;
        return row ? toPublicUser(row) : undefined;
    }

    /** Match an account by its linked Twitch login (channel-point grants). */
    getUserByTwitchLogin(login: string): PublicUser | undefined {
        const row = this.requireDb().prepare(`
            SELECT u.* FROM user_oauth_identities i
            JOIN users u ON u.id = i.user_id
            WHERE i.provider = 'twitch' AND lower(i.display_name) = lower(?)
        `).get(String(login || '').trim()) as UserRow | undefined;
        return row ? toPublicUser(row) : undefined;
    }

    /** Idempotent — a repeated callback for the same identity is a no-op. */
    createOAuthIdentity(userId: number, identity: { provider: string; providerUserId: string; providerEmail?: string | null; displayName?: string | null; avatarUrl?: string | null }): boolean {
        const res = this.requireDb().prepare(`
            INSERT OR IGNORE INTO user_oauth_identities
                (user_id, provider, provider_user_id, provider_email, display_name, avatar_url, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
            userId,
            identity.provider,
            identity.providerUserId,
            identity.providerEmail || null,
            identity.displayName || null,
            identity.avatarUrl || null,
            this.now(),
        );
        return Number(res.changes) > 0;
    }

    getOAuthIdentitiesForUser(userId: number): Array<{ provider: string; providerUserId: string; providerEmail: string; displayName: string; avatarUrl: string; createdAt: string }> {
        const rows = this.requireDb().prepare(`
            SELECT provider, provider_user_id, provider_email, display_name, avatar_url, created_at
            FROM user_oauth_identities WHERE user_id = ?
        `).all(userId) as any[];
        return (rows || []).map((r) => ({
            provider: String(r.provider),
            providerUserId: String(r.provider_user_id || ''),
            providerEmail: String(r.provider_email || ''),
            displayName: String(r.display_name || ''),
            avatarUrl: String(r.avatar_url || ''),
            createdAt: String(r.created_at),
        }));
    }

    countOAuthIdentities(userId: number): number {
        const row = this.requireDb().prepare('SELECT COUNT(*) AS c FROM user_oauth_identities WHERE user_id = ?').get(userId) as { c: number };
        return Number(row?.c || 0);
    }

    /** Verified addresses with the email channel active — digest-email recipients. */
    listDigestEmailRecipients(): Array<{ id: number; email: string; displayName: string }> {
        const rows = this.requireDb().prepare(`
            SELECT u.id, u.email, u.display_name
            FROM users u
            WHERE u.email_verified = 1
              AND u.email NOT LIKE '%@oauth.local'
              AND EXISTS (
                  SELECT 1 FROM notification_channels c
                  WHERE c.user_id = u.id AND c.channel_type = 'email' AND c.is_active = 1 AND c.verified_at IS NOT NULL
              )
            ORDER BY u.id
        `).all() as any[];
        return (rows || []).map((r) => ({
            id: Number(r.id),
            email: String(r.email),
            displayName: String(r.display_name || r.email),
        }));
    }

    deleteOAuthIdentity(userId: number, provider: string): boolean {
        const res = this.requireDb().prepare('DELETE FROM user_oauth_identities WHERE user_id = ? AND provider = ?').run(userId, provider);
        return Number(res.changes) > 0;
    }

    /** Warden admin listing: users with identity/session/post counts. */
    listUsersForAdmin(limit = 200): Array<{
        id: number; email: string; displayName: string; tier: string; tierExpiresAt: string | null;
        emailVerified: boolean; isAdmin: boolean; createdAt: string;
        identities: number; activeSessions: number; postCount: number;
    }> {
        const rows = this.requireDb().prepare(`
            SELECT u.id, u.email, u.display_name, u.tier, u.tier_expires_at, u.email_verified, u.is_admin, u.created_at,
                (SELECT COUNT(*) FROM user_oauth_identities i WHERE i.user_id = u.id) AS identities,
                (SELECT COUNT(*) FROM user_sessions s WHERE s.user_id = u.id AND s.expires_at > ?) AS active_sessions,
                (SELECT COUNT(*) FROM posts p WHERE p.user_id = u.id) AS post_count
            FROM users u
            ORDER BY u.id DESC
            LIMIT ?
        `).all(this.now(), Math.min(500, Math.max(1, limit))) as any[];
        return (rows || []).map((r) => ({
            id: Number(r.id),
            email: String(r.email),
            displayName: String(r.display_name || ''),
            tier: String(r.tier || 'free'),
            tierExpiresAt: r.tier_expires_at ? String(r.tier_expires_at) : null,
            emailVerified: Number(r.email_verified) === 1,
            isAdmin: Number(r.is_admin) === 1,
            createdAt: String(r.created_at),
            identities: Number(r.identities || 0),
            activeSessions: Number(r.active_sessions || 0),
            postCount: Number(r.post_count || 0),
        }));
    }

    // ----- notification channels -------------------------------------------------------

    /** Create/refresh the user's email channel (verification sets verified_at). */
    upsertEmailChannel(userId: number, email: string, verified: boolean, active = true): void {
        const now = this.now();
        this.requireDb().prepare(`
            INSERT OR IGNORE INTO notification_channels (user_id, channel_type, identifier, is_active, verified_at, created_at)
            VALUES (?, 'email', ?, ?, ?, ?)
        `).run(userId, email, active ? 1 : 0, verified ? now : null, now);
        if (verified) {
            this.requireDb().prepare(`
                UPDATE notification_channels SET verified_at = ?, is_active = 1 WHERE user_id = ? AND channel_type = 'email'
            `).run(now, userId);
        }
    }

    setEmailChannelActive(userId: number, active: boolean): boolean {
        const res = this.requireDb().prepare(`
            UPDATE notification_channels SET is_active = ? WHERE user_id = ? AND channel_type = 'email'
        `).run(active ? 1 : 0, userId);
        return Number(res.changes) > 0;
    }

    isEmailChannelActive(userId: number): boolean {
        const row = this.requireDb().prepare(`
            SELECT is_active, verified_at FROM notification_channels WHERE user_id = ? AND channel_type = 'email'
        `).get(userId) as { is_active: number; verified_at: string | null } | undefined;
        return Boolean(row && Number(row.is_active) === 1 && row.verified_at);
    }

    addPushSubscription(userId: number, sub: { endpoint: string; p256dh: string; auth: string; userAgent?: string }): boolean {
        const now = this.now();
        this.requireDb().prepare(`
            INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth, user_agent, created_at, last_active_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh,
                auth = excluded.auth, last_active_at = excluded.last_active_at
        `).run(sub.endpoint, userId, sub.p256dh, sub.auth, sub.userAgent || null, now, now);
        return true;
    }

    removePushSubscription(endpoint: string): boolean {
        const res = this.requireDb().prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint);
        return Number(res.changes) > 0;
    }

    getPushSubscriptionsForUser(userId: number): Array<{ endpoint: string; p256dh: string; auth: string }> {
        const rows = this.requireDb().prepare(`
            SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?
        `).all(userId) as any[];
        return (rows || []).map((r) => ({
            endpoint: String(r.endpoint),
            p256dh: String(r.p256dh),
            auth: String(r.auth),
        }));
    }

    countPushSubscriptions(userId: number): number {
        const row = this.requireDb().prepare('SELECT COUNT(*) AS c FROM push_subscriptions WHERE user_id = ?').get(userId) as { c: number };
        return Number(row?.c || 0);
    }

    pruneInactivePushSubscriptions(cutoffDays = 180): number {
        const cutoff = new Date(Date.now() - cutoffDays * 24 * 3600 * 1000).toISOString();
        const res = this.requireDb().prepare('DELETE FROM push_subscriptions WHERE last_active_at < ?').run(cutoff);
        return Number(res.changes);
    }

    // ----- follows ---------------------------------------------------------------------

    addFollow(userId: number, streamer: string, opts?: { notifyTwitch?: boolean; notifyYoutube?: boolean }): boolean {
        const now = this.now();
        const res = this.requireDb().prepare(`
            INSERT OR IGNORE INTO user_follows (user_id, streamer_username, notify_twitch, notify_youtube, created_at)
            VALUES (?, ?, ?, ?, ?)
        `).run(
            userId,
            String(streamer || '').trim().toLowerCase(),
            opts?.notifyTwitch === false ? 0 : 1,
            opts?.notifyYoutube === false ? 0 : 1,
            now,
        );
        return Number(res.changes) > 0;
    }

    removeFollow(userId: number, streamer: string): boolean {
        const res = this.requireDb().prepare('DELETE FROM user_follows WHERE user_id = ? AND streamer_username = ?')
            .run(userId, String(streamer || '').trim().toLowerCase());
        return Number(res.changes) > 0;
    }

    hasFollow(userId: number, streamer: string): boolean {
        const row = this.requireDb().prepare('SELECT 1 AS found FROM user_follows WHERE user_id = ? AND streamer_username = ?')
            .get(userId, String(streamer || '').trim().toLowerCase()) as { found: number } | undefined;
        return Boolean(row);
    }

    getFollowsForUser(userId: number): Array<{ streamer: string; notifyTwitch: boolean; notifyYoutube: boolean; createdAt: string }> {
        const rows = this.requireDb().prepare(`
            SELECT streamer_username, notify_twitch, notify_youtube, created_at FROM user_follows WHERE user_id = ?
        `).all(userId) as any[];
        return (rows || []).map((r) => ({
            streamer: String(r.streamer_username),
            notifyTwitch: Number(r.notify_twitch) === 1,
            notifyYoutube: Number(r.notify_youtube) === 1,
            createdAt: String(r.created_at),
        }));
    }

    /** Every follower of a streamer, for the fan-out loop (lowercased match). */
    getFollowsForStreamer(streamer: string): Array<{ user_id: number; notifyTwitch: boolean; notifyYoutube: boolean }> {
        const rows = this.requireDb().prepare(`
            SELECT user_id, notify_twitch, notify_youtube FROM user_follows WHERE streamer_username = ?
        `).all(String(streamer || '').trim().toLowerCase()) as any[];
        return (rows || []).map((r) => ({
            user_id: Number(r.user_id),
            notifyTwitch: Number(r.notify_twitch) === 1,
            notifyYoutube: Number(r.notify_youtube) === 1,
        }));
    }

    updateFollowFlags(userId: number, streamer: string, flags: { notifyTwitch?: boolean; notifyYoutube?: boolean }): boolean {
        const sets: string[] = [];
        const params: Array<string | number> = [];
        if (flags.notifyTwitch !== undefined) { sets.push('notify_twitch = ?'); params.push(flags.notifyTwitch ? 1 : 0); }
        if (flags.notifyYoutube !== undefined) { sets.push('notify_youtube = ?'); params.push(flags.notifyYoutube ? 1 : 0); }
        if (!sets.length) return false;
        params.push(userId, String(streamer || '').trim().toLowerCase());
        const res = this.requireDb().prepare(`UPDATE user_follows SET ${sets.join(', ')} WHERE user_id = ? AND streamer_username = ?`).run(...params);
        return Number(res.changes) > 0;
    }

    // ----- per-user notification dedup ---------------------------------------------------

    /** Records a delivery. Returns true the FIRST time — later calls dedup to false. */
    recordUserNotification(userId: number, eventType: string, eventKey: string, channelType: string): boolean {
        const res = this.requireDb().prepare(`
            INSERT OR IGNORE INTO user_notification_log (user_id, event_type, event_key, channel_type, sent_at)
            VALUES (?, ?, ?, ?, ?)
        `).run(userId, eventType, eventKey, channelType, this.now());
        return Number(res.changes) > 0;
    }
}
