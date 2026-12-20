import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { StreamerStateRepository } from '../src/streamerStateRepository';

describe('chat_bot_messages — echo-confirmed bot message ledger (broadcast dedup ground truth)', () => {
    const files: string[] = [];
    const freshRepo = async () => {
        const p = path.join(os.tmpdir(), `chat-bot-msgs-test-${Date.now()}-${files.length}.db`);
        files.push(p);
        process.env.DATABASE_PATH = p;
        const repo = new StreamerStateRepository();
        await repo.init();
        return repo;
    };
    afterAll(() => {
        process.env.DATABASE_PATH = './data/streamers.db';
        for (const f of files) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
    });

    it('records echo-confirmed messages and returns them newest-first', async () => {
        const repo = await freshRepo();
        await repo.recordBotChatMessage('alice', 'first broadcast', 'broadcast');
        await repo.recordBotChatMessage('alice', 'second broadcast', 'broadcast');
        await repo.recordBotChatMessage('bob', 'welcome 👋', 'welcome');

        const rows = await repo.getRecentBotChatMessages('alice', {});
        expect(rows).toHaveLength(2);
        expect(rows[0].message).toBe('second broadcast'); // newest first
        expect(rows[0].kind).toBe('broadcast');
        expect(rows[1].message).toBe('first broadcast');
        // channel filtering + normalization
        expect(await repo.getRecentBotChatMessages('#Bob', {})).toHaveLength(1);
        expect(await repo.getRecentBotChatMessages('nobody', {})).toHaveLength(0);
    });

    it('narrows to the dedup window via sinceIso', async () => {
        const repo = await freshRepo();
        await repo.recordBotChatMessage('alice', 'old broadcast', 'broadcast');
        const oldCutoff = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
        const within = await repo.getRecentBotChatMessages('alice', { sinceIso: oldCutoff });
        expect(within).toHaveLength(1);
        // a very recent window excludes the row recorded moments ago… no —
        // a window in the FUTURE (as-if already past) excludes it:
        const future = new Date(Date.now() + 3600 * 1000).toISOString();
        expect(await repo.getRecentBotChatMessages('alice', { sinceIso: future })).toHaveLength(0);
    });

    it('prunes old rows and keeps recent ones', async () => {
        const repo = await freshRepo();
        await repo.recordBotChatMessage('alice', 'old broadcast', 'broadcast');
        await repo.recordBotChatMessage('alice', 'recent broadcast', 'broadcast');
        // Backdate the first row (the ledger's sent_at is always "now"; simulate
        // age so the daily prune actually removes it).
        const dbPath = String(process.env.DATABASE_PATH || '');
        const raw = new DatabaseSync(dbPath);
        try {
            raw.prepare("UPDATE chat_bot_messages SET sent_at = ? WHERE message = 'old broadcast'")
                .run(new Date(Date.now() - 40 * 86400000).toISOString());
        } finally {
            raw.close();
        }
        const removed = await repo.pruneChatBotMessages(30);
        expect(removed).toBe(1);
        const rows = await repo.getRecentBotChatMessages('alice', {});
        expect(rows).toHaveLength(1);
        expect(rows[0].message).toBe('recent broadcast');
    });

    it('records are normalized to bare lowercase channels and rows expose sent_at', async () => {
        const repo = await freshRepo();
        await repo.recordBotChatMessage('#Alice', 'hi there', 'send');
        const rows = await repo.getRecentBotChatMessages('alice', {});
        expect(rows).toHaveLength(1);
        expect(rows[0].channel).toBe('alice');
        expect(Number.isNaN(Date.parse(rows[0].sent_at))).toBe(false);
    });
});
