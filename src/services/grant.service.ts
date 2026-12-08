import { GrantRepository, TIER_RANK, PendingGrantRow, ChannelPointRedemptionRow } from '../repositories/grantRepository';
import { UserRepository, PublicUser } from '../repositories/userRepository';
import { Logger } from './logger.service';

export interface ApplyGrantInput {
    userId: number;
    source: 'ko-fi' | 'channel_points' | 'manual' | 'stripe';
    sourceRef: string;
    tier: string;
    /** Absolute expiry; null = indefinite (manual). Overridden when `days` is set. */
    expiresAt?: string | null;
    days?: number;
}

export interface ApplyGrantResult {
    applied: boolean;
    user: PublicUser;
}

/**
 * The tier-grants engine. Grants live in the tier_grants ledger; users.tier /
 * tier_expires_at are the denormalized "effective tier" recomputed on every
 * grant so quotas (post limits) always reflect reality.
 *
 * Effective tier rules:
 *  - A **manual** Warden grant overrides everything (operator is authoritative);
 *  - otherwise the strongest ACTIVE grant wins (vip > supporter), and the
 *    expiry shown is the earliest among the winning tier.
 *
 * All entry points never throw: they log, apply what they can, and degrade to
 * a pending claim when the account can't be matched yet.
 */
export class GrantService {
    constructor(private grantRepo: GrantRepository, private userRepo: UserRepository) {}

    private now(): string {
        return new Date().toISOString();
    }

    async applyGrant(input: ApplyGrantInput): Promise<ApplyGrantResult> {
        const expiresAt = input.days !== undefined
            ? new Date(Date.now() + input.days * 24 * 3600 * 1000).toISOString()
            : (input.expiresAt ?? null);
        const row = this.grantRepo.applyTierGrant({
            userId: input.userId,
            source: input.source,
            sourceRef: input.sourceRef,
            tier: input.tier,
            expiresAt,
        });
        const user = await this.recomputeEffectiveTier(input.userId);
        return { applied: Boolean(row), user };
    }

    /** Recompute the denormalized tier from the ledger; call after any grant change. */
    async recomputeEffectiveTier(userId: number): Promise<PublicUser> {
        const base = this.userRepo.getPublicUserById(userId);
        if (!base) throw new Error(`Cannot recompute tier for unknown user ${userId}`);
        if (base.isAdmin) return base;

        const grants = this.grantRepo.getActiveGrants(userId, this.now());
        const manual = grants.filter((g) => g.source === 'manual').sort((a, b) => b.granted_at.localeCompare(a.granted_at))[0];

        let tier = 'free';
        let expires: string | null = null;
        if (manual) {
            tier = manual.tier;
            expires = manual.expires_at;
        } else if (grants.length) {
            const winner = grants.sort((a, b) =>
                (TIER_RANK[b.tier] ?? 0) - (TIER_RANK[a.tier] ?? 0) || b.granted_at.localeCompare(a.granted_at)
            )[0];
            tier = winner ? winner.tier : 'free';
            const sameTier = grants.filter((g) => g.tier === tier);
            const indefinite = sameTier.some((g) => !g.expires_at);
            expires = indefinite
                ? null
                : sameTier.map((g) => g.expires_at as string).sort()[0] || null;
        }

        this.userRepo.updateUser(userId, { tier, tierExpiresAt: expires });
        const user = this.userRepo.getPublicUserById(userId) || base;
        return user;
    }

    /** Daily sweep — drop everything that lapsed and fix up any stale denormalized tiers. */
    async revokeExpired(): Promise<number> {
        const ids = this.grantRepo.getUserIdsWithGrants();
        let fixed = 0;
        for (const id of ids) {
            try {
                const user = this.userRepo.getUserById(id);
                if (!user) continue;
                const before = user.tier;
                await this.recomputeEffectiveTier(id);
                const after = this.userRepo.getUserById(id)?.tier;
                if (after && after !== before) fixed++;
            } catch (err: any) {
                Logger.warn('GRANT', `Expiry sweep failed for user ${id} | Context: ${err?.message || err}`);
            }
        }
        if (fixed) Logger.info('GRANT', `Expiry sweep demoted ${fixed} user(s) back to their effective tier.`);
        return fixed;
    }

    // ----- pending claims -----------------------------------------------------------

    async resolvePending(pendingId: number, userId: number): Promise<boolean> {
        const pending = this.grantRepo.getPendingGrants().find((p) => p.id === pendingId);
        if (!pending) return false;
        const result = await this.applyGrant({
            userId,
            source: pending.source,
            sourceRef: pending.source_ref,
            tier: pending.tier || 'supporter',
            days: 30,
        });
        if (result.applied || result.user.tier === pending.tier) {
            this.grantRepo.markPendingGrant(pendingId, 'resolved');
            return true;
        }
        return result.user.tier === pending.tier;
    }

    ignorePending(pendingId: number): boolean {
        return this.grantRepo.markPendingGrant(pendingId, 'ignored');
    }

    /** Expire every live grant the subscription owns (cancel / delete events). */
    markSubscriptionGone(sourceRef: string): number {
        return this.grantRepo.expireGrantByRef('stripe', sourceRef);
    }

    /** Revoke a single grant (Warden ledger) and recompute the affected tier. */
    async revokeGrant(grantId: number): Promise<{ ok: boolean; error?: string }> {
        const grant = this.grantRepo.getGrantById(grantId);
        if (!grant) return { ok: false, error: 'Grant not found.' };
        this.grantRepo.expireGrant(grant.id);
        await this.recomputeEffectiveTier(grant.user_id);
        Logger.info('GRANT', `Revoked ${grant.source} grant for user ${grant.user_id} (was ${grant.tier}).`);
        return { ok: true };
    }

    // ----- Ko-fi webhooks ------------------------------------------------------------

    /**
     * Handle a Ko-fi payment webhook. Returns a machine-readable outcome so the
     * route can 200 regardless (Ko-fi retries non-2xx aggressively).
     */
    async handleKoFiWebhook(payload: Record<string, unknown>): Promise<{ accepted: boolean; reason?: string }> {
        const type = String(payload.type || '');
        const email = String(payload.email || '').trim().toLowerCase();
        const tierName = String(payload.tier_name || payload.tier || '').trim();
        const isSubscription = type === 'Subscription' || Number(payload.is_subscription_payment) === 1;

        if (!email) return { accepted: false, reason: 'no email in payload' };
        if (!isSubscription && type !== 'Shop Order') {
            // Donations / commissions etc. don't grant tiers.
            return { accepted: false, reason: `unsupported type: ${type}` };
        }

        // Identifier mapping → tier (+ optional fixed lifetime for shop items).
        let tier = 'supporter';
        let days: number | null = null;
        const needle = String(tierName || '').toLowerCase();
        for (const mapping of this.grantRepo.listKoFiRewards()) {
            if (mapping.is_active && String(mapping.ko_fi_identifier).toLowerCase() === needle) {
                tier = mapping.tier;
                days = mapping.days;
                break;
            }
        }
        if (!days && !isSubscription) days = 30;

        const user = this.userRepo.getUserByEmail(email);
        if (!user) {
            this.grantRepo.addPendingGrant({
                source: 'ko-fi',
                sourceRef: `ko-fi:${isSubscription ? 'sub' : 'shop'}:${email}:${String(payload.timestamp || this.now())}`,
                email,
                tier,
                payload: JSON.stringify(payload).slice(0, 2000),
            });
            return { accepted: true, reason: 'pending (no account with that email yet)' };
        }

        // Subscriptions use a STABLE ref per subscriber so renewals extend it;
        // shop orders are keyed per product so a repeat purchase extends too.
        const sourceRef = isSubscription
            ? `ko-fi:sub:${email}`
            : `ko-fi:shop:${email}:${tierName || 'item'}`;
        await this.applyGrant({
            userId: user.id,
            source: 'ko-fi',
            sourceRef,
            tier,
            days: days ?? 30,
        });
        Logger.info('GRANT', `Ko-fi ${isSubscription ? 'subscription' : 'shop order'} → ${tier} for ${email}.`);
        return { accepted: true };
    }

    // ----- Twitch channel points --------------------------------------------------------

    /** Process redemptions captured by the chat-runner; called on a fast cron. */
    async processChannelPointRedemptions(): Promise<number> {
        const pending = this.grantRepo.getUnprocessedRedemptions(25);
        let handled = 0;
        for (const redemption of pending) {
            try {
                await this.handleRedemption(redemption);
                handled++;
            } catch (err: any) {
                Logger.warn('GRANT', `Redemption ${redemption.msg_id} failed | Context: ${err?.message || err}`);
            } finally {
                this.grantRepo.markRedemptionProcessed(redemption.id);
            }
        }
        return handled;
    }

    private async handleRedemption(redemption: ChannelPointRedemptionRow): Promise<void> {
        // Find the reward config: exact reward id first, then a title match.
        let tier = 'supporter';
        let days = 30;
        for (const cfg of this.grantRepo.listChannelPointRewards()) {
            if (!cfg.is_active) continue;
            const idMatch = cfg.reward_id && redemption.reward_id && cfg.reward_id === redemption.reward_id;
            const titleMatch = cfg.reward_title && redemption.reward_title &&
                String(cfg.reward_title).toLowerCase() === String(redemption.reward_title).toLowerCase();
            if (idMatch || titleMatch) {
                tier = cfg.tier;
                days = cfg.days;
                break;
            }
        }

        if (!redemption.username) {
            this.grantRepo.addPendingGrant({ source: 'channel_points', sourceRef: `cp:${redemption.msg_id}`, tier, payload: JSON.stringify(redemption).slice(0, 2000) });
            return;
        }
        const user = this.userRepo.getUserByTwitchLogin(redemption.username);
        if (!user) {
            this.grantRepo.addPendingGrant({
                source: 'channel_points',
                sourceRef: `cp:${redemption.msg_id}`,
                twitchUsername: redemption.username,
                tier,
            });
            return;
        }
        await this.applyGrant({
            userId: user.id,
            source: 'channel_points',
            sourceRef: `cp:${redemption.msg_id}`,
            tier,
            days,
        });
        Logger.info('GRANT', `Channel point redemption → ${tier} (${days}d) for @${redemption.username}.`);
    }
}
