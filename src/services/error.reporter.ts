import { Logger } from './logger.service';
import { MattermostNotifier } from './mattermost.notifier';
import { getEnvPrefix } from '../utils/env';
import { mmAttachments, mmColor } from '../utils/mattermostAttachments';

/**
 * Central, throttled error surfacing.
 *
 * The app has no process-level handlers today; there are three feed points:
 *  1. the error middleware in server.ts (HTTP 4xx/5xx)
 *  2. the boot hook for uncaughtException / unhandledRejection
 *  3. explicit report() calls from catch blocks in the chat-intelligence path
 *
 * Everything lands in the 'errors' action channel (our choice, admin-assigned)
 * as one compact, env-prefixed line — throttled per error signature and capped
 * per window so a storm can never blank a channel. Reporting is fire-and-forget:
 * it must never block the request path that produced the error.
 */

interface ReportOptions {
    /** Throttle key; defaults to component + message prefix. */
    key?: string;
    /** Min interval between two identical reports (default 60s). */
    gapMs?: number;
}

export class ErrorReporter {
    static instance: ErrorReporter | null = null;

    private lastSentAt = new Map<string, number>();
    private sentThisWindow = 0;
    private windowStartedAt = Date.now();
    private readonly maxPerWindow = 30;
    private readonly windowMs = 10 * 60 * 1000;

    private constructor(private notifier: MattermostNotifier, private defaultGapMs = 60_000) {
        ErrorReporter.instance = this;
    }

    static init(notifier: MattermostNotifier, defaultGapMs = 60_000): ErrorReporter {
        if (!ErrorReporter.instance) ErrorReporter.instance = new ErrorReporter(notifier, defaultGapMs);
        return ErrorReporter.instance;
    }

    static report(component: string, message: string, opts?: ReportOptions): void {
        const self = ErrorReporter.instance;
        if (!self) { Logger.debug('ErrorReporter', `(no reporter installed) ${component}: ${message}`); return; }
        self.submit(component, message, opts);
    }

    /** Wire the two process-level handlers (call once from boot). */
    installProcessHooks(): void {
        process.on('uncaughtException', (err) => {
            Logger.error('process', `Uncaught exception: ${err?.message || err}`);
            this.submit('process', `uncaughtException: ${err?.message || String(err)}`, { key: 'uncaughtException' });
        });
        process.on('unhandledRejection', (reason) => {
            const message = reason instanceof Error ? reason.message : String(reason);
            Logger.error('process', `Unhandled rejection: ${message}`);
            this.submit('process', `unhandledRejection: ${message}`, { key: 'unhandledRejection' });
        });
    }

    private submit(component: string, message: string, opts?: ReportOptions): void {
        const text = String(message || '(no message)').slice(0, 300);
        const key = opts?.key || `${component}:${text.slice(0, 80)}`;
        const gapMs = opts?.gapMs || this.defaultGapMs;

        const now = Date.now();
        if (now - this.windowStartedAt > this.windowMs) {
            this.windowStartedAt = now;
            this.sentThisWindow = 0;
        }
        if (this.sentThisWindow >= this.maxPerWindow) {
            Logger.debug('ErrorReporter', `Error alert window full (${this.maxPerWindow}); dropping "${key}".`);
            return;
        }
        const last = this.lastSentAt.get(key) || 0;
        if (now - last < (gapMs || 60_000)) {
            Logger.debug('ErrorReporter', `Error alert throttled: ${key}`);
            return;
        }
        this.lastSentAt.set(key, now);
        if (this.lastSentAt.size > 500) this.lastSentAt.clear();
        this.sentThisWindow += 1;

        const line = `${getEnvPrefix()}⚠️ [${component}] ${text}`;
        this.notifier.postToAction('errors', line, mmAttachments({
            color: mmColor('red'),
            title: `Error: ${component}`,
            text,
        })).catch((err: any) => {
            Logger.debug('ErrorReporter', `Error alert post failed | Context: ${err?.message || err}`);
        });
    }
}
