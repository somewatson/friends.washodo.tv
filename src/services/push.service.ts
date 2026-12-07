import webpush from 'web-push';
import { Logger } from './logger.service';

export interface PushSubscriptionRow {
    endpoint: string;
    p256dh: string;
    auth: string;
}

export interface PushPayload {
    title: string;
    body: string;
    url: string;
}

/** Thin seam so consumers/tests don't depend on the web-push internals. */
export interface PushGateway {
    readonly isConfigured: boolean;
    readonly publicKey: string;
    /** Sends the payload to every subscription; stale endpoints are dropped. Returns the number delivered. */
    sendToSubscriptions(subs: PushSubscriptionRow[], payload: PushPayload): Promise<number>;
}

/**
 * Web Push (RFC 8030) delivery. VAPID keys come from env; without them the
 * gateway degrades to "not configured" (the UI hides push controls) instead of
 * throwing. Dead subscriptions (404/410) are forgotten via `onStale`.
 */
export class PushService implements PushGateway {
    private configured = false;
    private onStale: (endpoint: string) => void;

    constructor(onStale: (endpoint: string) => void = () => { /* noop */ }) {
        this.onStale = onStale;
        const publicKey = process.env.VAPID_PUBLIC_KEY;
        const privateKey = process.env.VAPID_PRIVATE_KEY;
        if (publicKey && privateKey) {
            webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:no-reply@washodo.tv', publicKey, privateKey);
            this.configured = true;
        } else {
            Logger.warn('PUSH', 'Web Push is not configured (VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY missing).');
        }
    }

    get isConfigured(): boolean {
        return this.configured;
    }

    get publicKey(): string {
        return process.env.VAPID_PUBLIC_KEY || '';
    }

    async sendToSubscriptions(subs: PushSubscriptionRow[], payload: PushPayload): Promise<number> {
        if (!this.configured || !subs?.length) return 0;
        const body = JSON.stringify(payload);
        let delivered = 0;
        for (const sub of subs) {
            try {
                await webpush.sendNotification(
                    { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
                    body,
                    { TTL: 7 * 24 * 3600, urgency: 'high' },
                );
                delivered++;
            } catch (err: any) {
                const code = Number(err?.statusCode || 0);
                if (code === 404 || code === 410) {
                    Logger.info('PUSH', `Dropping stale subscription | Context: ${sub.endpoint}`);
                    this.onStale(sub.endpoint);
                } else if (code === 429) {
                    Logger.warn('PUSH', 'Push rate limit reached; skipping remaining subscriptions this round.');
                    break;
                } else {
                    Logger.debug('PUSH', `Push failed | Context: ${err?.message || String(err)}`);
                }
            }
        }
        return delivered;
    }
}
