import { DiscordConfig } from './types';
import { UmamiAnalytics } from '../umami.service';
import { Logger } from '../logger.service';
import { buildLiveMessage, buildStatusMessage, buildStreamersMessage, buildUptimeMessage } from '../../utils/streamerList';
import { Smalltalk, loadChatConfig } from '../../utils/smalltalk';
import { YouTubeStateRepository } from '../../youtubeStateRepository';
import { getEnvPrefix } from '../../utils/env';

export class DiscordCommandHandler {
    private smalltalk = new Smalltalk();
    private ytRepo: YouTubeStateRepository | null = null;

    constructor(private stateRepo: any, private twitchClient: any) {}

    async handleCommand(message: any): Promise<void> {
        try {
            if (message.author.bot) return;

            const text = message.content.trim();
            Logger.info('DiscordCommandHandler', `Received message: "${text}" from ${message.author.tag}`);

            if (!text) return;

            // The bot only reacts to messages that are "for" it: a command
            // starting with `!`, or a message that specifically mentions THIS
            // bot by its user ID. Broad mentions (@everyone/@here) and mentions
            // of other users never count as addressing the bot — discord.js
            // resolves those separately, so mentions.users.has(botUser.id) is
            // the reliable check.
            const botUser = message.client.user;
            const isBotMentioned = Boolean(message.mentions?.users?.has(botUser.id));
            const startsWithPrefix = text.startsWith('!');
            const startsWithMention = text.startsWith('<@');

            if (!startsWithPrefix && !isBotMentioned) {
                // Friendly chat-back for short greetings/pleasantries. Scope +
                // cooldown come from the admin "/warden/bot" chat-rule settings.
                // Greetings the bot actually answers ARE logged (command="greeting")
                // so the interaction log reflects every reply; general chat that
                // doesn't match is never logged.
                try {
                    const chatConfig = await loadChatConfig(this.stateRepo);
                    this.smalltalk.configure(chatConfig);
                    const mentionsOther = /<@|\b@(everyone|here)\b/i.test(text);
                    const channelKey = message.guild?.id || 'DM';
                    if (chatConfig.enabled && chatConfig.scope === 'any' && !mentionsOther) {
                        const chat = this.smalltalk.maybeReply(text, channelKey);
                        if (chat) {
                            await message.reply(chat);
                            await this.stateRepo.saveDiscordLog({
                                username: message.author.tag,
                                guild_name: message.guild?.name || 'DM',
                                channel_name: message.channel?.name || 'DM',
                                content: text,
                                command: 'greeting',
                            }).catch((error: any) => Logger.debug('DiscordCommandHandler', `Greeting log failed: ${error.message}`));
                        }
                    }
                } catch (error: any) {
                    Logger.debug('DiscordCommandHandler', `Chat-back skipped: ${error.message}`);
                }
                return;
            }

            const parts = text.split(/\s+/);

            // Log Discord interaction to Database (bot-directed only).
            await this.stateRepo.saveDiscordLog({
                username: message.author.tag,
                guild_name: message.guild?.name || 'DM',
                channel_name: message.channel?.name || 'DM',
                content: text,
                command: startsWithPrefix
                    ? parts[0]
                    : (parts.find((p: string) => p.startsWith('!')) || 'mention')
            });

            // Run commands only for explicit triggers at the START of the
            // message: `!cmd` or a leading mention such as `<@id> !streamers`.
            // A mid-sentence mention is logged for the audit trail but not answered.
            if (!startsWithPrefix && !startsWithMention) return;

            const lowerParts = parts.map((p: string) => p.toLowerCase());

            // Track bot-directed interactions in Umami (after the trigger
            // guard, aligning with the privacy note on /discord-setup: the bot
            // does not monitor general conversations). Only the trigger word is
            // reported — never the full message content.
            const triggerWord = parts[0] || '';
            UmamiAnalytics.trackEvent('Discord Chat', {
                user: message.author.tag,
                guild: message.guild?.name || 'DM',
                channel: message.channel?.name || 'DM',
                command: triggerWord.startsWith('<@') ? 'mention' : triggerWord || 'unknown',
            }, { url: '/discord/chat' })
                .catch(err => Logger.error('Umami', `Discord chat tracking failed: ${err.message}`));

            const commandKeywords = ['help', 'status', 'streamers', 'live', 'check', 'uptime', 'schedule', 'digest', 'setup', 'privacy'];
            let commandIndex = -1;
            let matchedKeyword = '';

            for (let i = 0; i < lowerParts.length; i++) {
                const word = lowerParts[i];
                if (!word) continue;
                const cleanWord = word.startsWith('!') ? word.slice(1) : word;
                if (commandKeywords.includes(cleanWord)) {
                    commandIndex = i;
                    matchedKeyword = cleanWord;
                    break;
                }
            }

            if (commandIndex === -1) {
                if (isBotMentioned) {
                    // "@washodoward hi"-style message: chat back if the greeting
                    // rules match (any scope), otherwise the generic hint.
                    try {
                        const chatConfig = await loadChatConfig(this.stateRepo);
                        this.smalltalk.configure(chatConfig);
                        const chat = this.smalltalk.maybeReply(text, message.guild?.id || 'DM');
                        if (chatConfig.enabled && chat) { await message.reply(chat); return; }
                    } catch { /* fall through to the hint */ }
                    Logger.info('DiscordCommandHandler', 'Bot mentioned but no command found.');
                    await message.reply(`I heard you mention me, but I don't recognize a command. Try \`!help\`.`);
                }
                return;
            }

            const command = `!${matchedKeyword}`;
            const args = parts.slice(commandIndex + 1);
            Logger.info('DiscordCommandHandler', `Matched command: ${command} with args: ${args}`);

            if (command === '!help') {
                await message.reply(`🤖 **Bot Help Menu**
- \`!status\`: Bot health + tracking summary
- \`!streamers\`: Show all tracked streamers and their status
- \`!live\`: Who is live right now
- \`!check <username>\`: Check a specific streamer
- \`!uptime <username>\`: How long a streamer has been live
- \`!schedule\`: View the current stream schedule
- \`!digest\`: Show the most recent YouTube digest
- \`!setup\`: Automatically create the announcement channel
- \`!privacy\`: Bot privacy policy & terms
- \`!help\`: Show this menu`);
            } else if (command === '!privacy') {
                const site = process.env.BASE_URL || 'https://friends.washodo.tv';
                await message.reply(`🔒 **Privacy & Terms**
• Privacy Policy: ${site}/privacy
• Terms of Service: ${site}/terms

Washodo Ward only stores what it needs to run — server/channel configuration and logs of bot-directed commands. General conversation is never read or stored.`);
            } else if (command === '!status') {
                const statusMessage = await buildStatusMessage(this.stateRepo, this.twitchClient);
                await message.reply(statusMessage);
            } else if (command === '!schedule') {
                const setting = await this.stateRepo.getBotSetting('schedule_text');
                const schedule = setting?.value || 'No schedule configured.';
                await message.reply(`📅 **Current Schedule**
${schedule}`);
            } else if (command === '!digest') {
                await this.handleDigest(message);
            } else if (command === '!streamers') {
                await this.handleListStreamers(message);
            } else if (command === '!live') {
                await this.handleListLive(message);
            } else if (command === '!check') {
                if (args.length === 0) {
                    await message.reply('❌ Please provide a username. Usage: `!check <username>`');
                    return;
                }
                await this.handleCheckStreamer(args[0], message);
            } else if (command === '!uptime') {
                if (args.length === 0) {
                    await message.reply('❌ Please provide a username. Usage: `!uptime <username>`');
                    return;
                }
                await this.handleCheckUptime(args[0], message);
            } else if (command === '!setup') {
                await this.handleSetup(message);
            }
        } catch (error: any) {
            Logger.error('DiscordCommandHandler', `Error handling command: ${error.message}`);
            try {
                await message.reply('❌ An internal error occurred while processing your command.');
            } catch (replyError: any) {
                Logger.error('DiscordCommandHandler', `Failed to send error reply: ${replyError.message}`);
            }
        }
    }

    private async handleSetup(message: any): Promise<void> {
        try {
            const guild = message.guild;
            if (!guild) {
                await message.reply('❌ This command can only be used in a server.');
                return;
            }

            await message.reply('⚙️ Setting up the announcement channel...');

            const channel = await guild.channels.create({
                name: '📯-ward-bot',
                type: 0,
                topic: 'Official Twitch notifications for the Washodo community.',
            });

            await this.stateRepo.saveDiscordIntegration(
                guild.id,
                channel.id,
                message.author.id
            );

            await channel.send(`✅ **Channel created!** I will now post notifications in this channel.
Managed by: <@${message.author.id}>`);
            await message.reply(`✅ Success! I've created the channel <#${channel.id}>.`);

        } catch (error) {
            Logger.error('DiscordNotifier', 'Setup error:', error);
            await message.reply('❌ Failed to create the announcement channel. Please ensure I have the `Manage Channels` permission.');
        }
    }

    private async getYtRepo(): Promise<YouTubeStateRepository> {
        if (!this.ytRepo) {
            this.ytRepo = new YouTubeStateRepository();
            await this.ytRepo.init();
        }
        return this.ytRepo;
    }

    /**
     * `!digest` — replay the MOST RECENT digest that was actually sent (the
     * `youtube_digest_log` row recorded by sendDigest when it delivered items).
     * Read-only: never consumes the pending queue and never re-sends, so the
     * scheduled daily digest is unaffected.
     */
    private async handleDigest(message: any): Promise<void> {
        try {
            const repo = await this.getYtRepo();
            const last = await repo.getLastDigest();
            if (!last || !last.items?.length) {
                await message.reply('📅 No YouTube digest has been sent yet.');
                return;
            }

            const lines = last.items.map((i: any) =>
                `- **${i.title || 'Untitled video'}** — ${i.url || ''} (${i.channel_name || i.channel_id || ''})`);

            // Discord text messages are capped at 2000 chars; drop whole lines
            // past the cap and say how many were hidden.
            const CAP = 1900;
            let shown = lines;
            let used = 0;
            const fitting: string[] = [];
            for (const line of lines) {
                if (used + line.length + 1 > CAP) break;
                fitting.push(line);
                used += line.length + 1;
            }
            const hidden = lines.length - fitting.length;
            shown = fitting;
            if (hidden > 0) shown = shown.concat(`…and ${hidden} more`);

            await message.reply(`${getEnvPrefix()}📅 **YouTube Digest**\n${shown.join('\n')}`);
        } catch (error: any) {
            Logger.error('DiscordNotifier', 'Error fetching digest:', error);
            await message.reply('❌ Error fetching the latest YouTube digest.');
        }
    }

    private async handleListStreamers(message: any): Promise<void> {
        if (!this.twitchClient) {
            await message.reply('❌ Twitch client not initialized.');
            return;
        }

        try {
            const response = await buildStreamersMessage(this.stateRepo, this.twitchClient);
            if (response === null) {
                await message.reply('No streamers are currently being tracked.');
                return;
            }
            await message.reply(response);
        } catch (error) {
            Logger.error('DiscordNotifier', 'Error listing streamers:', error);
            await message.reply('❌ Error fetching streamer statuses.');
        }
    }

    private async handleListLive(message: any): Promise<void> {
        if (!this.twitchClient) {
            await message.reply('❌ Twitch client not initialized.');
            return;
        }

        try {
            const response = await buildLiveMessage(this.stateRepo, this.twitchClient);
            if (response === null) {
                await message.reply('💤 Nobody is live right now.');
                return;
            }
            await message.reply(response);
        } catch (error) {
            Logger.error('DiscordNotifier', 'Error listing live streamers:', error);
            await message.reply('❌ Error fetching live statuses.');
        }
    }

    private async handleCheckStreamer(username: string, message: any): Promise<void> {
        if (!this.twitchClient) {
            await message.reply('❌ Twitch client not initialized.');
            return;
        }

        try {
            const liveStreams = await this.twitchClient.getStreamStatus([username]);
            const stream = liveStreams[0];

            if (stream) {
                await message.reply(`🔴 **${stream.user_name}** is currently LIVE!
Title: ${stream.title || 'No title provided'}
Link: https://twitch.tv/${stream.user_login}`);
            } else {
                await message.reply(`⚪ **${username}** is currently offline.`);
            }
        } catch (error) {
            Logger.error('DiscordNotifier', 'Error checking streamer:', error);
            await message.reply(`❌ Error checking status for ${username}.`);
        }
    }

    private async handleCheckUptime(username: string, message: any): Promise<void> {
        if (!this.twitchClient) {
            await message.reply('❌ Twitch client not initialized.');
            return;
        }

        try {
            const response = await buildUptimeMessage(this.twitchClient, username);
            await message.reply(response);
        } catch (error) {
            Logger.error('DiscordNotifier', 'Error checking uptime:', error);
            await message.reply(`❌ Error checking uptime for ${username}.`);
        }
    }
}
