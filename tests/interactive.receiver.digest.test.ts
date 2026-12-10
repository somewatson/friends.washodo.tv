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

function makeReceiver() {
    const mockStateRepo = {
        getMattermostConfigs: jest.fn().mockResolvedValue([
            { webhook_token: 'validToken', server_url: 'http://test-server.com', bot_token: 'botToken', channel_id: 'chan1' },
        ]),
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

    it('replies with a text-only pointer to the styled public digest page', async () => {
        const { app } = makeReceiver();

        await request(app)
            .post('/mattermost/webhook')
            .send({ token: 'validToken', text: '!digest', channel_id: 'chan1', user_name: 'testuser' });

        const call = postsCall();
        expect(call).toBeDefined();
        const message = String((call![1] as any).message);
        expect(message).toContain('digest is on the site');
        expect(message).toContain('/digest');
    });

    it('points to the digest page even when no digest has been delivered yet', async () => {
        const db = new DatabaseSync(tmpPath);
        db.exec('DELETE FROM youtube_digest_log');
        db.close();

        const { app } = makeReceiver();

        await request(app)
            .post('/mattermost/webhook')
            .send({ token: 'validToken', text: '!digest', channel_id: 'chan1', user_name: 'testuser' });

        const call = postsCall();
        expect(call).toBeDefined();
        expect(String((call![1] as any).message)).toContain('/digest');
    });
});
