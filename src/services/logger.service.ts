import pino from 'pino';
import { getEnvPrefix } from '../utils/env';

const isProd = process.env.APP_ENV === 'production';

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
        {
            target: 'pino/file',
            level: 'debug',
            options: { 
                destination: './logs/app.log', 
                mkdir: true 
            }
        }
    ]
});

const pinoLogger = pino({
    level: process.env.LOG_LEVEL || 'info',
}, transport);



export class Logger {
    static init() {
        // No longer needs the repo for DB logging
    }

    static info(type: string, message: string) {
        const prefix = isProd ? '' : `[${getEnvPrefix()}] `;
        pinoLogger.info({ type }, `${prefix}${message}`);
    }

    static warn(type: string, message: string) {
        const prefix = isProd ? '' : `[${getEnvPrefix()}] `;
        pinoLogger.warn({ type }, `${prefix}${message}`);
    }

    static error(type: string, message: string, err?: any) {
        const prefix = isProd ? '' : `[${getEnvPrefix()}] `;
        pinoLogger.error({ type, err }, `${prefix}${message}`);
    }

    static debug(type: string, message: string) {
        const prefix = isProd ? '' : `[${getEnvPrefix()}] `;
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
