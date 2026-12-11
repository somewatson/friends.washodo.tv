import fs from 'fs';
import os from 'os';
import path from 'path';
import { StreamerStateRepository } from '../src/streamerStateRepository';
import {
    buildWelcomeMessage,
    loadWelcome247Config,
    resetWelcome247Cache,
    DEFAULT_WELCOME_247_MESSAGE,
    WELCOME_MAX_CHARS,
    WELCOME_247_SETTINGS_KEYS,
} from '../src/utils/twitchWelcome';

const created: string[] = [];
let seq = 0;

afterAll(() => {
    process.env.DATABASE_PATH = './data/streamers.db';
    for (const f of created) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
});

/** Each test gets its own temp DB so rows never leak between tests. */
async function freshRepo(): Promise<StreamerStateRepository> {
    const p = path.join(os.tmpdir(), `twitch-welcome-test-${Date.now()}-${seq++}.db`);
    created.push(p);
    process.env.DATABASE_PATH = p;
    const repo = new StreamerStateRepository();
    await repo.init();
    return repo;
}

describe('buildWelcomeMessage', () => {
    it('fills the {name} placeholder and keeps the 24/7 + website pitch', () => {
        const out = buildWelcomeMessage(null, 'AlexTheViewer');
        expect(out).toContain('AlexTheViewer');
        expect(out).toContain('24/7');
        expect(out).toContain('friends.washodo.tv');
        expect(out).not.toContain('{name}');
    });

    it('falls back to a polite generic name when none is given', () => {
        const out = buildWelcomeMessage(null, '   ');
        expect(out).toContain('friend');
        expect(out).not.toContain('{name}');
    });

    it('uses the custom template when configured', () => {
        const out = buildWelcomeMessage('Hey {name}! This is a 24/7 VOD channel — come to friends.washodo.tv!', 'Bob');
        expect(out).toBe('Hey Bob! This is a 24/7 VOD channel — come to friends.washodo.tv!');
    });

    it('strips Markdown and collapses newlines (Twitch is plain text)', () => {
        const out = buildWelcomeMessage('Hi **{name}**!\n\nNewline line2', 'Carol');
        expect(out).not.toContain('**');
        expect(out).not.toContain('\n');
    });

    it('cap length to the Twitch limit with an ellipsis', () => {
        const long = `Welcome {name}! ${'x'.repeat(WELCOME_MAX_CHARS)}`;
        const out = buildWelcomeMessage(long, 'Dave');
        expect(out.length).toBeLessThanOrEqual(WELCOME_MAX_CHARS);
        expect(out.endsWith('…')).toBe(true);
    });
});

describe('welcome247 bot settings (config)', () => {
    it('defaults to enabled with the default message', async () => {
        const repo = await freshRepo();
        const cfg = await loadWelcome247Config(repo);
        expect(cfg.enabled).toBe(true);
        expect(cfg.message).toBe(DEFAULT_WELCOME_247_MESSAGE);
    });

    it('loads admin-saved settings', async () => {
        const repo = await freshRepo();
        await repo.setBotSetting(WELCOME_247_SETTINGS_KEYS.enabled, '0');
        await repo.setBotSetting(WELCOME_247_SETTINGS_KEYS.message, 'Yo {name}, 24/7 replays — visit friends.washodo.tv!');
        resetWelcome247Cache();
        const cfg = await loadWelcome247Config(repo);
        expect(cfg.enabled).toBe(false);
        expect(cfg.message).toBe('Yo {name}, 24/7 replays — visit friends.washodo.tv!');
    });

    it('ignores a blank stored message and keeps the default', async () => {
        const repo = await freshRepo();
        await repo.setBotSetting(WELCOME_247_SETTINGS_KEYS.message, '   ');
        resetWelcome247Cache();
        const cfg = await loadWelcome247Config(repo);
        expect(cfg.message).toBe(DEFAULT_WELCOME_247_MESSAGE);
    });
});

describe('twitch_welcomed_users + first-timer checks (repo)', () => {
    it('round-trips welcomers and is idempotent', async () => {
        const repo = await freshRepo();
        expect(await repo.isTwitchUserWelcomed('alice', 'u1')).toBe(false);
        await repo.markTwitchUserWelcomed('alice', 'u1', 'bob');
        await repo.markTwitchUserWelcomed('alice', 'u1', 'bob'); // duplicate ignored
        expect(await repo.isTwitchUserWelcomed('alice', 'u1')).toBe(true);
        // User u2 in the same channel (or u1 elsewhere) is still a newcomer.
        expect(await repo.isTwitchUserWelcomed('alice', 'u2')).toBe(false);
        expect(await repo.isTwitchUserWelcomed('dave', 'u1')).toBe(false);
    });

    it('counts prior messages per channel, excluding the current msg_id', async () => {
        const repo = await freshRepo();
        const msg = (m: any) => ({
            msg_id: m.id, channel: m.channel, user_id: m.user_id, username: m.username, message: m.message,
        });
        await repo.insertChatMessage(msg({ id: 'a1', channel: 'alice', user_id: 'u1', username: 'bob', message: 'hi' }));
        await repo.insertChatMessage(msg({ id: 'a2', channel: 'alice', user_id: 'u1', username: 'bob', message: 'again' }));
        await repo.insertChatMessage(msg({ id: 'a3', channel: 'alice', user_id: 'u2', username: 'carol', message: 'yo' }));

        // bob has 2 prior messages in alice, 0 in dave.
        expect(await repo.countUserChatMessages('alice', 'u1')).toBe(2);
        expect(await repo.countUserChatMessages('alice', 'u1', 'a2')).toBe(1);
        expect(await repo.countUserChatMessages('dave', 'u1')).toBe(0);
        // carol chatted once.
        expect(await repo.countUserChatMessages('alice', 'u2')).toBe(1);
        expect(await repo.countUserChatMessages('alice', 'u2', 'a3')).toBe(0);
        // Messages mirrored from a source room count under their stored channel only.
        expect(await repo.countUserChatMessages('bob', 'u1')).toBe(0);
    });

    it('normalizes channel casing/hash and treats missing identity as not-first-time', async () => {
        const repo = await freshRepo();
        expect(await repo.countUserChatMessages('#ALICE', 'u1')).toBe(0);
        expect(await repo.countUserChatMessages('', 'u1')).toBe(999);
        expect(await repo.countUserChatMessages('alice', '')).toBe(999);
    });
});
