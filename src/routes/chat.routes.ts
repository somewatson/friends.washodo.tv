import { Router } from 'express';
import { Logger } from '../services/logger.service';
import { ChatService, composePanels, sanitizeChannelParam, MAX_CHATS } from '../services/chat.service';

export function createChatRouter(deps: { stateRepo: any, twitch: any, mainApp: any, umamiLocals: () => any }): Router {
    const { stateRepo, twitch, mainApp } = deps;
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
            const panels = composePanels(initial, sharedChats);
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
                initialPanels: panels,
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
    // messages newer than the cursor (live polling). Public and noindexed.
    router.get('/api/chat/messages', async (req, res) => {
        try {
            const channels = typeof req.query.channels === 'string'
                ? String(req.query.channels).split(',').map((s) => s.trim().toLowerCase().replace(/^#/, '')).filter(Boolean)
                : [];
            if (channels.length === 0) return res.json({ items: [], nextBefore: null });
            const limit = Math.min(Math.max(1, Number(req.query.limit) || 100), 200);
            const beforeRowId = req.query.before ? Number(req.query.before) : null;
            const afterRowId = req.query.after ? Number(req.query.after) : null;
            const q = typeof req.query.q === 'string' ? req.query.q : null;
            const items = await stateRepo.getChatMessages({ channels, limit, beforeRowId, afterRowId, q });
            res.json({ items, nextBefore: items.length === limit ? items[items.length - 1].id : null });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to fetch chat history', details: error?.message });
        }
    });

    // Captured chat history (public read API, single channel). Cursor-paginated,
    // optional text search.
    router.get('/api/chat/:channel/messages', async (req, res) => {
        try {
            const channel = String(req.params.channel || '').toLowerCase().replace(/^#/, '');
            const limit = Math.min(Math.max(1, Number(req.query.limit) || 50), 200);
            const beforeRowId = req.query.before ? Number(req.query.before) : null;
            const q = typeof req.query.q === 'string' ? req.query.q : null;
            const items = await stateRepo.getChatMessages({ channel, limit, beforeRowId, q });
            const nextBefore = items.length === limit ? items[items.length - 1].id : null;
            res.json({ items, nextBefore });
        } catch (error: any) {
            res.status(500).json({ error: 'Failed to fetch chat history', details: error?.message });
        }
    });

    return router;
}
