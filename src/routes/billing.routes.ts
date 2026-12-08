import { Router, Request, Response, raw } from 'express';
import { StripeGateway } from '../services/stripe.service';
import { GrantService } from '../services/grant.service';
import { UserRepository } from '../repositories/userRepository';
import { csrfMiddleware, requireUserApi } from '../services/auth.middleware';
import { Logger } from '../services/logger.service';

const SUPPORTED_TIERS = ['supporter', 'vip'];

/**
 * On-site subscriptions via Stripe: Checkout + customer portal + webhooks.
 * Requires STRIPE_SECRET_KEY; the endpoints 503 and the UI hides the buttons
 * when billing isn't configured.
 */
export function createBillingRouter(deps: { stripe: StripeGateway; grants: GrantService; userRepo: UserRepository }): Router {
    const { stripe, grants, userRepo } = deps;
    const router = Router();

    const baseUrl = () => process.env.BASE_URL || 'http://localhost:3000';

    router.use(csrfMiddleware);

    router.post('/api/billing/checkout', requireUserApi, async (req: Request, res: Response) => {
        if (!stripe.isConfigured) return res.status(503).json({ error: 'Billing is not enabled on this instance.' });
        const user = (req as any).user;
        const tier = String((req.body || {}).tier || 'supporter');
        if (!SUPPORTED_TIERS.includes(tier)) return res.status(400).json({ error: 'Unknown tier.' });
        const url = await stripe.createSubscriptionCheckout({
            userId: user.id,
            email: user.email,
            tier,
            successUrl: `${baseUrl()}/account?billing=1`,
            cancelUrl: `${baseUrl()}/account`,
        });
        if (!url) return res.status(503).json({ error: 'Billing could not start. The price may not be configured.' });
        res.json({ ok: true, url });
    });

    router.post('/api/billing/portal', requireUserApi, async (req: Request, res: Response) => {
        if (!stripe.isConfigured) return res.status(503).json({ error: 'Billing is not enabled on this instance.' });
        const row = userRepo.getUserById((req as any).user.id);
        if (!row?.stripe_customer_id) return res.status(400).json({ error: 'No billing account on file yet.' });
        const url = await stripe.createPortalSession(row.stripe_customer_id, `${baseUrl()}/account`);
        if (!url) return res.status(503).json({ error: 'Billing portal is unavailable right now.' });
        res.json({ ok: true, url });
    });

    // Stripe verifies webhooks with a raw-body signature, so this route parses
    // the body itself instead of relying on the global express.json().
    router.post('/api/stripe/webhook', raw({ type: 'application/json' }), async (req: Request, res: Response) => {
        const sig = req.headers['stripe-signature'];
        if (!stripe.isConfigured || typeof sig !== 'string') {
            return res.status(400).json({ error: 'Missing/wrong webhook setup.' });
        }
        let event: Record<string, any>;
        try {
            event = await stripe.handleWebhookEvent(req.body as Buffer, sig);
        } catch (err: any) {
            Logger.warn('STRIPE', `Webhook signature rejected | Context: ${err?.message || err}`);
            return res.status(400).json({ error: 'Invalid signature.' });
        }
        try {
            await handleStripeEvent(event, grants, userRepo);
            return res.json({ received: true });
        } catch (err: any) {
            Logger.error('STRIPE', `Webhook handling failed | Context: ${err?.message || err}`, err);
            return res.status(500).json({ error: 'Webhook handling failed.' });
        }
    });

    return router;
}

/** Map Stripe events onto the grants ledger (defensive: never trust shapes). */
async function handleStripeEvent(event: Record<string, any>, grants: GrantService, userRepo: UserRepository): Promise<void> {
    const type = String(event?.type || '');
    const data = event?.data?.object || {};

    if (type === 'checkout.session.completed') {
        const userId = Number(data?.metadata?.userId);
        const tier = String(data?.metadata?.tier || 'supporter');
        const customer = String(data?.customer || '');
        const subscription = String(data?.subscription || data?.id || '');
        if (!Number.isFinite(userId) || !SUPPORTED_TIERS.includes(tier)) {
            Logger.warn('STRIPE', `Checkout completed without a valid userId/tier | Context: ${type}`);
            return;
        }
        if (customer) userRepo.updateUser(userId, { stripeCustomerId: customer });
        await grants.applyGrant({ userId, source: 'stripe', sourceRef: `stripe:${subscription}`, tier, days: 30 });
        Logger.info('GRANT', `Stripe checkout → ${tier} for user ${userId}.`);
        return;
    }

    if (type === 'invoice.payment_succeeded') {
        // Renewal → extend the subscription's grant by a month.
        const customer = String(data?.customer || '');
        const subscription = String(data?.subscription || '');
        if (customer && subscription) {
            const row = userRepo.getUserByStripeCustomer(customer);
            if (row) {
                await grants.applyGrant({ userId: row.id, source: 'stripe', sourceRef: `stripe:${subscription}`, tier: row.tier === 'vip' ? 'vip' : 'supporter', days: 30 });
            }
        }
        return;
    }

    if (type === 'customer.subscription.deleted') {
        const subscription = String(data?.id || '');
        const row = data?.customer ? userRepo.getUserByStripeCustomer(String(data.customer)) : undefined;
        grants.markSubscriptionGone(`stripe:${subscription}`);
        if (row) await grants.recomputeEffectiveTier(row.id);
        return;
    }
}
