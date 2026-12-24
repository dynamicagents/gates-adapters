import { getConfig, setConfig } from "@dynamicagents/gates-core/storage";

/**
 * The Slack adapter's keys in core's configuration table, under names that do
 * not collide with core's own.
 */
export const SlackConfigKeys = {
  /**
   * Slack workspace `team_id`, pinned on the first successful reconcile
   * (Trust-On-First-Use); never overwritten by reconcile thereafter. Compared
   * against every incoming `/slack/events` `team_id`.
   */
  SLACK_TEAM_ID: "slack_team_id"
} as const;

export async function getSlackTeamId(): Promise<string | null> {
  return getConfig(SlackConfigKeys.SLACK_TEAM_ID);
}

export async function setSlackTeamId(teamId: string): Promise<void> {
  return setConfig(SlackConfigKeys.SLACK_TEAM_ID, teamId);
}
