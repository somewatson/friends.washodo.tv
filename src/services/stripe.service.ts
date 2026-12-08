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
}
