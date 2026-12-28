import {
  getAdapterValue,
  saveAdapterValues
} from "@dynamicagents/gates-core/storage";

export interface SlackUserName {
  slackUserId: string;
  displayName: string;
}

const userKey = (slackUserId: string) => `user:${slackUserId}`;

/**
 * Save these users' names, keyed by the stable Slack user id (`U…`), following a
 * rename. The name sync passes everyone `users.list` names and a `team_join` the one
 * who joined, in any order, so a turn's author is named with a read and not a Slack
 * call.
 *
 * A name is all there is. Being able to post in a channel is the permission, so
 * there is nothing about a person to look up before acting on their message.
 */
export async function saveSlackUserNames(
  users: readonly SlackUserName[]
): Promise<void> {
  await saveAdapterValues(
    Object.fromEntries(
      users.map((user) => [userKey(user.slackUserId), user.displayName])
    )
  );
}

/** The display name for a user id, or null for one not synced yet. */
export async function getSlackUserName(
  slackUserId: string
): Promise<string | null> {
  return getAdapterValue(userKey(slackUserId));
}
