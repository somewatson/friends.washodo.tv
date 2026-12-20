import { DatabaseSync } from 'node:sqlite';
import { Logger } from '../services/logger.service';

/**
 * Streamer Tools ownership: which site user is confirmed to BE a tracked
 * streamer, and the pending self-claims awaiting a Warden verdict.
 *
 * - streamer_claims: a signed-in user's request to be recognised as the owner
 *   of a tracked channel. Status transitions pending → approved | denied by a
 *   Warden operator. A denied claim can be re-submitted later.
 * - streamer_verifications: the source of truth for tools access. One row per
 *   (username, user_id) — a single user may own several pages (N-page owner).
 *
 * The strongest proof is identity: the claimant's Twitch OAuth
 * `provider_user_id` (the OIDC `sub` == Twitch numeric user id) is compared
 * against the streamer's real Twitch user id (resolved from the username via
 * the Twitch API). The panel shows a ✓ match so the verdict is near-mechanical.
 *
 * Same inline-schema style as the other repositories; FK to users(id) matches
 * UserRepository's schema (same DATABASE_PATH).
 */
export type ClaimStatus = 'pending' | 'approved' | 'denied';

export interface StreamerClaimRow {
    id: number;
    username: string;
    userId: number;
    status: ClaimStatus;
    createdAt: string;
    resolvedAt: string | null;
    resolvedBy: string | null;
}

export interface StreamerVerificationRow {
    username: string;
    userId: number;
    verifiedBy: string;
    verifiedAt: string;
}

export class StreamerAccessRepository {
    private db: DatabaseSync | null = null;
    private dbPath = process.env.DATABASE_PATH || './data/streamers.db';

    async init(): Promise<void> {
        this.db = new DatabaseSync(this.dbPath);
        try {
            this.db.exec('PRAGMA journal_mode = WAL');
            this.db.exec('PRAGMA synchronous = NORMAL');
        } catch (err) {
            Logger.warn('StreamerAccessRepository', `WAL journal mode unavailable; using default journal mode. | Context: ${(err as Error)?.message}`);
        }
        this.db.exec('PRAGMA busy_timeout = 5000');

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS streamer_claims (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                status TEXT NOT NULL DEFAULT 'pending',
                created_at TEXT NOT NULL,
                resolved_at TEXT,
                resolved_by TEXT
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_streamer_claims_user ON streamer_claims (user_id)');
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_streamer_claims_username ON streamer_claims (username, status)');

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS streamer_verifications (
                username TEXT NOT NULL,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                verified_by TEXT NOT NULL,
                verified_at TEXT NOT NULL,
                PRIMARY KEY (username, user_id)
            )
        `);
    }

    private requireDb(): DatabaseSync {
        if (!this.db) throw new Error('StreamerAccessRepository not initialized');
        return this.db;
    }

    private now(): string {
        return new Date().toISOString();
    }

    // ----- claims ---------------------------------------------------------

    /** One active pending claim per (user, streamer) — duplicates are rejected. */
    createClaim(username: string, userId: number): { ok: boolean; error?: string; claim?: StreamerClaimRow } {
        const db = this.requireDb();
        const name = String(username || '').trim().toLowerCase().replace(/^#/, '');
        if (!name) return { ok: false, error: 'A streamer username is required.' };
        const existing = db.prepare(
            "SELECT id FROM streamer_claims WHERE username = ? AND user_id = ? AND status = 'pending'"
        ).get(name, userId) as { id: number } | undefined;
        if (existing) return { ok: false, error: 'You already have a pending claim for this page.' };
        const verified = db.prepare(
            'SELECT 1 FROM streamer_verifications WHERE username = ? AND user_id = ?'
        ).get(name, userId);
        if (verified) return { ok: false, error: 'You are already the confirmed owner of this page.' };
        const res = db.prepare(
            "INSERT INTO streamer_claims (username, user_id, status, created_at) VALUES (?, ?, 'pending', ?)"
        ).run(name, userId, this.now());
        const row = db.prepare('SELECT * FROM streamer_claims WHERE id = ?').get(Number(res.lastInsertRowid)) as StreamerClaimRow | undefined;
        return row ? { ok: true, claim: row } : { ok: false, error: 'Could not record the claim.' };
    }

    getClaimsForStreamer(username: string): Array<StreamerClaimRow> {
        if (!this.db) return [];
        const name = String(username || '').toLowerCase().replace(/^#/, '');
        const rows = this.db.prepare(
            'SELECT * FROM streamer_claims WHERE username = ? ORDER BY created_at DESC'
        ).all(name) as Array<Record<string, any>>;
        return (rows || []).map((r) => this.mapClaim(r));
    }

    getClaimsForUser(userId: number): Array<StreamerClaimRow> {
        if (!this.db) return [];
        const rows = this.db.prepare(
            'SELECT * FROM streamer_claims WHERE user_id = ? ORDER BY created_at DESC'
        ).all(userId) as Array<Record<string, any>>;
        return (rows || []).map((r) => this.mapClaim(r));
    }

    getClaimsForExport(): Array<Record<string, any>> {
        if (!this.db) return [];
        return this.db.prepare('SELECT * FROM streamer_claims ORDER BY id').all() as Array<Record<string, any>>;
    }

    /** Mark a claim denied (a denied claim may be re-submitted later). */
    denyClaim(id: number, by: string): boolean {
        if (!this.db) return false;
        const res = this.db.prepare(
            "UPDATE streamer_claims SET status = 'denied', resolved_at = ?, resolved_by = ? WHERE id = ? AND status = 'pending'"
        ).run(this.now(), String(by || ''), id);
        return Number((res as any)?.changes) > 0;
    }

    // ----- verifications ----------------------------------------------------

    /** Grant tools access: upsert the verification and approve open claims. */
    verify(username: string, userId: number, by: string): boolean {
        const db = this.requireDb();
        const name = String(username || '').trim().toLowerCase().replace(/^#/, '');
        db.prepare(
            'INSERT OR REPLACE INTO streamer_verifications (username, user_id, verified_by, verified_at) VALUES (?, ?, ?, ?)'
        ).run(name, userId, String(by || ''), this.now());
        db.prepare(
            "UPDATE streamer_claims SET status = 'approved', resolved_at = ?, resolved_by = ? WHERE username = ? AND user_id = ? AND status = 'pending'"
        ).run(this.now(), String(by || ''), name, userId);
        return true;
    }

    isVerified(userId: number, username: string): boolean {
        if (!this.db) return false;
        const row = this.db.prepare(
            'SELECT 1 FROM streamer_verifications WHERE user_id = ? AND username = ?'
        ).get(userId, String(username || '').toLowerCase().replace(/^#/, ''));
        return Boolean(row);
    }

    getVerificationsForUser(userId: number): Array<StreamerVerificationRow> {
        if (!this.db) return [];
        const rows = this.db.prepare(
            'SELECT * FROM streamer_verifications WHERE user_id = ? ORDER BY verified_at DESC'
        ).all(userId) as Array<Record<string, any>>;
        return (rows || []).map((r) => this.mapVerification(r));
    }

    getVerificationsForStreamer(username: string): Array<StreamerVerificationRow> {
        if (!this.db) return [];
        const rows = this.db.prepare(
            'SELECT * FROM streamer_verifications WHERE username = ? ORDER BY verified_at DESC'
        ).all(String(username || '').toLowerCase().replace(/^#/, '')) as Array<Record<string, any>>;
        return (rows || []).map((r) => this.mapVerification(r));
    }

    getVerificationsForExport(): Array<Record<string, any>> {
        if (!this.db) return [];
        return this.db.prepare('SELECT * FROM streamer_verifications ORDER BY username, user_id').all() as Array<Record<string, any>>;
    }

    /** All verification rows (the /warden/users summary). */
    listAllVerifications(): Array<StreamerVerificationRow> {
        if (!this.db) return [];
        const rows = this.db.prepare('SELECT * FROM streamer_verifications ORDER BY username, user_id').all() as Array<Record<string, any>>;
        return (rows || []).map((r) => this.mapVerification(r));
    }

    /** Owner usernames for a signed-in user (multi-page owners included). */
    getUsernamesForUser(userId: number): string[] {
        return this.getVerificationsForUser(userId).map((v) => v.username);
    }

    private mapClaim(r: Record<string, any>): StreamerClaimRow {
        return {
            id: Number(r.id),
            username: String(r.username || ''),
            userId: Number(r.user_id),
            status: (['pending', 'approved', 'denied'].includes(String(r.status)) ? String(r.status) : 'pending') as ClaimStatus,
            createdAt: String(r.created_at || ''),
            resolvedAt: r.resolved_at ? String(r.resolved_at) : null,
            resolvedBy: r.resolved_by ? String(r.resolved_by) : null,
        };
    }

    private mapVerification(r: Record<string, any>): StreamerVerificationRow {
        return {
            username: String(r.username || ''),
            userId: Number(r.user_id),
            verifiedBy: String(r.verified_by || ''),
            verifiedAt: String(r.verified_at || ''),
        };
    }
}
