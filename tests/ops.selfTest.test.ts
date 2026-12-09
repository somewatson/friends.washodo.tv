import { testEmail } from '../src/services/email.service';
import { StripeService } from '../src/services/stripe.service';

describe('setup self-tests (Warden "test" buttons)', () => {
    const saved = { smtp: process.env.SMTP_HOST, stripe: process.env.STRIPE_SECRET_KEY, supporter: process.env.STRIPE_PRICE_SUPPORTER, vip: process.env.STRIPE_PRICE_VIP, webhook: process.env.STRIPE_WEBHOOK_SECRET };

    afterEach(() => {
        const restore = (k: string, v: string | undefined) => {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        };
        restore('SMTP_HOST', saved.smtp);
        restore('STRIPE_SECRET_KEY', saved.stripe);
        restore('STRIPE_PRICE_SUPPORTER', saved.supporter);
        restore('STRIPE_PRICE_VIP', saved.vip);
        restore('STRIPE_WEBHOOK_SECRET', saved.webhook);
    });

    it('email test reports dev-transport mode when SMTP is unset', async () => {
        delete process.env.SMTP_HOST;
        const result = await testEmail('test@example.com');
        expect(result.mode).toBe('dev-transport');
        expect(result.ok).toBe(true); // the log is the delivery; no throw
    });

    it('stripe self-test reports every missing piece when unconfigured', async () => {
        delete process.env.STRIPE_SECRET_KEY;
        delete process.env.STRIPE_PRICE_SUPPORTER;
        delete process.env.STRIPE_PRICE_VIP;
        delete process.env.STRIPE_WEBHOOK_SECRET;
        const service = new StripeService();
        const result = await service.selfTest();
        expect(result.ok).toBe(false);
        expect(result.checks[0]).toEqual({ name: 'secret', ok: false, detail: 'STRIPE_SECRET_KEY not set' });
    });
});
