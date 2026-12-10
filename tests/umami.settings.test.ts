import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import cookieParser from 'cookie-parser';
import axios from 'axios';
import { DatabaseSync } from 'node:sqlite';
import { UmamiSettingsRepository } from '../src/repositories/umamiSettingsRepository';
import {
    UmamiSettingsService,
    UmamiAdminClient,
    UmamiApiError,
    emailPixelHtmlFor,
    ingestUmamiConfig,
} from '../src/services/umami.service';
import { createUmamiRouter } from '../src/routes/umami.routes';
import { createWardenRouter } from '../src/routes/warden.routes';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

let tmpPath: string;
let repo: UmamiSettingsRepository;
let service: UmamiSettingsService;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `umami-settings-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    delete process.env.UMAMI_API_KEY; // deterministic: the "not configured" state
    repo = new UmamiSettingsRepository();
    await repo.init();
    service = new UmamiSettingsService(repo);
    service.load();
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    delete process.env.UMAMI_API_KEY;
});

describe('UmamiSettingsRepository', () => {
    it('starts unconfigured and persists a single settings row', () => {
        expect(repo.getSettings()).toBeNull();
        const row = repo.saveSettings({ baseUrl: 'https://umami.example.com', websiteId: 'ws-1', enabled: true });
        expect(row.baseUrl).toBe('https://umami.example.com');
        expect(row.enabled).toBe(true);
        expect(repo.getSettings()!.id).toBe(1);
        service.load();
    });

    it('keeps the pixel map across connection edits', () => {
        repo.setEmailPixel('digest', { id: 'px1', slug: 'abc123', name: 'digest-pixel' });
        const row = repo.saveSettings({ baseUrl: 'https://umami.example.com', websiteId: 'ws-1', enabled: false });
        expect(row.emailPixels.digest).toEqual({ id: 'px1', slug: 'abc123', name: 'digest-pixel' });
        service.load();
    });

    it('clears kinds that reference a deleted pixel id', () => {
        const row = repo.clearPixelByUmamiId('px1');
        expect(row.emailPixels.digest).toBeUndefined();
        service.load();
    });

    it('normalizes a corrupt pixel map to an empty map', () => {
        const db = new DatabaseSync(tmpPath);
        db.prepare('UPDATE umami_settings SET email_pixels_json = ? WHERE id = 1').run('{not-json');
        db.close();
        expect(repo.getSettings()!.emailPixels).toEqual({});
        service.load();
    });
});

describe('UmamiSettingsService + emailPixelHtmlFor', () => {
    it('serves DB config and falls back to env-style defaults', () => {
        expect(service.getBaseUrl()).toBe('https://umami.example.com');
        expect(service.getWebsiteId()).toBe('ws-1');
        expect(service.getScriptUrl()).toBe('https://umami.example.com/script.js');
        expect(service.getEndpoint()).toBe('https://umami.example.com/api/send');
        expect(service.toLocals()).toEqual({
            umamiWebsiteId: 'ws-1',
            umamiScriptUrl: 'https://umami.example.com/script.js',
        });
    });

    it('builds the pixel tag only when enabled and mapped', () => {
        ingestUmamiConfig({
            baseUrl: 'https://umami.example.com/',
            websiteId: 'ws-1',
            enabled: true,
            emailPixels: { verification: { id: 'px9', slug: 'verif-123', name: 'verification' } },
        });
        const html = emailPixelHtmlFor('verification');
        expect(html).toContain('https://umami.example.com/pixels/verif-123');
        expect(html).toContain('width="1" height="1"');

        // Unmapped kind / unknown kind / no kind → empty (email sent unchanged).
        expect(emailPixelHtmlFor('digest')).toBe('');
        expect(emailPixelHtmlFor(null)).toBe('');
        expect(emailPixelHtmlFor(undefined)).toBe('');

        // Disabled tracking → empty even when mapped.
        ingestUmamiConfig({
            baseUrl: 'https://umami.example.com',
            websiteId: 'ws-1',
            enabled: false,
            emailPixels: { verification: { id: 'px9', slug: 'verif-123', name: 'verification' } },
        });
        expect(emailPixelHtmlFor('verification')).toBe('');

        // No base URL → empty.
        ingestUmamiConfig({ baseUrl: null, websiteId: null, enabled: true, emailPixels: {} });
        expect(emailPixelHtmlFor('verification')).toBe('');
    });
});

describe('UmamiAdminClient', () => {
    it('fails fast with helpful errors when config is missing', async () => {
        const client = new UmamiAdminClient(() => 'https://umami.example.com');
        delete process.env.UMAMI_API_KEY;
        await expect(client.listPixels()).rejects.toThrow(/UMAMI_API_KEY/);

        process.env.UMAMI_API_KEY = 'test-key';
        const noBase = new UmamiAdminClient(() => '');
        await expect(noBase.listPixels()).rejects.toThrow(/base URL/);
    });

    it('normalizes v3 paginated pixel lists and sends a Bearer token', async () => {
        process.env.UMAMI_API_KEY = 'test-key';
        mockedAxios.mockResolvedValueOnce({
            data: { data: [{ id: 'px1', name: 'Open pixel', slug: 'abc123' }], count: 1 },
        } as any);
        const client = new UmamiAdminClient(() => 'https://umami.example.com');
        const pixels = await client.listPixels();
        expect(pixels).toHaveLength(1);
        expect(pixels[0].slug).toBe('abc123');
        expect(mockedAxios).toHaveBeenCalledWith(expect.objectContaining({
            method: 'GET',
            url: 'https://umami.example.com/api/pixels',
            headers: expect.objectContaining({ Authorization: 'Bearer test-key' }),
            timeout: 10000,
        }));
    });

    it('creates a pixel with the required name and an auto-generated slug', async () => {
        mockedAxios.mockResolvedValueOnce({ data: { id: 'px2', name: 'digest', slug: 'wf-digest' } } as any);
        const client = new UmamiAdminClient(() => 'https://umami.example.com');
        const pixel = await client.createPixel({ name: 'digest' });
        expect(pixel.slug).toBe('wf-digest');
        expect(mockedAxios).toHaveBeenCalledWith(expect.objectContaining({
            method: 'POST',
            url: 'https://umami.example.com/api/pixels',
            data: '{"name":"digest","slug":"wf-digest"}',
        }));
    });

    it('keeps a user-supplied slug (>= 8 chars) and pads auto ones to 8', async () => {
        mockedAxios.mockResolvedValueOnce({ data: { id: 'px3', name: 'verify', slug: 'my-custom-slug' } } as any);
        const client = new UmamiAdminClient(() => 'https://umami.example.com');
        await client.createPixel({ name: 'verify', slug: 'my-custom-slug' });
        const lastCall = () => mockedAxios.mock.calls[mockedAxios.mock.calls.length - 1][0] as any;
        expect(JSON.parse(lastCall().data).slug).toBe('my-custom-slug');

        // Auto slug for a short name ("wf-vip" = 6 chars) must reach 8.
        mockedAxios.mockResolvedValueOnce({ data: { id: 'px4', name: 'vip', slug: 'wf-vipxx' } } as any);
        await client.createPixel({ name: 'vip' });
        const body = JSON.parse(lastCall().data);
        expect(body.slug.length).toBeGreaterThanOrEqual(8);
        expect(body.slug).toBe('wf-vipxx');
    });

    it('rejects a user-typed slug that sanitizes under 8 chars without calling the API', async () => {
        const client = new UmamiAdminClient(() => 'https://umami.example.com');
        mockedAxios.mockClear();
        await expect(client.createPixel({ name: 'x', slug: 'abc!' })).rejects.toThrow(/at least 8 characters/);
        expect(mockedAxios).not.toHaveBeenCalled();
    });

    it('surfaces Umami API errors with context', async () => {
        mockedAxios.mockRejectedValueOnce({ response: { data: { error: 'ID already in use.' } } });
        const client = new UmamiAdminClient(() => 'https://umami.example.com');
        await expect(client.createPixel({ name: 'dup' })).rejects.toThrow(/ID already in use/);
    });

    it('maps object-shaped Umami errors to their message — never "[object Object]"', async () => {
        mockedAxios.mockRejectedValueOnce({
            response: { data: { error: { code: 'bad-request', message: 'Slug must be at least 8 characters', status: 400 } } },
        });
        const client = new UmamiAdminClient(() => 'https://umami.example.com');
        const err = await client.createPixel({ name: 'x', slug: '12345678' }).catch((e: any) => e);
        expect(String(err.message)).toContain('Slug must be at least 8 characters');
        expect(String(err.message)).not.toContain('[object Object]');
    });
});

function buildApp(deps: any) {
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use(createUmamiRouter({ mainApp: deps }));
    return app;
}

describe('Warden Umami routes', () => {
    const withCookie = (r: request.Test) => r.set('Cookie', ['warden_auth=true']);

    it('requires the warden cookie for the API', async () => {
        const app = buildApp({ umamiSettingsService: service });
        const res = await request(app).post('/api/admin/umami/settings').send({ baseUrl: 'https://x.example.com' });
        expect(res.status).toBe(401);
    });

    it('saves connection settings and rejects malformed URLs', async () => {
        const app = buildApp({ umamiSettingsService: service });
        const bad = await withCookie(request(app).post('/api/admin/umami/settings')).send({ baseUrl: 'not-a-url' });
        expect(bad.status).toBe(400);

        const ok = await withCookie(request(app).post('/api/admin/umami/settings'))
            .send({ baseUrl: 'https://umami.example.com', websiteId: 'ws-1', enabled: 1 });
        expect(ok.status).toBe(200);
        expect(ok.body.ok).toBe(true);
        service.load();
        expect(service.getBaseUrl()).toBe('https://umami.example.com');
        expect(service.isEnabled()).toBe(true);
    });

    it('assigns a pixel to an email kind from the Umami pixel list', async () => {
        process.env.UMAMI_API_KEY = 'test-key';
        mockedAxios.mockResolvedValueOnce({
            data: { data: [{ id: 'px1', name: 'digest-pixel', slug: 'abc123' }], count: 1 },
        } as any);
        const client = new UmamiAdminClient(() => 'https://umami.example.com');
        const app = buildApp({ umamiSettingsService: service, umamiAdminClient: client });

        const res = await withCookie(request(app).post('/api/admin/umami/pixels/assign'))
            .send({ kind: 'digest', pixelId: 'px1' });
        expect(res.status).toBe(200);
        service.load();
        expect(service.getEmailPixel('digest')).toEqual({ id: 'px1', slug: 'abc123', name: 'digest-pixel' });

        // Clearing removes the mapping.
        const cleared = await withCookie(request(app).post('/api/admin/umami/pixels/assign'))
            .send({ kind: 'digest', pixelId: '' });
        expect(cleared.status).toBe(200);
        service.load();
        expect(service.getEmailPixel('digest')).toBeNull();
    });

    it('rejects unknown email kinds', async () => {
        const app = buildApp({ umamiSettingsService: service });
        const res = await withCookie(request(app).post('/api/admin/umami/pixels/assign'))
            .send({ kind: 'nope', pixelId: '' });
        expect(res.status).toBe(400);
    });

    it('attaches an existing pixel by slug without creating one', async () => {
        const app = buildApp({ umamiSettingsService: service });
        const res = await withCookie(request(app).post('/api/admin/umami/pixels/attach'))
            .send({ kind: 'digest', slug: 'abc123', name: '' });
        expect(res.status).toBe(200);
        expect(res.body.ok).toBe(true);
        service.load();
        expect(service.getEmailPixel('digest')).toEqual({ id: '', slug: 'abc123', name: 'abc123' });

        // Unknown kind + missing slug are refused before touching anything.
        const badKind = await withCookie(request(app).post('/api/admin/umami/pixels/attach'))
            .send({ kind: 'nope', slug: 'abc123' });
        expect(badKind.status).toBe(400);
        const noSlug = await withCookie(request(app).post('/api/admin/umami/pixels/attach'))
            .send({ kind: 'digest', slug: '  ' });
        expect(noSlug.status).toBe(400);
    });

    it('renders the panel page behind the warden cookie', async () => {
        process.env.UMAMI_API_KEY = 'test-key';
        mockedAxios.mockResolvedValueOnce({ data: { data: [], count: 0 } } as any);
        const client = new UmamiAdminClient(() => service.getBaseUrl());
        const app = buildApp({ umamiSettingsService: service, umamiAdminClient: client });
        app.set('views', path.resolve(__dirname, '../views'));
        app.set('view engine', 'ejs');

        const redirect = await request(app).get('/warden/umami');
        expect(redirect.status).toBe(302);
        expect(redirect.headers.location).toBe('/warden-gate');

        const page = await withCookie(request(app).get('/warden/umami'));
        expect(page.status).toBe(200);
        expect(page.text).toContain('Email tracking pixels');
    });
});

describe('Warden router wiring (umami mounted before the /warden/* catch-all)', () => {
    it('serves /warden/umami instead of redirecting to /warden/streamers', async () => {
        process.env.UMAMI_API_KEY = 'test-key';
        mockedAxios.mockResolvedValueOnce({ data: { data: [], count: 0 } } as any);
        const umamiService = new UmamiSettingsService(repo);
        umamiService.load();
        const client = new UmamiAdminClient(() => umamiService.getBaseUrl());

        const app = express();
        app.use(express.json());
        app.use(cookieParser());
        app.set('views', path.resolve(__dirname, '../views'));
        app.set('view engine', 'ejs');
        app.use(createWardenRouter({
            stateRepo: {},
            twitch: {},
            mainApp: { umamiSettingsService: umamiService, umamiAdminClient: client },
        }));

        // Logged-in browser path must reach the page, not the catch-all redirect.
        const page = await request(app).get('/warden/umami').set('Cookie', ['warden_auth=true']);
        expect(page.status).toBe(200);
        expect(page.text).toContain('Umami Analytics');

        // The catch-all still guards unknown /warden/* paths.
        const unknown = await request(app).get('/warden/does-not-exist').set('Cookie', ['warden_auth=true']);
        expect(unknown.status).toBe(302);
        expect(unknown.headers.location).toBe('/warden/streamers');
    });
});
