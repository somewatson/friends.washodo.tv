import fs from 'fs';
import os from 'os';
import path from 'path';
import { EmailLogRepository, utcDayLabel } from '../src/repositories/emailLogRepository';

let tmpPath: string;
let repo: EmailLogRepository;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `email-log-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    delete process.env.SMTP_HOST; // dev transport (no network)
    repo = new EmailLogRepository();
    await repo.init();
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

const today = utcDayLabel();

describe('EmailLogRepository', () => {
    it('tallies sends per status for a UTC day', () => {
        expect(repo.summaryForDay(today)).toEqual({ sent: 0, failed: 0, dev: 0 });
        repo.logSend({ utcDay: today, kind: 'verification', recipient: 'a@example.com', status: 'sent' });
        repo.logSend({ utcDay: today, kind: 'verification', recipient: 'b@example.com', status: 'sent' });
        repo.logSend({ utcDay: today, kind: 'digest', recipient: 'c@example.com', status: 'sent' });
        repo.logSend({ utcDay: today, kind: 'live_alert', recipient: 'd@example.com', status: 'failed' });
        repo.logSend({ utcDay: today, kind: 'verification', recipient: 'e@example.com', status: 'dev' });
        expect(repo.summaryForDay(today)).toEqual({ sent: 3, failed: 1, dev: 1 });
    });

    it('breaks the day down per kind (excluding dev rows)', () => {
        const byKind = repo.byKindForDay(today);
        expect(byKind).toEqual([
            { kind: 'digest', sent: 1, failed: 0 },
            { kind: 'live_alert', sent: 0, failed: 1 },
            { kind: 'verification', sent: 2, failed: 0 },
        ]);
    });

    it('returns the newest sends first with a bounded limit', () => {
        const recent = repo.recentSends(3);
        expect(recent).toHaveLength(3);
        expect(recent.map((r) => r.recipient)).toEqual(['e@example.com', 'd@example.com', 'c@example.com']);
        expect(recent[0].kind).toBe('verification');   // the dev row, latest
        expect(recent[0].status).toBe('dev');
    });

    it('keeps days independent (other days do not leak in)', () => {
        const otherDay = '2000-01-01';
        repo.logSend({ utcDay: otherDay, kind: 'invite', recipient: 'x@example.com', status: 'sent' });
        expect(repo.summaryForDay(today).sent).toBe(3);
        expect(repo.summaryForDay(otherDay).sent).toBe(1);
    });
});

describe('sendEmail writes a send-log row', () => {
    it('records dev-transport runs through the real code path', async () => {
        jest.resetModules(); // re-evaluate email.service with SMTP_HOST unset
        process.env.SMTP_HOST = '';
        process.env.DATABASE_PATH = tmpPath;
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const emailService = require('../src/services/email.service') as typeof import('../src/services/email.service');
        const before = repo.summaryForDay(today).dev;

        const ok = await emailService.sendEmail({ to: 'friend@example.com', subject: 'Test', html: '<p>hi</p>', kind: 'verification' });
        expect(ok).toBe(true);
        expect(repo.summaryForDay(today).dev).toBe(before + 1);

        // It also logs the email kind so the per-kind card breakdown works.
        const kinds = repo.byKindForDay(today).filter((k) => k.kind === 'verification');
        expect(kinds.length).toBeGreaterThan(0);
    });

    it('never throws when the log write fails', async () => {
        jest.resetModules(); // fresh module so the lazy log repo hits the bogus path
        process.env.SMTP_HOST = '';
        process.env.DATABASE_PATH = '/nonexistent-dir/deep/nope.db';
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const emailService = require('../src/services/email.service') as typeof import('../src/services/email.service');
        // The send still succeeds (dev transport); the log failure is swallowed.
        const ok = await emailService.sendEmail({ to: 'x@example.com', subject: 'T', html: '<p>x</p>' });
        expect(ok).toBe(true);
        process.env.DATABASE_PATH = tmpPath;
    });
});
