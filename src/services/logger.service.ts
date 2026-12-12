import pino from 'pino';
import fs from 'fs';
import path from 'path';
import { getEnvPrefix } from '../utils/env';

const isProd = process.env.APP_ENV === 'production';

// Log directory can be overridden (e.g. LOG_DIR=/app/data/logs). If the
// directory can't be created/written (e.g. non-root containers where /app is
// root-owned), fall back to stdout-only logging instead of letting the pino
// file transport crash the process with an unhandled 'error' event.
const logDir = process.env.LOG_DIR || './logs';
let fileLoggingEnabled = false;
try {
    fs.mkdirSync(logDir, { recursive: true });
    fs.accessSync(logDir, fs.constants.W_OK);
    fileLoggingEnabled = true;
} catch (err) {
    console.warn(`[Logger] Disabling file logging: cannot write to "${logDir}" (${(err as Error).message})`);
}

const transport = pino.transport({
    targets: [
        {
            target: 'pino-pretty',
            level: 'debug',
            options: {
                colorize: true,
                translateTime: 'SYS:standard',
                ignore: 'pid,hostname',
            }
        },
        ...(fileLoggingEnabled
            ? [{
                target: 'pino/file',
                level: 'debug',
                options: {
                    destination: path.join(logDir, 'app.log'),
                    mkdir: true
                }
            }]
            : []),
    ]
});

// Never let a transport failure (disk I/O, permissions) take the process down.
(transport as any).on('error', (err: any) => {
    console.error(`[Logger] Log transport error: ${err?.message || err}`);
});

const pinoLogger = pino({
    level: process.env.LOG_LEVEL || 'info',
}, transport);

// In-memory log history so the admin panel can show recent logs without
// reading files (containers log to stdout; there is no guaranteed file).
const LOG_HISTORY_LIMIT = 500;
const logHistory: Array<{ timestamp: string, type: string, level: string, message: string }> = [];

function record(level: string, type: string, message: string) {
    logHistory.push({ timestamp: new Date().toISOString(), type, level, message });
    if (logHistory.length > LOG_HISTORY_LIMIT) logHistory.shift();
}

/**
 * Optional sink for ERROR-level lines (used by the long-running runner
 * processes so their errors also reach the Mattermost errors channel).
 * Hooked once per process via forwardErrorsTo(); never awaited, must not throw.
 */
let errorForward: ((type: string, message: string) => void) | null = null;



export class Logger {
    static init() {
        // No longer needs the repo for DB logging
    }

    static getLogs(type?: string, limit = 200): Array<{ timestamp: string, type: string, level: string, message: string }> {
        const filtered = type ? logHistory.filter(l => l.type === type) : logHistory.slice();
        return filtered.slice(-limit).reverse();
    }

    static info(type: string, message: string) {
        const prefix = isProd ? '' : `[${getEnvPrefix()}] `;
        record('INFO', type, `${prefix}${message}`);
        pinoLogger.info({ type }, `${prefix}${message}`);
    }

    static warn(type: string, message: string) {
        const prefix = isProd ? '' : `[${getEnvPrefix()}] `;
        record('WARN', type, `${prefix}${message}`);
        pinoLogger.warn({ type }, `${prefix}${message}`);
    }

    static error(type: string, message: string, err?: any) {
        const prefix = isProd ? '' : `[${getEnvPrefix()}] `;
        record('ERROR', type, `${prefix}${message}`);
        pinoLogger.error({ type, err }, `${prefix}${message}`);
        try { if (errorForward) errorForward(type, message); } catch { /* never let the sink break logging */ }
    }

    /** Route every ERROR-level line to a sink as well (runner processes). */
    static forwardErrorsTo(fn: (type: string, message: string) => void): void {
        errorForward = fn;
    }

    static debug(type: string, message: string) {
        const prefix = isProd ? '' : `[${getEnvPrefix()}] `;
        record('DEBUG', type, `${prefix}${message}`);
        pinoLogger.debug({ type }, `${prefix}${message}`);
    }

    // Compatibility layer for the old log() method
    static async log(type: string, message: string, level: 'INFO' | 'WARN' | 'ERROR' = 'INFO') {
        switch (level) {
            case 'INFO': this.info(type, message); break;
            case 'WARN': this.warn(type, message); break;
            case 'ERROR': this.error(type, message); break;
        }
    }
}
