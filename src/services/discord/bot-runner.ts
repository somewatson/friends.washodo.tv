import express from 'express';
import { Client, GatewayIntentBits, EmbedBuilder } from 'discord.js';
import { DiscordSessionManager } from './session.manager';
import { DiscordCommandHandler } from './command.handler';
import { reconcileChannels, discordJsSetupProvider } from './channel.setup';
import { parseDiscordRoleIds } from '../../utils/discordSetup';
import { getEnvPrefix } from '../../utils/env';
import { Logger } from '../../services/logger.service';
import { MattermostNotifier } from '../mattermost.notifier';
import { ErrorReporter } from '../error.reporter';
import { DiscordConfig } from './types';
import { StreamerStateRepository } from '../../streamerStateRepository';
import { TwitchClient } from '../../clients/twitch.client';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config();

const PORT = process.env.DISCORD_BOT_PORT || 3001;
const app = express();
app.use(express.json());

// Bound Discord API calls so a stalled gateway request can't hang the
// container healthcheck or the admin panel's guild/channel lookups.
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
    return Promise.race([
        p,
        new Promise<T>((_, reject) => setTimeout(() => reject(new Error('Discord API request timed out')), ms))
    ]);
}

const stateRepo = new StreamerStateRepository();
const twitchClient = new TwitchClient({ 
    clientId: process.env.TWITCH_CLIENT_ID || '', 
    clientSecret: process.env.TWITCH_CLIENT_SECRET || '' 
});

const commandHandler = new DiscordCommandHandler(stateRepo, twitchClient);
const sessionManager = new DiscordSessionManager(stateRepo, commandHandler);

// Internal API to trigger notifications
app.post('/send', async (req, res) => {
    const { token, channelId, embed } = req.body;
    if (!token || !channelId || !embed) {
        return res.status(400).json({ error: 'Missing token, channelId, or embed data' });
    }

    const client = sessionManager.clients.get(token);
    if (!client) {
        return res.status(404).json({ error: 'Bot client not found for provided token' });
    }

    try {
        const channel = await withTimeout(client.channels.fetch(channelId), 10000);
        if (!channel || !channel.isTextBased()) {
            throw new Error('Channel not found or not text-based');
        }

        const discordEmbed = new EmbedBuilder()
            .setColor(embed.color || 0x000000)
            .setTitle(embed.title)
            .setDescription(embed.description)
            .setThumbnail(embed.thumbnail || null)
            .setTimestamp();

        // Optional full-anatomy fields (see docs/discord-mattermost-messaging.md):
        // url (title link), image, author, footer, and labelled fields.
        if (embed.url) discordEmbed.setURL(String(embed.url).slice(0, 2000));
        if (embed.image?.url) discordEmbed.setImage(String(embed.image.url).slice(0, 2000));
        if (embed.footer?.text) {
            discordEmbed.setFooter(
                embed.footer.iconURL
                    ? { text: String(embed.footer.text).slice(0, 2048), iconURL: String(embed.footer.iconURL) }
                    : { text: String(embed.footer.text).slice(0, 2048) },
            );
        }
        if (embed.author?.name) {
            discordEmbed.setAuthor(
                embed.author.iconURL
                    ? { name: String(embed.author.name).slice(0, 256), iconURL: String(embed.author.iconURL) }
                    : { name: String(embed.author.name).slice(0, 256) },
            );
        }
        if (Array.isArray(embed.fields)) {
            for (const f of embed.fields.slice(0, 25)) {
                if (!f || (!f.name && f.value === undefined)) continue;
                discordEmbed.addFields({
                    name: String(f.name || '').slice(0, 256),
                    value: String(f.value || '—').slice(0, 1024),
                    inline: Boolean(f.inline),
                });
            }
        }

        await (channel as any).send({ embeds: [discordEmbed] });
        stateRepo.bumpNotificationVolume('discord', 'message').catch(() => { /* non-critical */ });
        res.json({ success: true });
    } catch (error: any) {
        Logger.error('BotRunner', `Send error: ${error.message}`);
        res.status(500).json({ error: error.message });
    }
});

app.get('/channel/:channelId', async (req, res) => {
    const { channelId } = req.params;
    const { token } = req.query;

    const client = sessionManager.clients.get(token as string);
    if (!client) return res.status(404).json({ error: 'Bot not found' });

    try {
        const channel = await withTimeout(client.channels.fetch(channelId), 10000);
        if (!channel) throw new Error('Channel not found');
        
        const guild = (channel as any).guild;
        const name = (channel as any).name;

        res.json({
            guildName: guild?.name || 'Unknown Guild',
            channelName: name || 'Unknown Channel'
        });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/guild/:guildId', async (req, res) => {
    const { guildId } = req.params;
    const { token } = req.query;

    const client = sessionManager.clients.get(token as string);
    if (!client) return res.status(404).json({ error: 'Bot not found' });

    try {
        const guild = await withTimeout(client.guilds.fetch(guildId), 10000);
        if (!guild) throw new Error('Guild not found');

        res.json({
            name: guild.name,
            memberCount: guild.memberCount,
            icon: guild.iconURL() || null
        });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

// The server's chat-able text channels ({id, name}, sorted) — used by the
// warden "Per-server overrides" channel picker. Threads/forums and voice are
// excluded (the bot only chats back in live text channels).
app.get('/guild/:guildId/channels', async (req, res) => {
    const { guildId } = req.params;
    const { token } = req.query;

    const client = sessionManager.clients.get(token as string);
    if (!client) return res.status(404).json({ error: 'Bot not found' });

    try {
        const guild = await withTimeout(client.guilds.fetch(guildId), 10000);
        if (!guild) throw new Error('Guild not found');
        const channels = (guild.channels.cache || new Map()).map((c: any) => ({
            id: String(c.id),
            name: String(c.name || ''),
            type: Number(c.type),
        }));
        // Guild text (0) + announcement (5) channels only — no threads/forums
        // (types 10-15), no voice (2), no categories (4).
        const text = channels
            .filter((c: any) => c.type === 0 || c.type === 5)
            .sort((a: any, b: any) => String(a.name).localeCompare(String(b.name), undefined, { sensitivity: 'base' }))
            .map((c: any) => ({ id: c.id, name: c.name }));
        res.json({ channels: text });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/create-channel', async (req, res) => {
    const { guildId, name, topic } = req.body || {};
    const channelName = String(name || '📯-ward-bot').trim();
    const channelTopic = String(topic || 'Official Twitch notifications for the Washodo community.').trim();
    // Use the first available bot to manage channels
    const client = sessionManager.clients.values().next().value;
    if (!client) return res.status(500).json({ error: 'No bots online to create channel' });

    try {
        const guild = await withTimeout(client.guilds.fetch(guildId), 10000);
        if (!guild) throw new Error('Guild not found');

        const channels = await withTimeout(guild.channels.fetch(), 10000);
        const existing = channels.find((c: any) => c?.name === channelName && (c?.type === 0 || c?.type === 5));
        if (existing) return res.json({ channelId: existing.id });

        let channel;
        try {
            channel = await withTimeout(guild.channels.create({
                name: channelName,
                type: 5, // Announcement channel
                topic: channelTopic,
            }), 10000);
        } catch (e) {
            // Fallback to text channel if announcement channels aren't supported
            channel = await withTimeout(guild.channels.create({
                name: channelName,
                type: 0,
                topic: channelTopic,
            }), 10000);
        }

        res.json({ channelId: channel.id });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

// Reconcile a guild's two channels (live + digest), idempotent. Applies the
// staff-only posting lock when the guild's row has it on — or when the guild
// has NO row yet (new setups default to locked per the Warden decision log).
app.post('/setup-channels', async (req, res) => {
    const { guildId, storedLiveId, token } = req.body || {};
    // Prefer the integration's own bot token (the bot invited to that guild);
    // fall back to the first connected bot for legacy/global setups.
    const client = token ? sessionManager.clients.get(token) : sessionManager.clients.values().next().value;
    if (!client) return res.status(500).json({ error: 'No bots online' });
    try {
        const guild = await withTimeout(client.guilds.fetch(guildId), 10000);
        if (!guild) throw new Error('Guild not found');
        const existing = await stateRepo.getDiscordIntegration(guildId).catch(() => null);
        const isNew = !existing;
        const lockEnabled = isNew ? true : Boolean(existing?.lock_channels);
        const modRoleIds = parseDiscordRoleIds(existing?.mod_role_ids);
        const result = await reconcileChannels(discordJsSetupProvider(guild), {
            storedLiveId: storedLiveId || undefined,
            lock: { enabled: lockEnabled, allowRoleIds: modRoleIds },
        });
        // New guilds are created locked — persist that so every later setup
        // (and the Warden toggle) reads the same truth. Only persist when the
        // lock actually applied; a refused lock (missing MANAGE_ROLES) leaves
        // the flag off and the setup reply carries result.lockError.
        if (isNew && result.lockApplied) await stateRepo.setDiscordLock(guildId, true, '').catch(() => { /* non-critical */ });
        res.json({ guildId, ...result });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

// Turn the staff-only posting lock ON now (toggle): resolves the two channels
// (idempotent — stored ids → by-name → create) and applies the overrides.
app.post('/lock-channels', async (req, res) => {
    const { guildId, roleIds, token } = req.body || {};
    const client = token ? sessionManager.clients.get(token) : sessionManager.clients.values().next().value;
    if (!client) return res.status(500).json({ error: 'No bots online' });
    try {
        const guild = await withTimeout(client.guilds.fetch(guildId), 10000);
        if (!guild) throw new Error('Guild not found');
        const integration = await stateRepo.getDiscordIntegration(guildId).catch(() => null);
        const result = await reconcileChannels(discordJsSetupProvider(guild), {
            storedLiveId: integration?.channel_id || undefined,
            lock: { enabled: true, allowRoleIds: parseDiscordRoleIds(roleIds ?? integration?.mod_role_ids) },
        });
        res.json({ guildId, ...result });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

// Turn the staff-only posting lock OFF: resolves the two channels, then clears
// only the lock's own permission bits (anything else survives).
app.post('/unlock-channels', async (req, res) => {
    const { guildId, roleIds, token } = req.body || {};
    const client = token ? sessionManager.clients.get(token) : sessionManager.clients.values().next().value;
    if (!client) return res.status(500).json({ error: 'No bots online' });
    try {
        const guild = await withTimeout(client.guilds.fetch(guildId), 10000);
        if (!guild) throw new Error('Guild not found');
        const integration = await stateRepo.getDiscordIntegration(guildId).catch(() => null);
        const result = await reconcileChannels(discordJsSetupProvider(guild), {
            storedLiveId: integration?.channel_id || undefined,
        });
        const provider = discordJsSetupProvider(guild);
        await provider.unlockChannels!([result.liveChannelId, result.announcementsChannelId], parseDiscordRoleIds(roleIds ?? integration?.mod_role_ids));
        res.json({ guildId, ...result, locked: false });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

// Recent messages for the Warden "Messages" viewer (bounded; never raw
// message objects — the panel only ever sees plain fields).
app.get('/channel/:channelId/messages', async (req, res) => {
    const { channelId } = req.params;
    const { token } = req.query;
    const limit = Math.min(Number(req.query.limit) || 25, 50);

    const client = sessionManager.clients.get(token as string);
    if (!client) return res.status(404).json({ error: 'Bot not found' });

    try {
        const channel = await withTimeout(client.channels.fetch(channelId), 10000);
        if (!channel || !channel.isTextBased()) throw new Error('Channel not found or not text-based');
        const fetched: any = await withTimeout((channel as any).messages.fetch({ limit }) as Promise<any>, 10000);
        const messages = Array.from(fetched.values())
            .filter(Boolean)
            .map((m: any) => ({
                id: String(m.id),
                authorId: String(m.author?.id || ''),
                authorName: m.author?.globalName || m.author?.username || 'Unknown',
                authorAvatar: m.author?.displayAvatarURL?.() || null,
                content: String(m.content || ''),
                sentAt: new Date(m.createdTimestamp || m.createdAt).toISOString(),
                pinned: Boolean(m.pinned),
                hasEmbeds: Array.isArray(m.embeds) && m.embeds.length > 0,
            }));
        res.json({ channelId, channelName: String((channel as any).name || ''), messages });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

// Delete a single message from the Warden "Messages" viewer. Individual delete
// works at any age (bulk is 14-day-capped; not needed to clean up one post).
app.post('/channel/:channelId/messages/:messageId/delete', async (req, res) => {
    const { channelId, messageId } = req.params;
    const { token } = req.body || {};
    const client = token ? sessionManager.clients.get(token) : sessionManager.clients.values().next().value;
    if (!client) return res.status(500).json({ error: 'No bots online' });
    try {
        const channel = await withTimeout(client.channels.fetch(channelId), 10000);
        if (!channel || !channel.isTextBased()) throw new Error('Channel not found or not text-based');
        const message: any = await withTimeout((channel as any).messages.fetch(messageId) as Promise<any>, 10000);
        if (!message) throw new Error('Message not found');
        await withTimeout(message.delete(), 10000);
        res.json({ ok: true, channelId, messageId });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

// Rename a channel (id preserved; a name match is a no-op).
app.post('/channel/:channelId/rename', async (req, res) => {
    const { name } = req.body || {};
    const newName = String(name || '').trim();
    if (!newName) return res.status(400).json({ error: 'Missing name' });
    const client = sessionManager.clients.values().next().value;
    if (!client) return res.status(500).json({ error: 'No bots online' });
    try {
        const channel: any = await withTimeout(client.channels.fetch(req.params.channelId), 10000);
        if (!channel) throw new Error('Channel not found');
        if (channel.name !== newName) {
            await withTimeout(channel.setName(newName), 10000);
        }
        res.json({ channelId: channel.id, name: newName });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

// Delete a bot-created channel. Only used by the Warden "Remove & delete
// channels" integration-removal flow — never as a standalone action.
app.post('/channel/:channelId/delete', async (req, res) => {
    const client = sessionManager.clients.values().next().value;
    if (!client) return res.status(500).json({ error: 'No bots online' });
    try {
        const channel: any = await withTimeout(client.channels.fetch(req.params.channelId), 10000);
        if (!channel) throw new Error('Channel not found');
        await withTimeout(channel.delete(), 10000);
        res.json({ deleted: true });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

// Resolve a user ID → username (the admin panel's "verify owner ID" helper).
app.get('/user/:userId', async (req, res) => {
    const client = sessionManager.clients.values().next().value;
    if (!client) return res.status(500).json({ error: 'No bots online' });
    try {
        const user: any = await withTimeout(client.users.fetch(req.params.userId), 10000);
        if (!user) throw new Error('User not found');
        res.json({ userId: user.id, username: user.username || '', globalName: user.globalName || user.displayName || '' });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/status', (req, res) => {
    const bots = Array.from(sessionManager.clients.entries()).map(([token, client]) => ({
        tag: client.user?.tag,
        id: client.user?.id,
        avatar: client.user?.displayAvatarURL(),
        status: client.user?.presence?.status || 'online',
        presence: client.user?.presence?.status || 'online'
    }));
    res.json({ 
        status: 'online', 
        botCount: sessionManager.clients.size,
        bots 
    });
});

app.post('/restart', (req, res) => {
    Logger.info('BotRunner', 'Restart requested. Exiting process for Docker restart...');
    res.json({ success: true, message: 'Restarting Bot Runner...' });
    // Delay exit slightly to allow response to be sent
    setTimeout(() => process.exit(1), 1000);
});

async function bootstrap() {
    const env = getEnvPrefix();
    Logger.info('BotRunner', 'Bootstrapping Discord Bot Runner...');

    // Start the internal API FIRST so the container healthcheck (GET /status)
    // measures runner liveness only, not Discord connectivity. The Discord
    // login below can be slow (gateway retries/backoff) or fail entirely
    // (bad token, no egress) - neither should block /status.
    const server = app.listen(PORT, () => {
        Logger.info('BotRunner', `Internal API listening on port ${PORT}`);
    });

    try {
        await stateRepo.init();
        // Surface this process's errors to the Mattermost 'errors' channel
        // (throttled): every ERROR-level log line. The process already has its
        // own uncaught-exception → safe-exit handler, so we only forward logs.
        ErrorReporter.init(new MattermostNotifier(stateRepo));
        Logger.forwardErrorsTo((type, message) => {
            if (type === 'MattermostNotifier' || type === 'ErrorReporter') return;
            ErrorReporter.report(type, message);
        });
        const integrations = await stateRepo.getDiscordIntegrations();
        const configs: DiscordConfig[] = integrations.map((i: any) => ({
            token: i.bot_token || process.env.DISCORD_BOT_TOKEN,
            channelId: i.channel_id,
            isActive: Boolean(i.is_active),
            notifyTwitch: Boolean(i.notify_twitch),
            notifyYoutube: Boolean(i.notify_youtube)
        })).filter((c: any) => c.token && c.channelId) as DiscordConfig[];

        // All Discord integrations come from the database (managed in the
        // Warden panel); the legacy DISCORD_BOTS env fallback has been removed.
        const uniqueConfigs = Array.from(new Map(configs.map(c => [c.channelId, c])).values());

        await sessionManager.start(uniqueConfigs);
    } catch (error) {
        Logger.error('BotRunner', 'Bootstrap failed:', error);
        try { server.close(); } catch { /* ignore */ }
        process.exit(1);
    }
}

bootstrap();
