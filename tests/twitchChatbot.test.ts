import fs from 'fs';
import os from 'os';
import path from 'path';
import axios from 'axios';
import { StreamerStateRepository } from '../src/streamerStateRepository';
import { TwitchChatbotService } from '../src/services/twitch-chatbot.service';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

const created: string[] = [];
let seq = 0;

afterAll(() => {
    process.env.DATABASE_PATH = './data/streamers.db';
    for (const f of created) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
});

async function freshState(): Promise<StreamerStateRepository> {
    const p = path.join(os.tmpdir(), `twitch-chatbot-test-${Date.now()}-${seq++}.db`);
    created.push(p);
    process.env.DATABASE_PATH = p;
    const repo = new StreamerStateRepository();
    await repo.init();
    return repo;
}

function seedStaleChatbot(repo: StreamerStateRepository): void {
    repo.saveChatbot({
        user_id: '123',
        login: 'washodobot',
        display_name: 'Washodo Bot',
        access_token: 'stale-access',
        refresh_token: 'stale-refresh',
        scopes: 'chat:read chat:edit',
        expires_at: Date.now() - 60_000, // already expired → forces a refresh attempt
    });
}

describe('TwitchChatbotService stale-token circuit', () => {
    it('clears the stored chatbot after 3 consecutive invalid-token (400) refreshes', async () => {
        const repo = await freshState();
        const svc = new TwitchChatbotService(repo);
        seedStaleChatbot(repo);
        expect(await repo.getChatbot()).not.toBeNull();

        mockedAxios.post.mockClear();
        mockedAxios.post.mockRejectedValue({ response: { status: 400, data: { message: 'Invalid refresh token' } } });

        expect(await svc.getValidAccessToken()).toBeNull(); // 1st rejection
        expect(await repo.getChatbot()).not.toBeNull();
        expect(await svc.getValidAccessToken()).toBeNull(); // 2nd
        expect(await repo.getChatbot()).not.toBeNull();
        expect(await svc.getValidAccessToken()).toBeNull(); // 3rd → auto-clear
        expect(await repo.getChatbot()).toBeNull();

        // After the clear there is nothing to refresh → no more network calls.
        expect(mockedAxios.post).toHaveBeenCalledTimes(3);
    });

    it('never clears on network/server errors (a blip must not nuke the token)', async () => {
        const repo = await freshState();
        const svc = new TwitchChatbotService(repo);
        seedStaleChatbot(repo);

        mockedAxios.post.mockClear();
        mockedAxios.post.mockRejectedValue(new Error('ECONNREFUSED')); // no .response → not a 400

        for (let i = 0; i < 5; i++) {
            expect(await svc.getValidAccessToken()).toBeNull();
        }
        expect(await repo.getChatbot()).not.toBeNull(); // survived
    });
});
