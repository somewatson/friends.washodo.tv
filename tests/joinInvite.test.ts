import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { StreamerStateRepository } from '../src/streamerStateRepository';

let tmpPath: string;
let repo: StreamerStateRepository;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `join-invite-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    repo = new StreamerStateRepository();
    await repo.init();
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

beforeEach(async () => {
    const cleaner = new DatabaseSync(tmpPath);
    cleaner.exec('DELETE FROM join_requests');
    cleaner.close();
});

describe('join-lead invites', () => {
    it('lists only uninvited leads and marks them invited', async () => {
        await repo.addJoinRequest('a@example.com');
        await repo.addJoinRequest('b@example.com');
        await repo.addJoinRequest('c@example.com');

        let uninvited = await repo.getUninvitedJoinRequests();
        expect(uninvited.map((l) => l.email).sort()).toEqual(['a@example.com', 'b@example.com', 'c@example.com']);

        await repo.markJoinRequestInvited(uninvited[0].id);
        uninvited = await repo.getUninvitedJoinRequests();
        expect(uninvited.map((l) => l.email)).not.toContain('a@example.com');
        expect(uninvited).toHaveLength(2);
    });
});
