import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { DiscordCommandHandler } from '../src/services/discord/command.handler';
import { YouTubeStateRepository } from '../src/youtubeStateRepository';

// Umami tracking is fire-and-forget; keep it out of the test path entirely.
jest.mock('../src/services/umami.service', () => ({
    UmamiAnalytics: { trackEvent: jest.fn().mockResolvedValue(undefined) },
}));

let tmpPath: string;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `cmd-digest-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    const ytRepo = new YouTubeStateRepository();
    await ytRepo.init();
    await ytRepo.recordDigest([
        { channel_id: 'UCa', channel_name: 'Alpha', video_id: 'v1', title: 'Vid One', url: 'https://youtu.be/v1' },
        { channel_id: 'UCb', channel_name: 'Beta', video_id: 'v2', title: 'Vid Two', url: 'https://youtu.be/v2' },
    ]);
});

afterAll(() => {
    delete process.env.DATABASE_PATH;
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

const stateRepo = {
    saveDiscordLog: jest.fn().mockResolvedValue(undefined),
    getBotSetting: jest.fn().mockResolvedValue(null),
};

const twitchClient = {} as any;

function makeMessage(content: string) {
    return {
        author: { bot: false, tag: 'tester' },
        content,
        guild: { id: 'g1', name: 'Test Guild' },
        channel: { name: 'general' },
        client: { user: { id: 'bot-id' } },
        mentions: { users: { has: () => false } },
        reply: jest.fn().mockResolvedValue(undefined),
    };
}

describe('DiscordCommandHandler — !digest', () => {
    let handler: DiscordCommandHandler;

    beforeEach(() => {
        jest.clearAllMocks();
        handler = new DiscordCommandHandler(stateRepo, twitchClient);
    });

    it('replies with the most recent digest content', async () => {
        const message = makeMessage('!digest');
        await handler.handleCommand(message as any);

        expect(message.reply).toHaveBeenCalledTimes(1);
        const text = message.reply.mock.calls[0][0];
        expect(text).toContain('**YouTube Digest**');
        expect(text).toContain('Vid One');
        expect(text).toContain('Alpha');
        expect(text).toContain('Vid Two');
        expect(text).toContain('Beta');
    });

    it('replies with a friendly message when no digest has been sent yet', async () => {
        const db = new DatabaseSync(tmpPath);
        db.exec('DELETE FROM youtube_digest_log');
        db.close();

        const message = makeMessage('!digest');
        await handler.handleCommand(message as any);

        expect(message.reply).toHaveBeenCalledWith('📅 No YouTube digest has been sent yet.');
    });
});
