import { TwitchClient } from '../clients/twitch.client';

// Shared list-building for the interactive bot commands (!streamers / !live /
// !status / !uptime).
//
// Kept in one place so the Mattermost and Discord handlers can't drift apart
// again: previously the `!streamers` "Other" group read a legacy env var
// (TRACKED_STREAMERS) while the DB had already migrated that data into the
// `streamer` category, so migrated streamers silently vanished from the reply.
// The legacy `streamer` category is intentionally excluded from the command
// output here (it is not shown on the public homepage either).

const CATEGORY_GROUPS = [
  { title: 'Members', category: 'member' },
  { title: 'Friends', category: 'friend' },
  { title: '24/7 Streamers', category: '247' },
] as const;

interface GroupWithUsernames {
  title: string;
  category: string;
  usernames: string[];
}

async function getGroups(stateRepo: any): Promise<GroupWithUsernames[]> {
  return Promise.all(
    CATEGORY_GROUPS.map(async (group) => ({
      ...group,
      usernames: await stateRepo.getStreamerUsernamesByCategory(group.category),
    }))
  );
}

/** Build the `!status` reply: bot health + per-tier counts + how many are live right now. */
export async function buildStatusMessage(stateRepo: any, twitchClient: TwitchClient): Promise<string> {
  const groups = await getGroups(stateRepo);
  const allStreamers = [...new Set(groups.flatMap((g) => g.usernames))];
  const liveStreams =
    allStreamers.length === 0 ? [] : ((await twitchClient.getStreamStatus(allStreamers)) || []);

  const count = (category: string) =>
    (groups.find((g) => g.category === category)?.usernames.length) || 0;
  const fmt = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

  return [
    '✅ Bot is active and monitoring streamers!',
    `👥 Tracking: ${fmt(count('member'), 'member')}, ${fmt(count('friend'), 'friend')}, ${fmt(count('247'), '24/7 streamer')}`,
    `🔴 Currently live: ${liveStreams.length}`,
  ].join('\n');
}

/**
 * Build the `!streamers` reply body: tracked streamers grouped by tier with
 * live/offline status. Returns null when nothing is tracked.
 */
export async function buildStreamersMessage(stateRepo: any, twitchClient: TwitchClient): Promise<string | null> {
  const groups = await getGroups(stateRepo);

  const allStreamers = [...new Set(groups.flatMap((g) => g.usernames))];
  if (allStreamers.length === 0) return null;

  const liveStreams = (await twitchClient.getStreamStatus(allStreamers)) || [];
  const liveUsernames = liveStreams.map((s: any) => String(s.user_login).toLowerCase());

  let response = '👥 **Tracked Streamers**\n';

  for (const group of groups) {
    if (group.usernames.length === 0) continue;
    response += `\n**${group.title}**\n`;
    for (const user of group.usernames) {
      const isLive = liveUsernames.includes(user.toLowerCase());
      response += `- ${user}: ${isLive ? '🔴 Live' : '⚪ Offline'}\n`;
    }
  }

  return response.trim();
}

/**
 * Build the `!live` reply body: only streamers who are live right now, grouped
 * by tier. Returns null when nobody is live.
 */
export async function buildLiveMessage(stateRepo: any, twitchClient: TwitchClient): Promise<string | null> {
  const groups = await getGroups(stateRepo);

  const allStreamers = [...new Set(groups.flatMap((g) => g.usernames))];
  if (allStreamers.length === 0) return null;

  const liveStreams = (await twitchClient.getStreamStatus(allStreamers)) || [];
  const liveUsernames = new Set(liveStreams.map((s: any) => String(s.user_login).toLowerCase()));

  let response = '🔴 **Currently Live**\n';
  let anyLive = false;

  for (const group of groups) {
    const liveInGroup = group.usernames.filter((u) => liveUsernames.has(u.toLowerCase()));
    if (liveInGroup.length === 0) continue;
    anyLive = true;
    response += `\n**${group.title}**\n`;
    for (const user of liveInGroup) {
      response += `- ${user}: 🔴 Live\n`;
    }
  }

  if (!anyLive) return null;
  return response.trim();
}

/**
 * Build the `!uptime <username>` reply using the stream's `started_at`
 * timestamp (which the Twitch /streams response already includes).
 */
export async function buildUptimeMessage(twitchClient: TwitchClient, username: string, mention = ''): Promise<string> {
  const target = String(username || '').trim().toLowerCase().replace(/^@/, '');
  if (!target) {
    return `❌ Please provide a username. Usage: \`${mention}!uptime <username>\``;
  }

  const liveStreams = (await twitchClient.getStreamStatus([target])) || [];
  const stream = liveStreams[0];

  if (!stream) return `⚪ **${target}** is currently offline.`;

  let uptime = '';
  if (stream.started_at) {
    const startedAt = new Date(stream.started_at).getTime();
    if (!Number.isNaN(startedAt)) {
      const totalMinutes = Math.max(0, Math.floor((Date.now() - startedAt) / 60000));
      const hours = Math.floor(totalMinutes / 60);
      const minutes = totalMinutes % 60;
      uptime = hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
    }
  }

  const userName = stream.user_name || stream.displayName || target;
  return `🔴 **${userName}** is LIVE!\n⏱️ Uptime: ${uptime || 'unknown'}\nTitle: ${stream.title || 'No title provided'}\nLink: https://twitch.tv/${stream.user_login || target}`;
}
