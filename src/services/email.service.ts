import * as nodemailer from 'nodemailer';
import { Logger } from './logger.service';
import { emailPixelHtmlFor } from './umami.service';
import { EmailPixelKind } from '../repositories/umamiSettingsRepository';
import { EmailLogRepository, EmailSendStatus, utcDayLabel } from '../repositories/emailLogRepository';
import { getMailHost, getMailPort, getMailUser, getMailFrom, mailIsConfigured } from './mailSettings.service';

export interface MailInput {
    to: string;
    subject: string;
    html: string;
    text?: string;
    /** Email kind → appends the matching Umami tracking pixel (per-kind, panel-managed). */
    kind?: EmailPixelKind;
}

/**
 * Transactional email (verification, password reset, later digests/live alerts).
 *
 * Two modes:
 *  - SMTP configured (host set in Warden → System, or legacy SMTP_HOST): real
 *    send via nodemailer. The transporter is built LAZILY from the panel-managed
 *    settings (secret password stays in `.env`), so a settings save applies
 *    without a restart.
 *  - otherwise: "dev transport" — the message is logged instead of sent so the
 *    account flows work from a laptop/CI without an SMTP server.
 *
 * Failures are logged, never thrown — email is a non-critical side effect.
 */
let transporter: nodemailer.Transporter | null = null;
let transporterKey = '';

/** Build (or rebuild when host/port/user changed) the nodemailer transport. */
function ensureTransporter(): nodemailer.Transporter | null {
    const host = getMailHost();
    if (!host) {
        transporter = null;
        transporterKey = '';
        return null;
    }
    const port = getMailPort();
    const user = getMailUser();
    const key = `${host}|${port}|${user}`;
    if (transporter && transporterKey === key) return transporter;
    transporter = nodemailer.createTransport({
        host,
        port,
        secure: port === 465,
        auth: user
            ? { user, pass: process.env.SMTP_PASS || '' }
            : undefined,
    });
    transporterKey = key;
    return transporter;
}

export function emailEnabled(): boolean {
    return mailIsConfigured();
}

/**
 * Worker for the panel's "test email" button: verifies the transport (SMTP
 * auth) and sends a probe. In dev-transport mode the probe is logged instead —
 * which is itself the honest test, and its link/body appears in the logs.
 */
export async function testEmail(to: string): Promise<{ ok: boolean; mode: 'smtp' | 'dev-transport'; error?: string }> {
    const tr = ensureTransporter();
    if (!tr) {
        await sendEmail({ to: String(to || 'no-reply'), subject: 'Washodo — test email', html: '<p>Test email from the Warden panel — this was logged because SMTP isn\u2019t configured yet.</p>' });
        return { ok: true, mode: 'dev-transport' };
    }
    try {
        await tr.verify();
    } catch (err: any) {
        return { ok: false, mode: 'smtp', error: `SMTP auth failed: ${err?.message || err}` };
    }
    const sent = await sendEmail({ to: String(to || ''), subject: 'Washodo — test email ✅', html: '<p>Outbound email from the Washodo Warden panel is working.</p>' });
    return sent
        ? { ok: true, mode: 'smtp' as const }
        : { ok: false, mode: 'smtp' as const, error: 'sendEmail reported a failure (see the server log).' };
}

export async function sendEmail(input: MailInput): Promise<boolean> {
    const from = getMailFrom();
    // Umami email pixel (if one is mapped+enabled for this kind). Appending is a
    // pure string op — an invalid/missing pixel yields '' and delivery is unaffected.
    const pixel = emailPixelHtmlFor(input.kind);
    const html = pixel ? `${input.html}\n${pixel}` : input.html;
    const tr = ensureTransporter();

    let ok: boolean;
    let status: EmailSendStatus;
    if (!tr) {
        const plain = String(html || '')
            .replace(/<[^>]+>/g, ' ')
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&nbsp;/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        Logger.info('EMAIL', `[dev transport] To: ${input.to} | Subject: ${input.subject}`);
        Logger.info('EMAIL', `[dev transport] ${plain}`);
        ok = true;
        status = 'dev';
    } else {
        try {
            await tr.sendMail({ from, to: input.to, subject: input.subject, html, text: input.text });
            Logger.info('EMAIL', `Sent "${input.subject}" to ${input.to}`);
            ok = true;
            status = 'sent';
        } catch (err: any) {
            Logger.error('EMAIL', `Failed to send to ${input.to} | Context: ${err?.message}`, err);
            ok = false;
            status = 'failed';
        }
    }

    // Write the send log for the Warden budget card — best-effort only, it must
    // never break (or slow down past its own single insert) the actual send.
    await logEmailSend(input, status).catch(() => { /* logging never affects delivery */ });
    return ok;
}

let emailLogRepo: EmailLogRepository | null = null;

async function logEmailSend(input: MailInput, status: EmailSendStatus): Promise<void> {
    try {
        if (!emailLogRepo) {
            emailLogRepo = new EmailLogRepository();
            await emailLogRepo.init();
        }
        emailLogRepo.logSend({
            utcDay: utcDayLabel(),
            kind: input.kind || 'other',
            recipient: String(input.to || ''),
            status,
        });
    } catch (err: any) {
        Logger.warn('EMAIL', `Could not write send log | Context: ${err?.message || err}`);
    }
}

/** Welcome + verification: one warm mail for a brand-new member. */
export function verificationEmailHtml(displayName: string, url: string): string {
    return `
    <div style="background:#121212;color:#e0e0e0;font-family:Inter,Arial,sans-serif;padding:32px;border-radius:12px;max-width:520px;margin:0 auto;">
      <h2 style="color:#a970ff;margin:0 0 12px;">Welcome to Washodo Friends 👋</h2>
      <p>Hi ${escapeHtml(displayName)}, glad you're here. One quick step — confirm this address so alerts can reach you:</p>
      <p style="margin:24px 0;"><a href="${escapeHtml(url)}" style="background:#a970ff;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;">Verify my email</a></p>
      <p style="color:#888;font-size:13px;">Or paste this link: ${escapeHtml(url)}<br>It expires in 24 hours.</p>
      <p style="border-top:1px solid #333;margin-top:22px;padding-top:14px;font-size:13px;color:#bbb;">
        Next up: <b>follow a streamer</b> and turn on browser push from your account page — you'll get a ping the moment they go live. Supporters get featured posts on the feed.
      </p>
    </div>`;
}

export function passwordResetEmailHtml(displayName: string, url: string): string {
    return `
    <div style="background:#121212;color:#e0e0e0;font-family:Inter,Arial,sans-serif;padding:32px;border-radius:12px;max-width:520px;margin:0 auto;">
      <h2 style="color:#38bdf8;margin:0 0 12px;">Reset your password</h2>
      <p>Hi ${escapeHtml(displayName)}, we received a request to reset your password. Tap below to continue:</p>
      <p style="margin:24px 0;"><a href="${escapeHtml(url)}" style="background:#38bdf8;color:#0b1220;text-decoration:none;padding:12px 20px;border-radius:8px;">Reset my password</a></p>
      <p style="color:#888;font-size:13px;">Or paste this link: ${escapeHtml(url)}<br>This link expires in 1 hour. If you didn't ask for this, you can ignore it.</p>
    </div>`;
}

/** Live-alert mail — the email channel's body for followed go-lives/uploads. */
export function liveAlertEmailHtml(event: { channelName: string; title: string; url: string; type: 'twitch_live' | 'youtube_live' }): string {    const platform = event.type === 'twitch_live' ? 'Twitch' : 'YouTube';
    const accent = event.type === 'twitch_live' ? '#a970ff' : '#ff0000';
    const headline = event.type === 'twitch_live' ? `🔴 ${escapeHtml(event.channelName)} is live on Twitch` : `🔴 ${escapeHtml(event.channelName)} is live on YouTube`;
    const body = event.title ? escapeHtml(String(event.title)) : 'They just went live.';
    return `
    <div style="background:#121212;color:#e0e0e0;font-family:Inter,Arial,sans-serif;padding:32px;border-radius:12px;max-width:520px;margin:0 auto;">
      <h2 style="color:${accent};margin:0 0 8px;">${headline}</h2>
      <p style="font-size:15px;">${body}</p>
      <p style="margin:24px 0;"><a href="${escapeHtml(event.url)}" style="background:${accent};color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;">Watch on ${platform}</a></p>
      <p style="color:#888;font-size:12px;">You're getting this because you follow ${escapeHtml(event.channelName)} and have live alerts on.</p>
    </div>`;
}

/** "Notifications are working" test email (from the account page test button). */
export function testEmailHtml(displayName: string): string {
    return `
    <div style="background:#121212;color:#e0e0e0;font-family:Inter,Arial,sans-serif;padding:32px;border-radius:12px;max-width:520px;margin:0 auto;">
      <h2 style="color:#a970ff;margin:0 0 12px;">Test notification ✅</h2>
      <p>Hi ${escapeHtml(displayName || 'friend')}, this is a test email from Washodo Friends. Email alerts are working.</p>
      <p style="color:#888;font-size:12px;">You'll get one like this when a streamer you follow goes live.</p>
    </div>`;
}

/** Invite a one-time website lead to create an account (claim their interest). */
export function inviteEmailHtml(signupUrl: string): string {
    return `
    <div style="background:#121212;color:#e0e0e0;font-family:Inter,Arial,sans-serif;padding:32px;border-radius:12px;max-width:520px;margin:0 auto;">
      <h2 style="color:#38bdf8;margin:0 0 12px;">Come say hi 👋</h2>
      <p>You signed up to be part of the Washodo Friends network — your account is ready:</p>
      <p style="margin:24px 0;"><a href="${escapeHtml(signupUrl)}" style="background:#38bdf8;color:#0b1220;text-decoration:none;padding:12px 20px;border-radius:8px;">Create my account</a></p>
      <p style="color:#888;font-size:13px;">Free to join: follow streamers, get live alerts in your browser or inbox, and post once you pick a supporter tier.</p>
    </div>`;
}

/** The next-day digest of community posts (over-the-limit posts + ZIP of the day). */
export function digestEmailHtml(input: { day: string; displayName: string; posts: Array<{ author: string; body: string; url: string }>; feedUrl: string }): string {
    const items = input.posts.map((p) => `
      <div style="border:1px solid #333;border-radius:10px;padding:12px 14px;margin-bottom:10px;">
        <div style="color:#a970ff;font-weight:700;font-size:13px;margin-bottom:4px;">${escapeHtml(p.author)}</div>
        <div style="font-size:15px;line-height:1.5;">${escapeHtml(p.body)}</div>
        ${p.url ? `<a href="${escapeHtml(p.url)}" style="color:#38bdf8;font-size:13px;">Open link ↗</a>` : ''}
      </div>`).join('\n    ');
    return `
    <div style="background:#121212;color:#e0e0e0;font-family:Inter,Arial,sans-serif;padding:32px;border-radius:12px;max-width:560px;margin:0 auto;">
      <h2 style="color:#38bdf8;margin:0 0 6px;">From the community · ${escapeHtml(input.day)}</h2>
      <p style="color:#bbb;">Hi ${escapeHtml(input.displayName)}, here's what the Washodo community posted yesterday that made it into today's digest.</p>
      <div style="margin:18px 0 6px;">
        ${items}
      </div>
      <p style="margin:20px 0 0;"><a href="${escapeHtml(input.feedUrl)}" style="background:#38bdf8;color:#0b1220;text-decoration:none;padding:12px 20px;border-radius:8px;">Open the full feed</a></p>
      <p style="color:#888;font-size:12px;">Manage email alerts anytime from your account page.</p>
    </div>`;
}

function escapeHtml(value: string): string {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}
