import fs from 'fs';
import os from 'os';
import path from 'path';
import { StreamerStateRepository } from '../src/streamerStateRepository';

let tmpPath: string;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `bot-settings-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
});

afterAll(() => {
    process.env.DATABASE_PATH = './data/streamers.db';
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

describe('StreamerStateRepository bot_settings', () => {
    let repo: StreamerStateRepository;

    beforeEach(async () => {
        repo = new StreamerStateRepository();
        await repo.init();
    });

    it('returns null for an unset setting', async () => {
        expect(await repo.getBotSetting('smalltalk_cooldown')).toBeNull();
    });

    it('round-trips settings and upserts values', async () => {
        await repo.setBotSetting('smalltalk_enabled', '1');
        await repo.setBotSetting('smalltalk_scope', 'mentioned');
        await repo.setBotSetting('smalltalk_cooldown', '120');

        expect(await repo.getBotSetting('smalltalk_enabled')).toEqual({ value: '1' });
        expect(await repo.getBotSetting('smalltalk_scope')).toEqual({ value: 'mentioned' });
        expect(await repo.getBotSetting('smalltalk_cooldown')).toEqual({ value: '120' });

        // Upsert overwrite.
        await repo.setBotSetting('smalltalk_cooldown', '45');
        expect(await repo.getBotSetting('smalltalk_cooldown')).toEqual({ value: '45' });
    });
});
