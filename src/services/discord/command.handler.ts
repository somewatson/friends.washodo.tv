import { EmbedBuilder } from 'discord.js';
import { DiscordConfig } from './types';
import { UmamiAnalytics } from '../umami.service';
import { Logger } from '../logger.service';
import { Smalltalk, loadChatConfig, classifyReply, gifUrlFor, ChatConfig } from '../../utils/smalltalk';
import { respondToCommand } from '../command.responder';
import { reconcileChannels, discordJsSetupProvider } from './channel.setup';
import { hasDiscordManagePerms, isDiscordSetupOwner, parseDiscordOwnerIds, parseDiscordRoleIds, SETUP_OWNERS_SETTING_KEY } from '../../utils/discordSetup';

export class DiscordCommandHandler {
    private smalltalk = new Smalltalk();

    constructor(private stateRepo: any, private twitchClient: any) {}

    /** Unprompted chat-back gate: the global "any channel" toggle on, then the
     *  server's allowlist — 'none' → nowhere; a list → only those channels;
     *  unset → anywhere. Direct mentions are NOT gated by the allowlist. */
    private chatAllowedInChannel(cfg: ChatConfig, message: any): boolean {
        if (!cfg.channels) return false;
        if (cfg.discordChannels === 'none') return false;
        if (Array.isArray(cfg.discordChannels)) {
            const id = String(message.channelId || message.channel?.id || '');
            return cfg.discordChannels.includes(id);
        }
        return true;
    }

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
                // Friendly chat-back for short greetings/pleasantries. Two
                // independent knobs + a server channel allowlist come from the
                // admin "/warden/bot" chat-rule settings. Greetings the bot
                // actually answers ARE logged (command="greeting") so the
                // interaction log reflects every reply; general chat that
                // doesn't match is never logged.
                try {
                    const chatConfig = await loadChatConfig(this.stateRepo, { guildId: message.guild?.id });
                    this.smalltalk.configure(chatConfig);
                    const mentionsOther = /<@|\b@(everyone|here)\b/i.test(text);
                    const channelKey = message.guild?.id || 'DM';
                    if (chatConfig.enabled && this.chatAllowedInChannel(chatConfig, message) && !mentionsOther) {
                        const chat = this.smalltalk.maybeReply(text, channelKey);
                        if (chat) {
                            // Attach the matching reaction GIF (per /warden/bot
                            // uploads + mode). Discord has no markdown-image
                            // support, so the GIF rides in the embed's image
                            // field — it renders as the image with no visible
                            // URL text. Commands skip it entirely.
                            const replyType = classifyReply(chat);
                            const gifUrl = replyType ? gifUrlFor(chatConfig, replyType) : null;
                            if (gifUrl) {
                                const gifEmbed = new EmbedBuilder()
                                    .setColor(0xa970ff)
                                    .setImage(gifUrl);
                                await message.reply({ content: chat, embeds: [gifEmbed] });
                            } else {
                                await message.reply(chat);
                            }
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

            const commandKeywords = ['help', 'status', 'streamers', 'live', 'check', 'uptime', 'schedule', 'digest', 'setup', 'support', 'privacy'];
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
                    // "@washodoward hi"-style message: chat back when the bot is
                    // directly mentioned (the independent `mentioned` knob),
                    // otherwise the generic hint. Mentioned greetings are NOT
                    // gated by the per-server channel allowlist.
                    try {
                        const chatConfig = await loadChatConfig(this.stateRepo, { guildId: message.guild?.id });
                        this.smalltalk.configure(chatConfig);
                        const chat = this.smalltalk.maybeReply(text, message.guild?.id || 'DM');
                        if (chatConfig.enabled && chatConfig.mentioned && chat) {
                            // Embed image (no markdown-image support on Discord).
                            const replyType = classifyReply(chat);
                            const gifUrl = replyType ? gifUrlFor(chatConfig, replyType) : null;
                            if (gifUrl) {
                                const gifEmbed = new EmbedBuilder()
                                    .setColor(0xa970ff)
                                    .setImage(gifUrl);
                                await message.reply({ content: chat, embeds: [gifEmbed] });
                            } else {
                                await message.reply(chat);
                            }
                            return;
                        }
                    } catch { /* fall through to the hint */ }
                    Logger.info('DiscordCommandHandler', 'Bot mentioned but no command found.');
                    await message.reply(`I heard you mention me, but I don't recognize a command. Try \`!help\`.`);
                }
                return;
            }

            const command = `!${matchedKeyword}`;
            const args = parts.slice(commandIndex + 1);
            Logger.info('DiscordCommandHandler', `Matched command: ${command} with args: ${args}`);

            // `!setup` is a Discord-only side-effect command (creates the
            // announcement channel); everything else goes through the shared
            // command responder so all platforms reply identically.
            if (command === '!setup') {
                await this.handleSetup(message);
            } else {
                const reply = await respondToCommand('discord', command, args, {
                    stateRepo: this.stateRepo,
                    twitch: this.twitchClient,
                });
                if (reply) await message.reply(reply);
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
            const authorId = String(message.author.id);

            // Gate: owner allowlist OR Manage Channels / Manage Server.
            const setting = await this.stateRepo.getBotSetting?.(SETUP_OWNERS_SETTING_KEY);
            const ownerIds = parseDiscordOwnerIds(setting ? String(setting.value || '') : '');
            const isOwner = isDiscordSetupOwner(authorId, ownerIds);
            const isMod = hasDiscordManagePerms(message.member);
            if (!isOwner && !isMod) {
                await message.reply('❌ You need **Manage Channels** (or Manage Server) here to run `!setup`. Add your Discord ID to the allowed list from the Warden admin panel if that\'s you.');
                return;
            }
            const passedVia = isOwner ? 'allowlist' : 'manage_channels';
            await message.reply('⚙️ Setting up channels…');

            // Reuse the stored live channel if this guild already has an integration.
            const integrations = (await this.stateRepo.getDiscordIntegrations?.().catch(() => [])) as any[];
            const existing = (integrations || []).find((i: any) => String(i.guild_id) === String(guild.id));

            // Staff-only posting lock: new guilds default to locked; existing
            // rows keep their stored state so a plain !setup never surprises.
            const isNew = !existing;
            const lockEnabled = isNew ? true : Boolean(existing?.lock_channels);
            const modRoleIds = parseDiscordRoleIds(existing?.mod_role_ids);

            // Idempotent reconcile: legacy 📯-ward-bot → 📯-ward-live, digest created.
            const result = await reconcileChannels(discordJsSetupProvider(guild), {
                storedLiveId: existing?.channel_id || null,
                lock: { enabled: lockEnabled, allowRoleIds: modRoleIds },
            });

            await this.stateRepo.saveDiscordIntegration(guild.id, result.liveChannelId, authorId);
            await this.stateRepo.saveDiscordAnnouncementsChannel(guild.id, result.announcementsChannelId);
            // Keep the Warden "lock" pill truthful: only persist the flag when
            // the lock actually applied — never after a refused attempt.
            if (isNew && result.lockApplied) await this.stateRepo.setDiscordLock(guild.id, true, '').catch(() => { /* non-critical */ });

            await this.stateRepo.logDiscordSetup({
                guildId: guild.id,
                userId: authorId,
                username: message.author.tag || message.author.username,
                channelId: result.liveChannelId,
                action: 'setup',
                passedVia,
            }).catch(() => { /* non-critical */ });

            let reply = `✅ **Set up!** Live alerts → <#${result.liveChannelId}> · broadcasts & digest → <#${result.announcementsChannelId}>`;
            if (result.lockError) {
                reply += `\n⚠️ Channels are ready, but the **staff-only posting lock could NOT be applied** (${String(result.lockError).slice(0, 200)}). Discord requires **Manage Roles** to edit channel permissions — re-run the invite link and pick "Update Permissions", then re-run \`!setup\`.`;
            }
            await message.reply(reply);
        } catch (error: any) {
            Logger.error('DiscordNotifier', 'Setup error:', error);
            const raw = String(error?.message || error || '').trim();
            // Don't blame permissions for every failure: the old blanket hint
            // masked real bugs (e.g. the invalid `CreatePost` flag crash) as a
            // missing Manage Channels permission.
            const permissionShaped = /permission|manage channels|missing access/i.test(raw);
            const hint = permissionShaped
                ? 'Please make sure I have the **Manage Channels** permission and that no channel/category override hides me.'
                : `This doesn't look like a permissions problem — please re-run \`!setup\`; if it keeps failing, check the bot logs. (${raw.slice(0, 300)})`;
            await message.reply(`❌ Failed to set up channels. ${hint}`);
        }
    }
}
