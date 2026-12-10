import fs from 'fs';
import os from 'os';
import path from 'path';
import { KoFiSettingsRepository } from '../src/repositories/kofiSettingsRepository';
import { KoFiSettingsService, ingestKoFiSettings, getSupportEmail, getSupportDiscordUrl, koFiSupportConfigured } from '../src/services/kofiSettings.service';

let tmpPath: string;
let repo: KoFiSettingsRepository;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `kofi-settings-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    repo = new KoFiSettingsRepository();
    await repo.init();
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    ingestKoFiSettings({ supportEmail: null, supportDiscordUrl: null });
});

describe('Ko-fi support contact settings (DB-managed)', () => {
    it('round-trips a save through the repository', () => {
        const row = repo.saveSettings({ supportEmail: 'support@washodo.tv', supportDiscordUrl: 'https://discord.gg/washodo' });
        expect(row.supportEmail).toBe('support@washodo.tv');
        expect(row.supportDiscordUrl).toBe('https://discord.gg/washodo');
        const loaded = repo.getSettings();
        expect(loaded?.supportEmail).toBe('support@washodo.tv');
        expect(loaded?.supportDiscordUrl).toBe('https://discord.gg/washodo');
    });

    it('service load() pushes live getters that renders read', () => {
        const svc = new KoFiSettingsService(repo);
        svc.load();
        expect(svc.supportEmail()).toBe('support@washodo.tv');
        expect(getSupportEmail()).toBe('support@washodo.tv');
        expect(getSupportDiscordUrl()).toBe('https://discord.gg/washodo');
        expect(koFiSupportConfigured()).toBe(true);
        expect(svc.toPageModel()).toEqual({ supportEmail: 'support@washodo.tv', supportDiscordUrl: 'https://discord.gg/washodo' });
    });

    it('save() refreshes the live config immediately (no restart)', () => {
        const svc = new KoFiSettingsService(repo);
        svc.load();
        svc.save({ supportEmail: '', supportDiscordUrl: 'https://discord.gg/new-room' });
        expect(getSupportEmail()).toBe('');
        expect(getSupportDiscordUrl()).toBe('https://discord.gg/new-room');
        // One channel still set → box stays visible; clear both → hidden.
        expect(koFiSupportConfigured()).toBe(true);
        svc.save({ supportEmail: '', supportDiscordUrl: '' });
        expect(koFiSupportConfigured()).toBe(false);
    });
});
