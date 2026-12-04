import { TwitchClient } from '../clients/twitch.client';

// Shared list-building for the interactive bot commands (!streamers / !status).
//
// Kept in one place so the Mattermost and Discord handlers can't drift apart
// again: previously the `!streamers` "Other" group read a legacy env var
// (TRACKED_STREAMERS) while the DB had already migrated that data into the
// `streamer` category, so migrated streamers silently vanished from the reply.
// The legacy `streamer` category is intentionally excluded from the command
// output here (it is not shown on the public homepage either).

export interface CategoryCounts {
  members: number;
  friends: number;
  alwaysOn: number;
}

const CATEGORY_GROUPS = [
  { title: 'Members', category: 'member' },
  { title: 'Friends', category: 'friend' },
  { title: '24/7 Streamers', category: '247' },
] as const;

/** Count tracked streamers per tier, for `!status`. */
export async function getCategoryCounts(stateRepo: any): Promise<CategoryCounts> {
  const [members, friends, alwaysOn] = await Promise.all([
    stateRepo.getStreamerUsernamesByCategory('member'),
    stateRepo.getStreamerUsernamesByCategory('friend'),
    stateRepo.getStreamerUsernamesByCategory('247'),
  ]);
  return {
    members: members.length,
    friends: friends.length,
    alwaysOn: alwaysOn.length,
  };
}

/**
 * Build the `!streamers` reply body: tracked streamers grouped by tier with
 * live/offline status. Returns null when nothing is tracked.
 */
export async function buildStreamersMessage(stateRepo: any, twitchClient: TwitchClient): Promise<string | null> {
  const groups = await Promise.all(
    CATEGORY_GROUPS.map(async (group) => ({
      ...group,
      usernames: await stateRepo.getStreamerUsernamesByCategory(group.category),
    }))
  );

  const allStreamers = [...new Set(groups.flatMap((g) => g.usernames))];
  if (allStreamers.length === 0) return null;

  const liveStreams = await twitchClient.getStreamStatus(allStreamers);
  const liveUsernames = liveStreams.map((s: any) => s.user_login.toLowerCase());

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
