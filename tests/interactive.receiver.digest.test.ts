import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { InteractiveReceiver } from '../src/services/interactive.receiver';
import { YouTubeStateRepository } from '../src/youtubeStateRepository';
import axios from 'axios';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

let tmpPath: string;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `receiver-digest-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    process.env.MATTERMOST_BOTS = 'validToken|http://test-server.com|botToken';

    const ytRepo = new YouTubeStateRepository();
    await ytRepo.init();
    await ytRepo.recordDigest([
        { channel_id: 'UCa', channel_name: 'Alpha', video_id: 'v1', title: 'Vid One', url: 'https://youtu.be/v1' },
        { channel_id: 'UCb', channel_name: 'Beta', video_id: 'v2', title: 'Vid Two', url: 'https://youtu.be/v2' },
    ]);
});

afterAll(() => {
    delete process.env.DATABASE_PATH;
    delete process.env.MATTERMOST_BOTS;
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

function makeReceiver() {
    const mockStateRepo = {
        getMattermostConfigs: jest.fn().mockResolvedValue([]),
        getStreamerUsernamesByCategory: jest.fn().mockResolvedValue([]),
        saveMattermostLog: jest.fn().mockResolvedValue(undefined),
    };
    const mockTwitchClient = { getStreamStatus: jest.fn() } as any;
    const receiver = new InteractiveReceiver(mockTwitchClient, mockStateRepo);
    return { receiver, app: receiver.getApp() };
}

function postsCall() {
    return mockedAxios.post.mock.calls.find((c) => String(c[0]).includes('/api/v4/posts'));
}

describe('InteractiveReceiver — !digest', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockedAxios.post.mockResolvedValue({ data: {} });
    });

    it('replies with the most recent digest content over Mattermost', async () => {
        const { app } = makeReceiver();

        await request(app)
            .post('/mattermost/webhook')
            .send({ token: 'validToken', text: '!digest', channel_id: 'chan1', user_name: 'testuser' });

        const call = postsCall();
        expect(call).toBeDefined();
        const message = String((call![1] as any).message);
        expect(message).toContain('**YouTube Digest**');
        expect(message).toContain('Vid One');
        expect(message).toContain('Alpha');
        expect(message).toContain('Vid Two');
        expect(message).toContain('Beta');
    });

    it('replies with a friendly message when no digest has been sent yet', async () => {
        const db = new DatabaseSync(tmpPath);
        db.exec('DELETE FROM youtube_digest_log');
        db.close();

        const { app } = makeReceiver();

        await request(app)
            .post('/mattermost/webhook')
            .send({ token: 'validToken', text: '!digest', channel_id: 'chan1', user_name: 'testuser' });

        const call = postsCall();
        expect(call).toBeDefined();
        expect(String((call![1] as any).message)).toBe('📅 No YouTube digest has been sent yet.');
    });
});
