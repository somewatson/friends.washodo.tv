import axios from 'axios';
import { Logger } from './logger.service';

/**
 * Umami analytics configuration + server-side event tracking.
 *
 * The browser tracker (script.js) and the server-side /api/send endpoint must
 * use the same website ID. Read it once here and share it with the view layer
 * so the two can never drift apart. The browser script URL is configurable via
 * UMAMI_SCRIPT_URL and defaults to the tracker co-located with the endpoint.
 */
export const UMAMI_WEBSITE_ID =
    process.env.UMAMI_WEBSITE_ID || 'cf5643bb-9645-4789-b5fd-a03e9944cf75';

export const UMAMI_ENDPOINT =
    process.env.UMAMI_ENDPOINT || 'https://beancounter.somewatson.com/api/send';

export const UMAMI_SCRIPT_URL =
    process.env.UMAMI_SCRIPT_URL || 'https://beancounter.somewatson.com/script.js';

export interface UmamiEventOptions {
    /** Page path the event is attributed to in the dashboard. */
    url?: string;
    /** Page title the event is attributed to in the dashboard. */
    title?: string;
}

export class UmamiAnalytics {
    /**
     * Fire-and-forget server-side event tracking. Never awaited by callers;
     * failures are swallowed here so a slow/unreachable Umami host can never
     * affect the request path. Events are attributed to an honest page context
     * (defaults to /bot-activity behind the scenes) rather than faking a
     * browser pageview under /admin.
     */
    static async trackEvent(eventName: string, eventData: Record<string, any> = {}, opts: UmamiEventOptions = {}) {
        try {
            await axios.post(UMAMI_ENDPOINT, {
                payload: {
                    hostname: 'friends.washodo.tv',
                    language: 'en-US',
                    referrer: '',
                    screen: '1920x1080',
                    title: opts.title ?? 'Washodo Ward',
                    url: opts.url ?? '/bot-activity',
                    website: UMAMI_WEBSITE_ID,
                    name: eventName,
                    data: eventData,
                },
                type: 'event',
            }, {
                // Bounded lifetime so tracking can never hang the caller.
                timeout: 10000,
                headers: {
                    'User-Agent': 'WashodoWard-Backend/1.0',
                },
            });
        } catch (error) {
            Logger.error('Umami', `Failed to track event "${eventName}":`, error);
        }
    }
}
