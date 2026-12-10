import { DatabaseSync } from 'node:sqlite';
import { Logger } from '../services/logger.service';

export type GrantSource = 'ko-fi' | 'channel_points' | 'manual' | 'stripe';

export interface TierGrantRow {
    id: number;
    user_id: number;
    source: GrantSource;
    source_ref: string;
    tier: string;
    granted_at: string;
    expires_at: string | null;
}

export interface PendingGrantRow {
    id: number;
    source: GrantSource;
    source_ref: string;
    payload_json: string | null;
    email: string | null;
    twitch_username: string | null;
    tier: string;
    status: 'pending' | 'resolved' | 'ignored';
    created_at: string;
}

export interface ChannelPointRedemptionRow {
    id: number;
    msg_id: string;
    channel: string | null;
    user_id: string | null;
    username: string | null;
    reward_id: string | null;
    reward_title: string | null;
    redeemed_at: string;
    processed: number;
}

/** A Ko-fi webhook fan-out target (staging/dev copies), managed on Warden → System. */
export interface KoFiForwardRow {
    id: number;
    label: string;
    url: string;
    /** Verification token sent TO this target — never shared with other targets. */
    token: string;
    is_active: boolean;
    created_at: string;
}

/** Tier ranking for computing the effective tier (higher = stronger). */
export const TIER_RANK: Record<string, number> = { free: 0, supporter: 1, vip: 2 };

export class GrantRepository {
    private db: DatabaseSync | null = null;
    private dbPath = process.env.DATABASE_PATH || './data/streamers.db';

    async init(): Promise<void> {
        this.db = new DatabaseSync(this.dbPath);
        try {
            this.db.exec('PRAGMA journal_mode = WAL');
            this.db.exec('PRAGMA synchronous = NORMAL');
        } catch (err) {
            Logger.warn('GrantRepository', `WAL journal mode unavailable; using default. | Context: ${(err as Error)?.message}`);
        }
        this.db.exec('PRAGMA busy_timeout = 5000');

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS tier_grants (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                source TEXT NOT NULL,
                source_ref TEXT NOT NULL,
                tier TEXT NOT NULL,
                granted_at TEXT NOT NULL,
                expires_at TEXT,
                UNIQUE (source, source_ref)
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_tier_grants_user ON tier_grants (user_id)');

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS ko_fi_rewards (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ko_fi_identifier TEXT NOT NULL,
                tier TEXT NOT NULL DEFAULT 'supporter',
                days INTEGER,
                is_active INTEGER NOT NULL DEFAULT 1
            )
        `);
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS channel_point_rewards (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                reward_title TEXT,
                reward_id TEXT UNIQUE,
                tier TEXT NOT NULL DEFAULT 'supporter',
                days INTEGER NOT NULL DEFAULT 30,
                is_active INTEGER NOT NULL DEFAULT 1
            )
        `);
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS channel_point_redemptions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                msg_id TEXT NOT NULL UNIQUE,
                channel TEXT,
                user_id TEXT,
                username TEXT,
                reward_id TEXT,
                reward_title TEXT,
                redeemed_at TEXT NOT NULL,
                processed INTEGER NOT NULL DEFAULT 0
            )
        `);
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS pending_grants (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                source TEXT NOT NULL,
                source_ref TEXT NOT NULL,
                payload_json TEXT,
                email TEXT,
                twitch_username TEXT,
                tier TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending',
                created_at TEXT NOT NULL,
                UNIQUE (source, source_ref)
            )
        `);
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS ko_fi_forwards (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                label TEXT NOT NULL,
                url TEXT NOT NULL,
                token TEXT NOT NULL,
                is_active INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_ko_fi_forwards_active ON ko_fi_forwards (is_active)');
    }

    private requireDb(): DatabaseSync {
        if (!this.db) throw new Error('GrantRepository not initialized');
        return this.db;
    }

    private now(): string {
        return new Date().toISOString();
    }

    // ----- tier grants ----------------------------------------------------------

    /**
     * Apply (or renew) a grant. Idempotent per (source, source_ref): a renewal
     * with the same key UPSERTs — extending the expiry for subscriptions.
     * Returns the TierGrantRow or null when it already existed identically.
     */
    applyTierGrant(input: { userId: number; source: GrantSource; sourceRef: string; tier: string; expiresAt: string | null }): TierGrantRow | null {
        const db = this.requireDb();
        const existing = db.prepare('SELECT * FROM tier_grants WHERE source = ? AND source_ref = ?')
            .get(input.source, input.sourceRef) as TierGrantRow | undefined;
        if (existing) {
            // Renewal: only extend when the new expiry is later (or indefinite).
            const newExpiry = input.expiresAt ? new Date(input.expiresAt).getTime() : Infinity;
            const oldExpiry = existing.expires_at ? new Date(existing.expires_at).getTime() : -Infinity;
            if (newExpiry > oldExpiry || !input.expiresAt && existing.expires_at) {
                db.prepare('UPDATE tier_grants SET expires_at = ?, tier = ?, user_id = ?, granted_at = ? WHERE id = ?')
                    .run(input.expiresAt || null, input.tier, input.userId, this.now(), existing.id);
            }
            return existing;
        }
        const res = db.prepare(`
            INSERT INTO tier_grants (user_id, source, source_ref, tier, granted_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?)
        `).run(input.userId, input.source, input.sourceRef, input.tier, this.now(), input.expiresAt);
        const row = db.prepare('SELECT * FROM tier_grants WHERE id = ?').get(Number(res.lastInsertRowid)) as TierGrantRow | undefined;
        return row || null;
    }

    /** All grants for a user (ledger view, newest first). */
    getGrantsForUser(userId: number, limit = 50): TierGrantRow[] {
        const rows = this.requireDb().prepare('SELECT * FROM tier_grants WHERE user_id = ? ORDER BY id DESC LIMIT ?')
            .all(userId, Math.min(200, Math.max(1, limit))) as any[];
        return (rows || []).map((r) => this.grantRow(r));
    }

    /** The grants involved in the effective-tier computation (active, non-expired). */
    getActiveGrants(userId: number, now = this.now()): TierGrantRow[] {
        const rows = this.requireDb().prepare(`
            SELECT * FROM tier_grants
            WHERE user_id = ? AND (expires_at IS NULL OR expires_at > ?)
            ORDER BY granted_at DESC
        `).all(userId, now) as any[];
        return (rows || []).map((r) => this.grantRow(r));
    }

    /** All users that currently have any grant (for the daily expiry sweep). */
    getUserIdsWithGrants(): number[] {
        const rows = this.requireDb().prepare('SELECT DISTINCT user_id FROM tier_grants').all() as any[];
        return (rows || []).map((r) => Number(r.user_id)).filter((v) => Number.isFinite(v));
    }

    /** Force a grant to expired (subscription deletion / manual revoke). */
    expireGrant(id: number): boolean {
        const res = this.requireDb().prepare('UPDATE tier_grants SET expires_at = ? WHERE id = ?').run(this.now(), id);
        return Number(res.changes) > 0;
    }

    getGrantById(id: number): TierGrantRow | undefined {
        const row = this.requireDb().prepare('SELECT * FROM tier_grants WHERE id = ?').get(id) as any;
        return row ? this.grantRow(row) : undefined;
    }

    /** Warden ledger: recent grants joined with the account (for the users page). */
    listGrantsWithUsers(limit = 50): Array<{
        id: number; user_id: number; email: string; displayName: string;
        source: string; tier: string; granted_at: string; expires_at: string | null;
    }> {
        const rows = this.requireDb().prepare(`
            SELECT g.id, g.user_id, g.source, g.tier, g.granted_at, g.expires_at,
                   COALESCE(u.email, '') AS email, COALESCE(u.display_name, '') AS display_name
            FROM tier_grants g
            LEFT JOIN users u ON u.id = g.user_id
            ORDER BY g.id DESC
            LIMIT ?
        `).all(Math.min(500, Math.max(1, limit))) as any[];
        return (rows || []).map((r) => ({
            id: Number(r.id),
            user_id: Number(r.user_id),
            email: String(r.email || ''),
            displayName: String(r.display_name || ''),
            source: String(r.source),
            tier: String(r.tier),
            granted_at: String(r.granted_at),
            expires_at: r.expires_at ? String(r.expires_at) : null,
        }));
    }

    /** Expire every non-expired grant with a source_ref (e.g. a cancelled Stripe subscription). */
    expireGrantByRef(source: string, sourceRef: string): number {
        const res = this.requireDb().prepare('UPDATE tier_grants SET expires_at = ? WHERE source = ? AND source_ref = ? AND (expires_at IS NULL OR expires_at > ?)')
            .run(this.now(), source, sourceRef, this.now());
        return Number(res.changes);
    }

    private grantRow(r: any): TierGrantRow {
        return {
            id: Number(r.id),
            user_id: Number(r.user_id),
            source: String(r.source) as GrantSource,
            source_ref: String(r.source_ref),
            tier: String(r.tier),
            granted_at: String(r.granted_at),
            expires_at: r.expires_at ? String(r.expires_at) : null,
        };
    }

    // ----- configured rewards ---------------------------------------------------------

    listKoFiRewards(): Array<{ id: number; ko_fi_identifier: string; tier: string; days: number | null; is_active: boolean }> {
        const rows = this.requireDb().prepare('SELECT * FROM ko_fi_rewards ORDER BY id').all() as any[];
        return (rows || []).map((r) => ({ id: Number(r.id), ko_fi_identifier: String(r.ko_fi_identifier), tier: String(r.tier), days: r.days != null ? Number(r.days) : null, is_active: Number(r.is_active) === 1 }));
    }

    listChannelPointRewards(): Array<{ id: number; reward_title: string; reward_id: string; tier: string; days: number; is_active: boolean }> {
        const rows = this.requireDb().prepare('SELECT * FROM channel_point_rewards ORDER BY id').all() as any[];
        return (rows || []).map((r) => ({ id: Number(r.id), reward_title: String(r.reward_title || ''), reward_id: String(r.reward_id || ''), tier: String(r.tier), days: Number(r.days) || 30, is_active: Number(r.is_active) === 1 }));
    }

    addKoFiReward(input: { identifier: string; tier: string; days: number | null }): boolean {
        const res = this.requireDb().prepare('INSERT OR IGNORE INTO ko_fi_rewards (ko_fi_identifier, tier, days, is_active) VALUES (?, ?, ?, 1)')
            .run(input.identifier, input.tier, input.days);
        return Number(res.changes) > 0;
    }

    addChannelPointReward(input: { title: string; rewardId: string; tier: string; days: number }): boolean {
        const res = this.requireDb().prepare('INSERT OR IGNORE INTO channel_point_rewards (reward_title, reward_id, tier, days, is_active) VALUES (?, ?, ?, ?, 1)')
            .run(input.title || null, input.rewardId || null, input.tier, input.days);
        return Number(res.changes) > 0;
    }

    // ----- Ko-fi webhook forwarding targets (staging / dev copies) --------------------

    listKoFiForwards(): KoFiForwardRow[] {
        const rows = this.requireDb().prepare('SELECT * FROM ko_fi_forwards ORDER BY id').all() as any[];
        return (rows || []).map((r) => this.koFiForwardRow(r));
    }

    getActiveKoFiForwards(): KoFiForwardRow[] {
        const rows = this.requireDb().prepare('SELECT * FROM ko_fi_forwards WHERE is_active = 1 ORDER BY id').all() as any[];
        return (rows || []).map((r) => this.koFiForwardRow(r));
    }

    addKoFiForward(input: { label: string; url: string; token: string }): KoFiForwardRow | null {
        const res = this.requireDb().prepare('INSERT INTO ko_fi_forwards (label, url, token, is_active, created_at) VALUES (?, ?, ?, 1, ?)')
            .run(input.label, input.url, input.token, this.now());
        return this.getKoFiForwardById(Number(res.lastInsertRowid));
    }

    getKoFiForwardById(id: number): KoFiForwardRow | null {
        const row = this.requireDb().prepare('SELECT * FROM ko_fi_forwards WHERE id = ?').get(id) as any;
        return row ? this.koFiForwardRow(row) : null;
    }

    setKoFiForwardActive(id: number, active: boolean): boolean {
        const res = this.requireDb().prepare('UPDATE ko_fi_forwards SET is_active = ? WHERE id = ?').run(active ? 1 : 0, id);
        return Number(res.changes) > 0;
    }

    deleteKoFiForward(id: number): boolean {
        const res = this.requireDb().prepare('DELETE FROM ko_fi_forwards WHERE id = ?').run(id);
        return Number(res.changes) > 0;
    }

    private koFiForwardRow(r: any): KoFiForwardRow {
        return {
            id: Number(r.id),
            label: String(r.label),
            url: String(r.url),
            token: String(r.token || ''),
            is_active: Number(r.is_active) === 1,
            created_at: String(r.created_at),
        };
    }

    // ----- channel point redemptions (written by the chat-runner) -----------------------

    /** Idempotent by the IRC notice id — repeated/duplicated notices never double-insert. */
    insertChannelPointRedemption(input: { msgId: string; channel?: string | null; userId?: string | null; username?: string | null; rewardId?: string | null; rewardTitle?: string | null; redeemedAt: string }): boolean {
        const res = this.requireDb().prepare(`
            INSERT OR IGNORE INTO channel_point_redemptions (msg_id, channel, user_id, username, reward_id, reward_title, redeemed_at, processed)
            VALUES (?, ?, ?, ?, ?, ?, ?, 0)
        `).run(
            input.msgId,
            input.channel || null,
            input.userId || null,
            input.username || null,
            input.rewardId || null,
            input.rewardTitle || null,
            input.redeemedAt,
        );
        return Number(res.changes) > 0;
    }

    /** Oldest unprocessed redemptions, oldest first (bounded so one bad run can't wedge the queue). */
    getUnprocessedRedemptions(limit = 25): ChannelPointRedemptionRow[] {
        const rows = this.requireDb().prepare('SELECT * FROM channel_point_redemptions WHERE processed = 0 ORDER BY id ASC LIMIT ?')
            .all(Math.min(100, Math.max(1, limit))) as any[];
        return (rows || []).map((r) => ({
            id: Number(r.id),
            msg_id: String(r.msg_id),
            channel: r.channel ? String(r.channel) : null,
            user_id: r.user_id ? String(r.user_id) : null,
            username: r.username ? String(r.username) : null,
            reward_id: r.reward_id ? String(r.reward_id) : null,
            reward_title: r.reward_title ? String(r.reward_title) : null,
            redeemed_at: String(r.redeemed_at),
            processed: Number(r.processed) || 0,
        }));
    }

    markRedemptionProcessed(id: number): void {
        this.requireDb().prepare('UPDATE channel_point_redemptions SET processed = 1 WHERE id = ?').run(id);
    }

    // ----- pending claims ------------------------------------------------------------

    addPendingGrant(input: { source: GrantSource; sourceRef: string; email?: string | null; twitchUsername?: string | null; tier: string; payload?: string | null }): boolean {
        const res = this.requireDb().prepare(`
            INSERT OR IGNORE INTO pending_grants (source, source_ref, payload_json, email, twitch_username, tier, status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
        `).run(
            input.source,
            input.sourceRef,
            input.payload || null,
            input.email || null,
            input.twitchUsername || null,
            input.tier,
            this.now(),
        );
        return Number(res.changes) > 0;
    }

    getPendingGrants(): PendingGrantRow[] {
        const rows = this.requireDb().prepare("SELECT * FROM pending_grants WHERE status = 'pending' ORDER BY id ASC").all() as any[];
        return (rows || []).map((r) => ({
            id: Number(r.id),
            source: String(r.source) as GrantSource,
            source_ref: String(r.source_ref),
            payload_json: r.payload_json ? String(r.payload_json) : null,
            email: r.email ? String(r.email) : null,
            twitch_username: r.twitch_username ? String(r.twitch_username) : null,
            tier: String(r.tier),
            status: String(r.status) === 'resolved' ? 'resolved' : String(r.status) === 'ignored' ? 'ignored' : 'pending',
            created_at: String(r.created_at),
        }));
    }

    markPendingGrant(id: number, status: 'resolved' | 'ignored'): boolean {
        const res = this.requireDb().prepare('UPDATE pending_grants SET status = ? WHERE id = ? AND status = \'pending\'').run(status, id);
        return Number(res.changes) > 0;
    }
}
