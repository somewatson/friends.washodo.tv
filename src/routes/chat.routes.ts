import { Router } from 'express';
import { Logger } from '../services/logger.service';
import { ChatService, sanitizeChannelParam, validateChatCursor, MAX_CHATS } from '../services/chat.service';

export function createChatRouter(deps: { stateRepo: any, twitch: any, mainApp: any, umamiLocals: () => any }): Router {
    const { stateRepo, twitch } = deps;
    const umamiLocals = deps.umamiLocals || (() => ({}));
    const router = Router();
    const chat = new ChatService(stateRepo, twitch);

    const getEnv = () => process.env.APP_ENV || 'development';

    const renderError = (res: any, title: string, description: string, body: string, status = 500) => {
        res.status(status).render('message', { title, description, body, env: getEnv(), ...umamiLocals(), bodyAttrs: '' });
    };

    // Combined chat page. ?channels=alice,bob,carol is the canonical shareable
    // URL; the server renders that selection immediately (bookmark/no-JS
    // friendly), the client restores the last selection from the wardo_chat
    // cookie when no ?channels= is present.
    router.get('/chat', async (req, res) => {
        try {
            const streamers = await chat.getStreamers();
            const known = new Set(streamers.map((s: any) => s.username));
            const initial = sanitizeChannelParam(typeof req.query.channels === 'string' ? req.query.channels : undefined, known);
            const sharedChats = await chat.detectSharedChats(streamers);
            const parentHost = String(req.headers.host || req.hostname || 'friends.washodo.tv');

            res.render('chat', {
                title: 'Chat | Washodo Community Chat',
                description: 'Combine up to 12 Washodo friend chats in one window — bookmarkable and shareable.',
                env: getEnv(),
                ...umamiLocals(),
                bodyAttrs: ' data-loaded="true" data-route="chat"',
                activeNav: 'chat',
                streamers,
                sharedChats,
                initialChannels: initial,
                maxChats: MAX_CHATS,
                parentHost,
            });
        } catch (error: any) {
            Logger.error('Chat', `Error rendering /chat | Context: ${error?.message}`, error);
            renderError(res, 'Something went wrong', 'Failed to load the chat page.', 'An unexpected error occurred while loading the chat page.');
        }
    });

    // Captured chat history — combined query across several channels (the
    // unified /chat feed). Cursor-paginated; ?after=<rowid> returns only
    // messages newer than the cursor (live polling). Public + noindexed. Never
    // cached — it IS the live feed. Shared-chat mirrors are collapsed server-side
    // (see getChatMessages), so one message is never shown once per room.
    router.get('/api/chat/messages', async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store');
            const channels = typeof req.query.channels === 'string'
                ? String(req.query.channels).split(',').map((s) => s.trim().toLowerCase().replace(/^#/, '')).filter(Boolean)
                : [];
            if (channels.length === 0) return res.json({ items: [], nextBefore: null });
            const limit = Math.min(Math.max(1, Number(req.query.limit) || 100), 200);
            const cursor = validateChatCursor({
                before: req.query.before != null ? Number(req.query.before) : null,
                after: req.query.after != null ? Number(req.query.after) : null,
            });
            if (!cursor.ok) return res.status(400).json({ error: cursor.error });
            const beforeRowId = req.query.before != null ? Number(req.query.before) : null;
            const afterRowId = req.query.after != null ? Number(req.query.after) : null;
            const q = typeof req.query.q === 'string' ? req.query.q : null;
            const items = await stateRepo.getChatMessages({ channels, limit, beforeRowId, afterRowId, q });
            // Resolve every emote id referenced on this page (the IRC tags only
            // carry emote IDs; the runner caches the CDN image URLs). Only ids
            // actually shown are attached, so the payload stays tiny.
            const emoteIds = new Set<string>();
            if (items.length) {
                for (const it of items) {
                    const raw = it?.emotes;
                    if (!raw) continue;
                    try {
                        const parsed = JSON.parse(String(raw));
                        if (parsed && typeof parsed === 'object') for (const id of Object.keys(parsed)) emoteIds.add(id);
                    } catch { /* invalid emote JSON — ignore */ }
                }
            }
            const emotes: Record<string, string> = {};
            if (emoteIds.size) {
                const map = await stateRepo.getChatEmotesByIds([...emoteIds]);
                for (const [id, url] of map) emotes[id] = url;
            }
            res.json({ items, nextBefore: items.length === limit ? items[items.length - 1].id : null, emotes });
        } catch (error: any) {
            Logger.warn('Chat', `Failed to fetch chat history | Context: ${error?.message}`);
            res.status(500).json({ error: 'Failed to fetch chat history' });
        }
    });

    return router;
}
