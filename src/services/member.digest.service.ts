import { PostRepository, utcDay } from '../repositories/postRepository';
import { UserRepository } from '../repositories/userRepository';
import { digestEmailHtml, sendEmail } from './email.service';
import { getEnvPrefix } from '../utils/env';
import { Logger } from './logger.service';

export interface DigestRunResult {
    /** The UTC day the digest was published for (posts with digest_date = day). */
    day: string;
    postsCount: number;
    recipients: number;
    /** True when there was at least one post to publish. */
    published: boolean;
}

/**
 * The member digest — the next-day roll-up of community posts that exceeded
 * the tier's daily feature limit (they were queued with the next UTC day as
 * their digest_date).
 *
 * The "From the community" section on /feed is DERIVED from the queued rows
 * (digest_date = today), so it always reflects the current day even if the
 * cron was disabled or the server was asleep at 00:05. The cron's real job is
 * the email digest: one mail to every verified, email-opted-in account, plus
 * the run log for the Warden panel. Never throws; isolated from everything else.
 */
export class MemberDigestService {
    constructor(private postRepo: PostRepository, private userRepo: UserRepository) {}

    getSettings() {
        return this.postRepo.getMemberDigestSettings();
    }

    async runFor(date?: Date | string): Promise<DigestRunResult> {
        const day = utcDay(date);
        try {
            const posts = this.postRepo.getDigestPostsForDate(day);
            const recipients = this.userRepo.listDigestEmailRecipients();

            let emailed = 0;
            if (posts.length) {
                const prefix = getEnvPrefix();
                const feedUrl = (process.env.BASE_URL || 'http://localhost:3000') + '/feed';
                for (const recipient of recipients) {
                    try {
                        const ok = await sendEmail({
                            to: recipient.email,
                            subject: `${prefix}From the community — ${day}`,
                            html: digestEmailHtml({
                                day,
                                displayName: recipient.displayName,
                                posts,
                                feedUrl,
                            }),
                            kind: 'digest',
                        });
                        if (ok) emailed++;
                    } catch (err: any) {
                        Logger.warn('MEMBER_DIGEST', `Digest mail failed for ${recipient.email} | Context: ${err?.message || err}`);
                        // Never let one recipient's mail block the audience.
                        continue;
                    }
                }
            }

            this.postRepo.setMemberDigestLastRun();
            this.postRepo.recordMemberDigestRun({ digestDate: day, postsCount: posts.length, recipients: emailed });
            Logger.info('MEMBER_DIGEST', `Ran digest for ${day}: ${posts.length} post(s), ${emailed} recipient(s).`);
            return { day, postsCount: posts.length, recipients: emailed, published: posts.length > 0 };
        } catch (err: any) {
            Logger.error('MEMBER_DIGEST', `Digest run failed | Context: ${err?.message || err}`, err);
            return { day, postsCount: 0, recipients: 0, published: false };
        }
    }
}
