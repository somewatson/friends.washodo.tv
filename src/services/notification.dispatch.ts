import { Logger } from './logger.service';
import { UserRepository } from '../repositories/userRepository';
import { PushGateway, PushPayload } from './push.service';
import { sendEmail, liveAlertEmailHtml } from './email.service';
import { getEnvPrefix } from '../utils/env';

export type NotifyEventType = 'twitch_live' | 'youtube_live';

export interface NotifyEvent {
    type: NotifyEventType;
    /** Lowercased tracked-entity login the followers matched on. */
    streamerUsername: string;
    /** Stable per-event id (Twitch stream id / YouTube video id) for dedup. */
    eventKey: string;
    channelName: string;
    title: string;
    url: string;
}

/**
 * Fan-out of live alerts to the users who follow the streamer.
 *
 *  - push (browser) to every active subscription — one dedup row per user;
 *  - email to verified addresses with the email channel enabled.
 *
 * Isolated by design: dispatch() never throws; each delivery is individually
 * deduped in user_notification_log so a repeated poll can't double-send.
 */
export class NotificationDispatch {
    constructor(private userRepo: UserRepository, private push: PushGateway) {}

    async dispatch(event: NotifyEvent): Promise<number> {
        try {
            const followers = this.userRepo.getFollowsForStreamer(event.streamerUsername);
            if (!followers?.length) return 0;

            const flagKey = event.type === 'twitch_live' ? 'notifyTwitch' : 'notifyYoutube';
            const prefix = getEnvPrefix();
            const payload: PushPayload = {
                title: `${prefix}${event.channelName} is live`,
                body: event.title ? String(event.title).slice(0, 120) : 'Tap to watch now.',
                url: event.url,
            };

            let delivered = 0;
            for (const follow of followers) {
                try {
                    if (!follow[flagKey]) continue;
                    const user = this.userRepo.getPublicUserById(follow.user_id);
                    if (!user) continue;

                    // Browser push — one delivery per user (dedup keyed to the event).
                    const subs = this.userRepo.getPushSubscriptionsForUser(user.id);
                    if (subs.length && this.userRepo.recordUserNotification(user.id, event.type, event.eventKey, 'browser_push')) {
                        delivered += await this.push.sendToSubscriptions(subs, payload);
                    }

                    // Email — only to verified addresses that opted in.
                    if (user.emailVerified && this.userRepo.isEmailChannelActive(user.id) &&
                        this.userRepo.recordUserNotification(user.id, event.type, event.eventKey, 'email')) {
                        const sent = await sendEmail({
                            to: user.email,
                            subject: `${prefix}${event.channelName} is live`,
                            html: liveAlertEmailHtml(event),
                            kind: 'live_alert',
                        });
                        if (sent) delivered++;
                    }
                } catch (err: any) {
                    // One failing delivery must never sink the rest of the fan-out.
                    Logger.warn('NOTIFY_USERS', `Delivery failed for user ${follow.user_id} on ${event.type} | Context: ${err?.message || err}`);
                }
            }
            if (delivered > 0) {
                Logger.info('NOTIFY_USERS', `Fanned out ${event.type} for ${event.streamerUsername} to ${delivered} delivery(ies).`);
            }
            return delivered;
        } catch (err: any) {
            Logger.error('NOTIFY_USERS', `Dispatch failed | Context: ${err?.message || err}`, err);
            return 0;
        }
    }
}
