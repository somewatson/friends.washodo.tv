import Stripe from 'stripe';
import { Logger } from './logger.service';

export interface StripeGateway {
    readonly isConfigured: boolean;
    /** Returns the Checkout Session URL (or null when unconfigured/failed). */
    createSubscriptionCheckout(input: { userId: number; email: string; tier: string; successUrl: string; cancelUrl: string }): Promise<string | null>;
    /** Customer portal URL for managing the subscription. */
    createPortalSession(customerId: string, returnUrl: string): Promise<string | null>;
    /** Verifies + decodes a webhook payload. Throws when the signature is bad. */
    handleWebhookEvent(rawBody: string | Buffer, signature: string): Promise<Record<string, any>>;
}

/**
 * Stripe for on-site subscriptions (supporter / vip). Degrades to
 * "not configured" when STRIPE_SECRET_KEY is absent — the checkout/portal
 * endpoints then 503 and the account page hides the buttons.
 */
export class StripeService implements StripeGateway {
    private stripe: Stripe | null = null;

    constructor() {
        const key = process.env.STRIPE_SECRET_KEY;
        if (!key) {
            Logger.warn('STRIPE', 'Stripe is not configured (STRIPE_SECRET_KEY missing).');
            return;
        }
        try {
            this.stripe = new Stripe(key, {} as Stripe.StripeConfig);
        } catch (err: any) {
            Logger.warn('STRIPE', `Stripe init failed: ${err?.message || err}`);
            this.stripe = null;
        }
    }

    get isConfigured(): boolean {
        return this.stripe !== null;
    }

    private priceFor(tier: string): string {
        return tier === 'vip' ? process.env.STRIPE_PRICE_VIP || '' : process.env.STRIPE_PRICE_SUPPORTER || '';
    }

    async createSubscriptionCheckout(input: { userId: number; email: string; tier: string; successUrl: string; cancelUrl: string }): Promise<string | null> {
        if (!this.stripe) return null;
        const price = this.priceFor(input.tier);
        if (!price) {
            Logger.warn('STRIPE', `No Stripe price configured for tier '${input.tier}'.`);
            return null;
        }
        try {
            const session = await this.stripe.checkout.sessions.create({
                mode: 'subscription',
                customer_email: input.email,
                line_items: [{ price, quantity: 1 }],
                metadata: { tier: input.tier, userId: String(input.userId) },
                success_url: input.successUrl,
                cancel_url: input.cancelUrl,
            });
            return session.url || null;
        } catch (err: any) {
            Logger.error('STRIPE', `Checkout session failed | Context: ${err?.message || err}`, err);
            return null;
        }
    }

    async createPortalSession(customerId: string, returnUrl: string): Promise<string | null> {
        if (!this.stripe) return null;
        try {
            const session = await this.stripe.billingPortal.sessions.create({ customer: customerId, return_url: returnUrl });
            return session.url || null;
        } catch (err: any) {
            Logger.error('STRIPE', `Portal session failed | Context: ${err?.message || err}`, err);
            return null;
        }
    }

    async handleWebhookEvent(rawBody: string | Buffer, signature: string): Promise<Record<string, any>> {
        if (!this.stripe) throw new Error('Stripe not configured');
        const secret = process.env.STRIPE_WEBHOOK_SECRET;
        if (!secret) throw new Error('STRIPE_WEBHOOK_SECRET is not configured');
        const event = this.stripe.webhooks.constructEvent(rawBody, signature, secret);
        return event as unknown as Record<string, any>;
    }

    /**
     * Self-test for the panel: confirms the secret is usable and the price ids
     * resolve. Never exposes the secret itself.
     */
    async selfTest(): Promise<{ ok: boolean; checks: Array<{ name: string; ok: boolean; detail?: string }> }> {
        const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
        if (!this.stripe) {
            return { ok: false, checks: [{ name: 'secret', ok: false, detail: 'STRIPE_SECRET_KEY not set' }] };
        }
        checks.push({ name: 'secret', ok: true, detail: 'STRIPE_SECRET_KEY set + client built' });
        try {
            await this.stripe.balance.retrieve();
            checks.push({ name: 'api', ok: true, detail: 'balance endpoint reachable (credentials valid)' });
        } catch (err: any) {
            checks.push({ name: 'api', ok: false, detail: `API call failed: ${err?.message || err}` });
        }
        for (const [label, price] of [['supporter', process.env.STRIPE_PRICE_SUPPORTER || ''], ['vip', process.env.STRIPE_PRICE_VIP || '']] as const) {
            if (!price) { checks.push({ name: `price:${label}`, ok: false, detail: `${label.toUpperCase()} price id not set` }); continue; }
            try {
                await this.stripe.prices.retrieve(price);
                checks.push({ name: `price:${label}`, ok: true });
            } catch (err: any) {
                checks.push({ name: `price:${label}`, ok: false, detail: `could not load price: ${err?.message || err}` });
            }
        }
        checks.push(process.env.STRIPE_WEBHOOK_SECRET
            ? { name: 'webhook', ok: true }
            : { name: 'webhook', ok: false, detail: "STRIPE_WEBHOOK_SECRET not set (subscription events won't be trusted)" });
        return { ok: checks.every((c) => c.ok), checks };
    }
}
