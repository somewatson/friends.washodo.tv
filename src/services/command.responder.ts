import { Logger } from './logger.service';
import { buildStatusMessage, buildStreamersMessage, buildLiveMessage, buildUptimeMessage } from '../utils/streamerList';
import { getEnvPrefix } from '../utils/env';
import { AnnouncementAssembler } from './announcement.assembler';

/**
 * Shared command responder — one command set, one reply implementation, used by
 * the Discord handler, the Mattermost interactive receiver, and the Twitch chat
 * runner so every platform answers identically.
 *
 * Platform gating (COMMANDS_BY_PLATFORM) decides which commands make sense on
 * each platform. `!setup` (creates/reconciles the two Discord ward channels —
 * #📯-ward-live + #📌-ward-digest — with a staff-only posting lock) is
 * Discord-only; the text-reply commands run everywhere. `!digest` is
 * intentionally a TEXT-ONLY reply that links to the styled public digest page
 * (`/digest`) — the page can render more than a chat message ever could.
 */

export type CommandPlatform = 'discord' | 'mattermost' | 'twitch';

export interface CommandDeps {
    stateRepo: any;
    twitch: any;
    /** Chat-intelligence repo (recap reads). Optional — recap is disabled without it. */
    llmRepo?: any;
    /** The room/channel the command arrived in (Twitch chat runner supplies it). */
    channel?: string | null;
}

/** The canonical command keywords (lowercase, no `!`). */
export const COMMAND_KEYWORDS = ['help', 'privacy', 'support', 'status', 'schedule', 'streamers', 'live', 'check', 'uptime', 'digest', 'recap', 'setup', 'safe', 'dismiss', 'review', 'rescan', 'retry'];

/** Human-review thread commands — handled ONLY by the Mattermost receiver. */
const MODERATION_COMMANDS = new Set(['safe', 'dismiss', 'review', 'rescan', 'retry']);

/** Per-platform gating: which commands are allowed on each platform. */
export const COMMANDS_BY_PLATFORM: Record<CommandPlatform, ReadonlySet<string>> = {
    // `recap` is a channel-local feature — only Twitch chat can answer it.
    // The moderation commands live on Mattermost review threads (interactive
    // receiver) — never on Discord, even though COMMAND_KEYWORDS lists them
    // (respondToCommand has no handler; Discord must not advertise them).
    discord: new Set(COMMAND_KEYWORDS.filter((k) => k !== 'recap' && !MODERATION_COMMANDS.has(k))),
    mattermost: new Set(COMMAND_KEYWORDS.filter((k) => k !== 'recap' && k !== 'setup')),
    // Twitch is a public room — keep the room-revealing commands (streamers /
    // live / check / uptime) out so chat can't be used to jump channels.
    twitch: new Set(['help', 'privacy', 'support', 'status', 'schedule', 'digest', 'recap']),
};

export function isCommandAllowed(platform: CommandPlatform, keyword: string): boolean {
    return COMMANDS_BY_PLATFORM[platform]?.has(String(keyword || '').toLowerCase().replace(/^!/, '')) ?? false;
}

/** The mention prefix shown before commands on each platform. Mattermost's
 *  outgoing webhook only fires when the bot is addressed, so its help menu and
 *  hints always show the full `@wardbot !cmd` form; Discord and Twitch trigger
 *  on the bare `!cmd`, so they stay unchanged. */
export function botMention(platform: CommandPlatform): string {
    return platform === 'mattermost' ? '@wardbot ' : '';
}

export function siteUrl(): string {
    return process.env.BASE_URL || 'https://friends.washodo.tv';
}

/** `!help` — lists only the commands allowed on this platform. */
export function helpText(platform: CommandPlatform): string {
    // Twitch chat has no line breaks: one tight line, no bullets/header,
    // listing only what the bot answers in a public room (no channel hopping).
    if (platform === 'twitch') {
        const cmds = COMMAND_KEYWORDS.filter((k) => isCommandAllowed(platform, k));
        return `🤖 Bot: ${cmds.map((c) => `!${c}`).join(' · ')} — reply with a command for details`;
    }
    const m = botMention(platform);
    const lines = [
        '🤖 **Bot Help Menu**',
        `- \`${m}!status\`: Bot health + tracking summary`,
        `- \`${m}!streamers\`: Show all tracked streamers and their status`,
        `- \`${m}!live\`: Who is live right now`,
        `- \`${m}!check <username>\`: Check a specific streamer`,
        `- \`${m}!uptime <username>\`: How long a streamer has been live`,
        `- \`${m}!schedule\`: View the current stream schedule`,
        `- \`${m}!digest\`: Today\u2019s YouTube digest on the site`,
    ];
    if (isCommandAllowed(platform, 'support')) lines.push(`- \`${m}!support\`: Support Washodo on Ko-fi`);
    if (isCommandAllowed(platform, 'privacy')) lines.push(`- \`${m}!privacy\`: Bot privacy policy & terms`);
    if (isCommandAllowed(platform, 'setup')) lines.push(`- \`${m}!setup\`: Set up the ward channels (live alerts + broadcasts) with a staff-only posting lock`);
    if (isCommandAllowed(platform, 'safe')) {
        lines.push(`- \`${m}!safe [reason]\`: Mark a moderation flag safe (on its thread)`);
        lines.push(`- \`${m}!dismiss [reason]\`: Dismiss a flag as a false positive (on its thread)`);
        lines.push(`- \`${m}!review [reason]\`: Mark a flag as needs-review (on its thread)`);
        lines.push(`- \`${m}!rescan\`: Re-analyze a recap/flag thread's channel`);
        lines.push(`- \`${m}!retry\`: Re-caption a clip (on its thread)`);
    }
    lines.push(`- \`${m}!help\`: Show this menu`);
    return lines.join('\n');
}

/** Text-only `!digest` reply → the styled public digest page. */
export function digestLinkReply(): string {
    return `${getEnvPrefix()}📅 Today\u2019s YouTube digest is on the site: ${siteUrl()}/digest`;
}

/**
 * Produce the reply text for a command on a platform, or `null` when the
 * command is not recognized / not allowed here (`!setup` returns null — it is
 * handled locally by the Discord handler, which performs the side effects).
 */
export async function respondToCommand(platform: CommandPlatform, command: string, args: string[], deps: CommandDeps): Promise<string | null> {
    const name = String(command || '').toLowerCase().replace(/^!/, '');
    if (!name || !COMMAND_KEYWORDS.includes(name)) return null;
    if (!isCommandAllowed(platform, name)) return null;

    const { stateRepo, twitch } = deps;
    const arg0 = String(args && args[0] ? args[0] : '').trim();

    switch (name) {
        case 'help':
            return helpText(platform);

        case 'privacy': {
            const site = siteUrl();
            return `🔒 **Privacy & Terms**\n• Privacy Policy: ${site}/privacy\n• Terms of Service: ${site}/terms\n\nWashodo Ward only stores what it needs to run — server/channel configuration and logs of bot-directed commands. General conversation is never read or stored.`;
        }

        case 'support':
            return '💜 **Support Washodo** — thank you! ☕\nKo-fi tips go straight to the art, editing, and the hours that never make it into a stream.\n\n☕ Tip or become a member: https://ko-fi.com/washodo\n\nNo pressure — your chats and views already mean a lot.';

        case 'status':
            return buildStatusMessage(stateRepo, twitch);

        case 'schedule': {
            // Broadcasts are stored per-announcement, but !schedule should show
            // ONE curated schedule. If an announcement is designated as the
            // schedule (is_schedule), it wins; otherwise fall back to the
            // active set so nothing disappears until a schedule is designated.
            const announcements = (await stateRepo?.getAnnouncements?.().catch(() => []) || []) as any[];
            const designated = (announcements.find((a: any) => Number(a.is_schedule) === 1) || null) as any;
            const selected = designated ? [designated] : announcements;
            const assembled = selected.length
                ? await AnnouncementAssembler.assemble(selected, 0)
                : null;
            const schedule = assembled?.[platform]?.trim();
            if (!schedule) return '📅 **Current Schedule**\nNo schedule configured.';
            return `📅 **Current Schedule**\n${schedule}`;
        }

        case 'digest':
            return digestLinkReply();

        case 'recap': {
            // Channel-local recap (Twitch-only via COMMANDS_BY_PLATFORM). The
            // reply is a text teaser linked to nothing — short, capped, safe.
            if (!deps.llmRepo || !deps.channel) return null;
            try {
                const recap = await deps.llmRepo.getLatestRecap(deps.channel);
                if (!recap || !String(recap.summary || '').trim()) return '🤖 No recap for this channel yet.';
                const summary = String(recap.summary).trim();
                const teaser = summary.length > 450 ? `${summary.slice(0, 447)}…` : summary;
                return `📼 **#${deps.channel} recap**\n${teaser}`;
            } catch (error: any) {
                Logger.warn('CommandResponder', `!recap failed | Context: ${error?.message}`);
                return '❌ Recap unavailable right now.';
            }
        }

        case 'streamers': {
            try {
                return (await buildStreamersMessage(stateRepo, twitch)) ?? 'No streamers are currently being tracked.';
            } catch (error: any) {
                Logger.warn('CommandResponder', `!streamers failed | Context: ${error?.message}`);
                return '❌ Error fetching streamer statuses.';
            }
        }

        case 'live': {
            try {
                return (await buildLiveMessage(stateRepo, twitch)) ?? '💤 Nobody is live right now.';
            } catch (error: any) {
                Logger.warn('CommandResponder', `!live failed | Context: ${error?.message}`);
                return '❌ Error fetching live statuses.';
            }
        }

        case 'check': {
            if (!arg0) return `❌ Please provide a username. Usage: \`${botMention(platform)}!check <username>\``;
            try {
                const liveStreams = await twitch.getStreamStatus([arg0]);
                const stream = liveStreams && liveStreams[0];
                if (stream) {
                    return `🔴 **${stream.user_name}** is currently LIVE!\nTitle: ${stream.title || 'No title provided'}\nLink: https://twitch.tv/${stream.user_login}`;
                }
                return `⚪ **${arg0}** is currently offline.`;
            } catch (error: any) {
                Logger.warn('CommandResponder', `!check ${arg0} failed | Context: ${error?.message}`);
                return `❌ Error checking status for ${arg0}.`;
            }
        }

        case 'uptime': {
            const m = botMention(platform);
            if (!arg0) return `❌ Please provide a username. Usage: \`${m}!uptime <username>\``;
            try {
                return await buildUptimeMessage(twitch, arg0, m);
            } catch (error: any) {
                Logger.warn('CommandResponder', `!uptime ${arg0} failed | Context: ${error?.message}`);
                return `❌ Error checking uptime for ${arg0}.`;
            }
        }

        case 'setup':
            return null; // Discord-only side-effect command (handled locally there)

        default:
            return null;
    }
}
