import fs from 'fs';
import os from 'os';
import path from 'path';
import { StreamerStateRepository } from '../src/streamerStateRepository';
import { composePanels, sanitizeChannelParam, validateChatCursor, MAX_CHATS, ChatService } from '../src/services/chat.service';
import { applyUserStateMod } from '../src/utils/twitchChat';
import { TwitchClient } from '../src/clients/twitch.client';
import axios from 'axios';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe('chat_messages bot_reply tagging', () => {
    const files: string[] = [];
    const freshRepo = async () => {
        const p = path.join(os.tmpdir(), `chat-reply-test-${Date.now()}-${files.length}.db`);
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

    it('tags the reply on the captured row and surfaces it in getChatMessages', async () => {
        const repo = await freshRepo();
        await repo.insertChatMessage({
            msg_id: 'm1',
            channel: 'alice',
            username: 'bob',
            display_name: 'Bob',
            message: '!help',
        });
        await repo.tagChatMessageReply('m1', 'Here help.');
        const rows = await repo.getChatMessages({ channel: 'alice', limit: 10 });
        expect(rows).toHaveLength(1);
        expect(rows[0].bot_reply).toBe('Here help.');

        // A tag for an uncaptured msg_id is a silent no-op, not a failure.
        await expect(repo.tagChatMessageReply('nope', 'x')).resolves.toBeUndefined();
    });

    it('leaves bot_reply null for messages the bot ignored', async () => {
        const repo = await freshRepo();
        await repo.insertChatMessage({ msg_id: 'm2', channel: 'bob', username: 'erin', message: 'hello everyone' });
        const rows = await repo.getChatMessages({ channel: 'bob', limit: 10 });
        expect(rows[0].bot_reply).toBeNull();
    });
});

describe('chat_reply_claims (cross-process reply dedup)', () => {
    const files: string[] = [];
    const freshRepo = async () => {
        const p = path.join(os.tmpdir(), `chat-claims-test-${Date.now()}-${files.length}.db`);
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

    it('first writer claims the reply, the second is told to skip', async () => {
        const repo = await freshRepo();
        expect(await repo.claimChatReply('alice', 'm1', 'command')).toBe(true);
        expect(await repo.claimChatReply('alice', 'm1', 'command')).toBe(false); // second runner
        // A different message is a fresh claim.
        expect(await repo.claimChatReply('alice', 'm2', 'chatback')).toBe(true);
    });

    it('claims are per-channel (same msg_id in two chats can both reply)', async () => {
        const repo = await freshRepo();
        expect(await repo.claimChatReply('alice', 'm1', 'command')).toBe(true);
        expect(await repo.claimChatReply('bob', 'm1', 'command')).toBe(true); // mirror room, own reply
    });

    it('a missing channel/msg_id never blocks chat (claims freely)', async () => {
        const repo = await freshRepo();
        expect(await repo.claimChatReply('', '', 'command')).toBe(true);
        expect(await repo.claimChatReply('alice', '', 'command')).toBe(true);
    });

    it('pruneChatReplyClaims removes old claims', async () => {
        const repo = await freshRepo();
        await repo.claimChatReply('alice', 'old', 'command');
        // Give the clock a tick so claimed_at is strictly before the prune cutoff.
        await new Promise((r) => setTimeout(r, 5));
        expect(await repo.pruneChatReplyClaims(0)).toBeGreaterThanOrEqual(1);
        expect(await repo.claimChatReply('alice', 'old', 'command')).toBe(true); // claimable again
    });
});

describe('chat.service — pure composition', () => {
    const groups = [
        { session_id: 's1', host: 'alice', participants: ['alice', 'bob', 'carol'] },
        { session_id: 's2', host: 'dave', participants: ['dave', 'erin'] },
    ];

    it('merges shared-chat participants into one panel', () => {
        const panels = composePanels(['alice', 'bob', 'dave'], groups);
        expect(panels).toHaveLength(2);
        expect(panels[0]).toMatchObject({ type: 'shared', participants: ['alice', 'bob'], host: 'alice' });
        expect(panels[1]).toMatchObject({ type: 'single', username: 'dave' });
    });

    it('merges only when 2+ participants are selected (single participant stays alone)', () => {
        const panels = composePanels(['carol', 'erin'], groups);
        expect(panels).toHaveLength(2);
        expect(panels.every((p) => p.type === 'single')).toBe(true);
    });

    it('dedupes + lowercases the selection (unknown/empty are the caller\u2019s job via sanitizeChannelParam)', () => {
        const panels = composePanels(['Alice', 'alice', 'ALICE', '', '  '], []);
        expect(panels).toHaveLength(1);
        expect(panels[0]).toMatchObject({ type: 'single', username: 'alice' });
    });

    it('returns [] for an empty selection', () => {
        expect(composePanels([], groups)).toEqual([]);
    });
});

describe('chat.service — channel param sanitization', () => {
    const known = new Set(['alice', 'bob', 'carol', 'dave', 'erin', 'fred', 'gina', 'hil', 'ian', 'jill', 'kim', 'leo', 'mia']);

    it('validates against known usernames and strips #', () => {
        expect(sanitizeChannelParam('alice,#BOB,unknown', known)).toEqual(['alice', 'bob']);
    });

    it('caps at MAX_CHATS', () => {
        const out = sanitizeChannelParam([...Array.from(known), 'aaa'].join(','), known);
        expect(out.length).toBeLessThanOrEqual(MAX_CHATS);
        expect(out.length).toBe(known.size - 1 >= MAX_CHATS ? MAX_CHATS : known.size);
    });

    it('dedupes and ignores empties', () => {
        expect(sanitizeChannelParam('alice,alice,,,bob', known)).toEqual(['alice', 'bob']);
    });
});

describe('chat.service — shared chat detection (TwitchClient)', () => {
    let client: TwitchClient;

    beforeEach(() => {
        jest.resetAllMocks();
        client = new TwitchClient({ clientId: 'cid', clientSecret: 'sec' });
        mockedAxios.post.mockResolvedValue({ data: { access_token: 'tok', expires_in: 3600 } });
    });

    it('dedupes sessions by session_id and returns [] gracefully', async () => {
        mockedAxios
            // token call is mocked via post above
            .mockResolvedValueOnce({ data: { data: [] } }) // broadcaster 1: no session
            .mockResolvedValueOnce({
                data: { data: [{ session_id: 's1', host_broadcaster_id: '1', participants: [{ broadcaster_id: '1' }, { broadcaster_id: '2' }] }] },
            })
            .mockResolvedValueOnce({
                data: { data: [{ session_id: 's1', host_broadcaster_id: '1', participants: [{ broadcaster_id: '1' }, { broadcaster_id: '2' }] }] },
            });

        const sessions = await client.getSharedChatSessions(['1', '2', '3']);
        expect(sessions).toHaveLength(1);
        expect(sessions[0].session_id).toBe('s1');

        // A failed lookup (e.g. endpoint rejects the app token) degrades to [].
        mockedAxios.mockRejectedValueOnce(new Error('boom'));
        const empty = await client.getSharedChatSessions(['9']);
        expect(empty).toEqual([]);
    });
});

describe('ChatService — no live streamers skips detection', () => {
    it('returns [] when nobody is live', async () => {
        const service = new ChatService({}, { getSharedChatSessions: jest.fn() });
        const groups = await service.detectSharedChats([
            { username: 'a', displayName: 'A', profilePic: '', isLive: false, broadcasterId: '1' },
        ]);
        expect(groups).toEqual([]);
    });
});

describe('StreamerStateRepository — chat storage + chatbot + seed', () => {
    let tmpPath: string;
    let repo: StreamerStateRepository;

    beforeAll(async () => {
        tmpPath = path.join(os.tmpdir(), `chat-repo-test-${Date.now()}.db`);
        process.env.DATABASE_PATH = tmpPath;
        repo = new StreamerStateRepository();
        await repo.init();
    });

    afterAll(() => {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    });

    it('seeds the default Twitch-only hourly broadcast on an empty table', async () => {
        const anns = await repo.getAnnouncements();
        expect(anns.length).toBe(1);
        expect(anns[0]).toMatchObject({
            discord_enabled: 0,
            mattermost_enabled: 0,
            twitch_enabled: 1,
            cron_schedule: '0 * * * *',
            is_active: 1,
        });
        expect(String(anns[0].text)).toContain('friends.washodo.tv');
    });

    it('does not re-seed once the table is non-empty, and records last-sent', async () => {
        await repo.saveAnnouncement({ id: undefined, text: 'Manual', order_index: 5, is_active: true, discord_enabled: false, mattermost_enabled: false, twitch_enabled: true, start_date: null, end_date: null, cron_schedule: null });
        const anns = await repo.getAnnouncements();
        expect(anns.length).toBe(2);
        await repo.recordBroadcastSent(anns[0].id, 'twitch: 3 chat(s)');
        const updated = (await repo.getAnnouncements()).find((a: any) => a.id === anns[0].id);
        expect(updated.last_sent_at).toBeTruthy();
        expect(updated.last_sent_summary).toContain('3 chat(s)');
    });

    it('chat_messages: insert, dedupe by msg_id, query newest-first + search, and prune', async () => {
        await repo.insertChatMessage({ msg_id: 'm1', channel: 'alice', message: 'hello there', display_name: 'Alice', tmi_sent_ts: 1000 });
        await repo.insertChatMessage({ msg_id: 'm1', channel: 'bob', message: 'hello there', display_name: 'Alice' }); // mirror → ignored (same msg_id)
        await repo.insertChatMessage({ msg_id: 'm2', channel: 'alice', message: 'second', display_name: 'Alice', tmi_sent_ts: 2000 });
        await repo.insertChatMessage({ msg_id: 'm3', channel: 'bob', message: 'hi bob', display_name: 'Bob', tmi_sent_ts: 3000 });

        const alice = await repo.getChatMessages({ channel: 'alice', limit: 10 });
        expect(alice.map((m: any) => m.msg_id)).toEqual(['m2', 'm1']); // newest first
        expect(alice.every((m: any) => m.channel === 'alice')).toBe(true);

        const bob = await repo.getChatMessages({ channel: 'bob', limit: 10 });
        expect(bob).toHaveLength(1); // the m1 mirror was deduped

        const search = await repo.getChatMessages({ channel: 'alice', limit: 10, q: 'second' });
        expect(search).toHaveLength(1);
        expect(search[0].msg_id).toBe('m2');

        // Cursor pagination
        const page1 = await repo.getChatMessages({ channel: 'alice', limit: 1 });
        const page2 = await repo.getChatMessages({ channel: 'alice', limit: 1, beforeRowId: page1[0].id });
        expect(page2).toHaveLength(1);
        expect(page2[0].msg_id).toBe('m1');

        // Combined query: multiple channels + "after" live-poll cursor.
        const combined = await repo.getChatMessages({ channels: ['alice', 'bob'], limit: 20 });
        expect(combined.map((m: any) => m.msg_id).sort()).toEqual(['m1', 'm2', 'm3']);
        const newest = combined[0]; // rowid desc
        const after = await repo.getChatMessages({ channels: ['alice', 'bob'], limit: 20, afterRowId: newest.id });
        expect(after.every((m: any) => m.id > newest.id)).toBe(true);
        expect(after.length).toBe(0); // nothing newer than the newest row

        // Prune: give the clock a tick so created_at is strictly before cutoff.
        await new Promise((r) => setTimeout(r, 5));
        const pruned = await repo.pruneChatMessages(0);
        expect(pruned).toBeGreaterThanOrEqual(3);
        expect(await repo.countChatMessages('alice')).toBe(0);
    });

    it('chatbot: save / read / clear', async () => {
        expect(await repo.getChatbot()).toBeNull();
        await repo.saveChatbot({
            user_id: '42', login: 'washodobot', display_name: 'Washodo Bot',
            access_token: 'at', refresh_token: 'rt', scopes: 'chat:read chat:edit', expires_at: 123456,
        });
        const bot = await repo.getChatbot();
        expect(bot.login).toBe('washodobot');
        expect(bot.access_token).toBe('at');
        await repo.saveChatbot({
            user_id: '42', login: 'washodobot', display_name: 'Washodo Bot',
            access_token: 'at2', refresh_token: 'rt2', scopes: 'chat:read chat:edit', expires_at: 9999,
        });
        expect((await repo.getChatbot()).access_token).toBe('at2');
        await repo.clearChatbot();
        expect(await repo.getChatbot()).toBeNull();
    });

    it('chat participation: chat_bot default on, toggle + mod status', async () => {
        await repo.addTrackedEntity('alice', 'member');
        const row = (await repo.getStreamers()).find((s: any) => s.username === 'alice');
        expect(Number(row.chat_bot)).toBe(1);
        await repo.setStreamerChatBot('alice', false);
        expect((await repo.getStreamers()).find((s: any) => s.username === 'alice').chat_bot).toBe(0);
        await repo.updateChatModStatus('alice', true);
        expect((await repo.getStreamers()).find((s: any) => s.username === 'alice').mod_status).toBe(1);
        expect((await repo.getTwitchChatChannels()).includes('alice')).toBe(false); // participation off
    });
});

describe('twitchChat.applyUserStateMod — USERSTATE mod policy', () => {
    // USERSTATE is only received on JOIN / own-PRIVMSG, and Twitch does not
    // reliably report `mod` on those — so a falsy reading must never mute the
    // bot in a room it moderates (the silence would suppress the correcting
    // USERSTATE, sticking until a manual mod re-check). Truthy = upgrade only;
    // falsy = ignored; downgrades come exclusively from the Helix refresh.
    it('upgrades an unknown room to modded on a truthy reading', () => {
        const map = new Map<string, boolean>();
        expect(applyUserStateMod(map, 'alice', true)).toBe('upgraded');
        expect(map.get('alice')).toBe(true);
    });

    it('never downgrades a modded room on a falsy reading', () => {
        const map = new Map<string, boolean>([['alice', true]]);
        expect(applyUserStateMod(map, 'alice', false)).toBe('ignored');
        expect(map.get('alice')).toBe(true);
    });

    it('does not record a not-modded state from a falsy reading', () => {
        const map = new Map<string, boolean>();
        expect(applyUserStateMod(map, 'alice', false)).toBe('ignored');
        expect(map.has('alice')).toBe(false);
    });

    it('re-asserting an already modded room is a no-op', () => {
        const map = new Map<string, boolean>([['alice', true]]);
        expect(applyUserStateMod(map, 'alice', true)).toBe('ignored');
        expect(map.get('alice')).toBe(true);
    });
});

describe('validateChatCursor — /api/chat/messages paging guard', () => {
    it('accepts before OR after alone (or neither)', () => {
        expect(validateChatCursor({})).toEqual({ ok: true });
        expect(validateChatCursor({ before: 100 })).toEqual({ ok: true });
        expect(validateChatCursor({ after: 100 })).toEqual({ ok: true });
    });

    it('rejects using both directions at once', () => {
        const r = validateChatCursor({ before: 200, after: 100 });
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.error).toMatch(/either before or after/);
    });

    it('rejects NaN / junk cursors', () => {
        expect(validateChatCursor({ before: NaN }).ok).toBe(false);
        expect(validateChatCursor({ after: Number('abc') }).ok).toBe(false);
        expect(validateChatCursor({ before: null, after: null }).ok).toBe(true);
        expect(validateChatCursor({ before: undefined }).ok).toBe(true);
    });
});

describe('chat_messages shared-chat mirror dedupe (getChatMessages)', () => {
    const files: string[] = [];
    const freshRepo = async () => {
        const p = path.join(os.tmpdir(), `chat-shared-test-${Date.now()}-${files.length}.db`);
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

    // The real shared-chat capture: one message delivered to EVERY room, each
    // mirror with its OWN msg_id but the SAME source_id (= the origin's id).
    // The origin row carries msg_id === source_id (like the observed puddotv
    // row). INSERT OR IGNORE on msg_id never dedupes these — getChatMessages must.
    it('shows a shared message ONCE across a multi-channel feed, attributed to the origin', async () => {
        const repo = await freshRepo();
        await repo.insertChatMessage({ msg_id: 'm1', channel: 'alice', source_id: 'm1', source_room_id: 'r1', message: 'gang vs 4 super hard ai', username: 'sir' });
        await repo.insertChatMessage({ msg_id: 'b1', channel: 'bob', source_id: 'm1', source_room_id: 'r1', message: 'gang vs 4 super hard ai', username: 'sir' });
        await repo.insertChatMessage({ msg_id: 'c1', channel: 'carol', source_id: 'm1', source_room_id: 'r1', message: 'gang vs 4 super hard ai', username: 'sir' });
        await repo.insertChatMessage({ msg_id: 'm2', channel: 'alice', message: 'another thing', username: 'zoe' });

        const rows = await repo.getChatMessages({ channels: ['alice', 'bob', 'carol'], limit: 50 });
        // 2 unique messages (m1 once + m2), never the mirrors b1/c1.
        expect(rows).toHaveLength(2);
        const ids = new Set(rows.map((r: any) => r.msg_id));
        expect(ids.has('b1') || ids.has('c1')).toBe(false);
        // Attribution prefers the true-source (origin) chat.
        expect(rows.find((r: any) => r.source_id === 'm1')?.channel).toBe('alice');
    });

    it('keeps a mirror when only a non-source chat is selected (partial selection still works)', async () => {
        const repo = await freshRepo();
        await repo.insertChatMessage({ msg_id: 'm1', channel: 'alice', source_id: 'm1', source_room_id: 'r1', message: 'hello shared', username: 'sir' });
        await repo.insertChatMessage({ msg_id: 'b1', channel: 'bob', source_id: 'm1', source_room_id: 'r1', message: 'hello shared', username: 'sir' });
        await repo.insertChatMessage({ msg_id: 'm2', channel: 'bob', message: 'bob local', username: 'bob' });

        const rows = await repo.getChatMessages({ channels: ['bob'], limit: 50 });
        expect(rows).toHaveLength(2); // b1 (mirror, its own row) + m2
        expect(rows.map((r: any) => r.msg_id).sort()).toEqual(['b1', 'm2']);
    });

    it('leaves plain (non-shared) messages untouched even across calls', async () => {
        const repo = await freshRepo();
        await repo.insertChatMessage({ msg_id: 'x1', channel: 'alice', message: 'a', username: 'u1' });
        await repo.insertChatMessage({ msg_id: 'x2', channel: 'alice', message: 'b', username: 'u2' });
        await repo.insertChatMessage({ msg_id: 'x3', channel: 'bob', message: 'c', username: 'u3' });
        const rows = await repo.getChatMessages({ channels: ['alice', 'bob'], limit: 50 });
        expect(rows).toHaveLength(3);
        expect(rows.map((r: any) => r.msg_id).sort()).toEqual(['x1', 'x2', 'x3']);
    });
});

describe('chat_users_cache / chat_emote_cache + getChatMessages enrichment', () => {
    const files: string[] = [];
    const freshRepo = async () => {
        const p = path.join(os.tmpdir(), `chat-enrich-test-${Date.now()}-${files.length}.db`);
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

    it('upserts viewer profiles and reports all cached user ids', async () => {
        const repo = await freshRepo();
        await repo.upsertChatUsers([
            { user_id: 'u1', username: 'sir', display_name: 'Sir', avatar_url: 'https://cdn/a.png' },
        ]);
        await repo.upsertChatUsers([
            { user_id: 'u1', username: 'sir', display_name: 'Sir2', avatar_url: 'https://cdn/a2.png' },
            { user_id: 'u2', username: 'zoe', display_name: 'Zoe', avatar_url: null },
        ]);
        const all = await repo.getAllChatUserIds();
        expect(all.map((r: any) => r.user_id).sort()).toEqual(['u1', 'u2']);
    });

    it('attaches cached avatar + display to feed rows; no-op when the cache is empty', async () => {
        const repo = await freshRepo();
        await repo.insertChatMessage({ msg_id: 'a1', channel: 'alice', user_id: 'u1', username: 'sir', display_name: 'Sir', message: 'hello' });
        await repo.insertChatMessage({ msg_id: 'a2', channel: 'alice', user_id: 'u99', username: 'anon', display_name: 'Anon', message: 'hi' });

        // Before the profile exists: no avatar key, stale display untouched.
        const bare = await repo.getChatMessages({ channel: 'alice', limit: 10 });
        expect(bare.every((r: any) => r.avatar === undefined)).toBe(true);

        await repo.upsertChatUsers([{ user_id: 'u1', username: 'sir', display_name: 'Canonical Sir', avatar_url: 'https://cdn/s.png' }]);
        const rows = await repo.getChatMessages({ channel: 'alice', limit: 10 });
        const sir = rows.find((r: any) => r.user_id === 'u1');
        expect(sir.avatar).toBe('https://cdn/s.png');
        expect(sir.chatter_display).toBe('Canonical Sir');
        const anon = rows.find((r: any) => r.user_id === 'u99');
        expect(anon.avatar).toBeUndefined();
    });

    it('emote cache: upsert + lookup by a subset of ids (unknown ids omitted)', async () => {
        const repo = await freshRepo();
        await repo.upsertChatEmotes([
            { emote_id: '25', name: 'LUL', set_id: 'default', image_url: 'https://cdn/lul.png' },
            { emote_id: '33', name: 'Kappa', set_id: 'default', image_url: 'https://cdn/kappa.png' },
        ]);
        const map = await repo.getChatEmotesByIds(['25', '999', '33']);
        expect(map.get('25')).toBe('https://cdn/lul.png');
        expect(map.get('33')).toBe('https://cdn/kappa.png');
        expect(map.has('999')).toBe(false);
        expect(await repo.getChatEmotesByIds([])).toEqual(new Map());
    });
});
