import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import cookieParser from 'cookie-parser';
import { MailSettingsRepository } from '../src/repositories/mailSettingsRepository';
import {
    MailSettingsService,
    getMailHost,
    getMailPort,
    getMailUser,
    getMailFrom,
    getMailDailyCap,
    mailIsConfigured,
    ingestMailConfig,
} from '../src/services/mailSettings.service';
import { createWardenRouter } from '../src/routes/warden.routes';

let tmpPath: string;
let repo: MailSettingsRepository;
let service: MailSettingsService;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `mail-settings-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_PORT;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    delete process.env.EMAIL_FROM;
    delete process.env.EMAIL_DAILY_CAP;
    repo = new MailSettingsRepository();
    await repo.init();
    service = new MailSettingsService(repo);
    service.load();
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_PASS;
});

describe('MailSettingsRepository', () => {
    it('starts unconfigured and persists a single row', () => {
        expect(repo.getSettings()).toBeNull();
        const row = repo.saveSettings({
            smtpHost: 'smtp.resend.com', smtpPort: 587, smtpUser: 'resend',
            emailFrom: 'Washodo Friends <no-reply@washodo.tv>', dailyCap: 100,
        });
        expect(row.smtpHost).toBe('smtp.resend.com');
        expect(repo.getSettings()!.id).toBe(1);
        service.load();
    });

    it('clamps falsy port/cap to their defaults', () => {
        const row = repo.saveSettings({
            smtpHost: 'smtp.resend.com', smtpPort: 0, smtpUser: 'resend',
            emailFrom: '', dailyCap: 0,
        });
        expect(row.smtpPort).toBe(587);
        expect(row.dailyCap).toBe(100);
        service.load();
    });
});

describe('config resolution (DB wins, env falls back)', () => {
    it('prefers the DB (live) config over env values', () => {
        process.env.SMTP_HOST = 'env.example.com';
        process.env.EMAIL_FROM = 'Env <env@example.com>';
        ingestMailConfig({ host: 'smtp.resend.com', port: 587, user: 'resend', from: 'DB <db@example.tv>', dailyCap: 250 });
        expect(getMailHost()).toBe('smtp.resend.com');
        expect(getMailPort()).toBe(587);
        expect(getMailUser()).toBe('resend');
        expect(getMailFrom()).toBe('DB <db@example.tv>');
        expect(getMailDailyCap()).toBe(250);
        expect(mailIsConfigured()).toBe(true);
    });

    it('falls back to env, then defaults', () => {
        ingestMailConfig({ host: null, port: null, user: null, from: null, dailyCap: null });
        expect(getMailHost()).toBe('env.example.com');
        expect(getMailPort()).toBe(587);
        expect(getMailUser()).toBe('');
        expect(getMailFrom()).toBe('Env <env@example.com>');
        expect(getMailDailyCap()).toBe(100);
        expect(mailIsConfigured()).toBe(true);
        delete process.env.SMTP_HOST;
        delete process.env.EMAIL_FROM;
        expect(mailIsConfigured()).toBe(false);
    });
});

describe('MailSettingsService', () => {
    it('exposes panel fields and a password pill (secret stays env)', () => {
        process.env.SMTP_PASS = 'secret';
        const model = service.toPageModel();
        expect(model.smtpHost).toBe('smtp.resend.com');
        expect(model.passwordConfigured).toBe(true);
        delete process.env.SMTP_PASS;
        expect(service.toPageModel().passwordConfigured).toBe(false);
    });

    it('save persists and refreshes the live config without a restart', () => {
        service.save({ smtpHost: 'mail.example.org', smtpPort: 465, smtpUser: 'u', emailFrom: 'B <b@c.tv>', dailyCap: 500 });
        expect(service.getHost()).toBe('mail.example.org');
        expect(service.getPort()).toBe(465);
        expect(getMailHost()).toBe('mail.example.org');
        expect(getMailDailyCap()).toBe(500);
        service.save({ smtpHost: '', smtpPort: 587, smtpUser: '', emailFrom: '', dailyCap: 100 });
        service.load();
    });
});

describe('Warden email settings route', () => {
    const withCookie = (r: request.Test) => r.set('Cookie', ['warden_auth=true']);

    function buildApp() {
        const app = express();
        app.use(express.json());
        app.use(cookieParser());
        app.use(createWardenRouter({ stateRepo: {}, twitch: {}, mainApp: { mailSettingsService: service } }));
        return app;
    }

    it('rejects without the warden cookie', async () => {
        const res = await request(buildApp()).post('/api/admin/email/settings')
            .send({ smtpHost: 'smtp.resend.com', smtpPort: 587 });
        expect(res.status).toBe(401);
    });

    it('validates input and persists good settings', async () => {
        const bad = await withCookie(request(buildApp()).post('/api/admin/email/settings'))
            .send({ smtpHost: 'smtp.resend.com', smtpPort: 99999, smtpUser: 'resend', emailFrom: '', dailyCap: 100 });
        expect(bad.status).toBe(400);

        const good = await withCookie(request(buildApp()).post('/api/admin/email/settings'))
            .send({ smtpHost: 'smtp.resend.com', smtpPort: 587, smtpUser: 'resend', emailFrom: 'Washodo Ward <no-reply@washodo.tv>', dailyCap: 100 });
        expect(good.status).toBe(200);
        expect(good.body.ok).toBe(true);
        service.load();
        expect(service.getHost()).toBe('smtp.resend.com');
    });
});

describe('email.service honors the settings', () => {
    it('stays in dev transport when no host is configured anywhere', async () => {
        delete process.env.SMTP_HOST;
        delete process.env.SMTP_PASS;
        // Clear the shared live config — the route test above left it populated.
        ingestMailConfig({ host: null, port: null, user: null, from: null, dailyCap: null });
        expect(mailIsConfigured()).toBe(false);
        jest.resetModules();
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const emailService = require('../src/services/email.service') as typeof import('../src/services/email.service');
        expect(emailService.emailEnabled()).toBe(false);
        const ok = await emailService.sendEmail({ to: 'x@example.com', subject: 'T', html: '<p>x</p>' });
        expect(ok).toBe(true); // dev transport
    });

    it('reports SMTP mode when a host is configured (env as fallback)', async () => {
        process.env.SMTP_HOST = 'smtp.resend.com';
        jest.resetModules();
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const emailService = require('../src/services/email.service') as typeof import('../src/services/email.service');
        expect(emailService.emailEnabled()).toBe(true);
        delete process.env.SMTP_HOST;
    });
});
