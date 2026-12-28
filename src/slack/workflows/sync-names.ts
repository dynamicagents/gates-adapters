import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import type { SlackEnv } from "../env.js";
import { saveSlackUserNames, type SlackUserName } from "../storage/users.js";
import {
  saveChannelNames,
  type ChannelName
} from "@dynamicagents/gates-core/storage";
import {
  iterateSlackUsers,
  iterateSlackChannels,
  getBotInfo
} from "../wrappers/slack.js";

export interface SyncNamesResult {
  channelsSaved: number;
  usersSaved: number;
}

export interface TeamCheckResult {
  drifted: boolean;
}

export interface ChannelSyncResult {
  channelsSaved: number;
}

export interface UserSyncResult {
  usersSaved: number;
}

export interface SyncNamesPayload {
  /** The workspace the gate serves. */
  teamId: string;
}

/**
 * Whether the bot token is of a workspace other than `teamId`. Its channels and
 * users would be saved over the gate's own, so the sync stops there: logged and not
 * thrown, since no retry would mend it.
 */
export async function checkTeam(teamId: string): Promise<TeamCheckResult> {
  const { teamId: liveTeamId } = await getBotInfo();
  if (!liveTeamId || liveTeamId === teamId) return { drifted: false };
  console.error(
    "[sync-names] the bot token belongs to another Slack workspace than the gate's " +
      "teamId, so no names were saved. A gate serves one workspace for good: deploy a " +
      "new Worker for another",
    { teamId, liveTeamId }
  );
  return { drifted: true };
}

/** Save every named Slack channel's name in core from a single conversations.list pass. */
export async function syncChannels(): Promise<ChannelSyncResult> {
  const channels: ChannelName[] = [];
  for await (const c of iterateSlackChannels()) {
    channels.push({ channelId: c.id, name: c.name });
  }
  await saveChannelNames(channels);
  return { channelsSaved: channels.length };
}

/** Save every Slack user's name from a single users.list pass. */
export async function syncUsers(): Promise<UserSyncResult> {
  const users: SlackUserName[] = [];
  for await (const u of iterateSlackUsers()) {
    users.push({ slackUserId: u.id, displayName: u.displayName });
  }
  await saveSlackUserNames(users);
  return { usersSaved: users.length };
}

/**
 * Saves the names of the workspace's channels and users, as Slack has them now. Each
 * list is a step of its own, so a retry of one does not read the other again.
 */
export class SyncNamesWorkflow extends WorkflowEntrypoint<
  SlackEnv,
  SyncNamesPayload
> {
  async run(event: WorkflowEvent<SyncNamesPayload>, step: WorkflowStep) {
    const result: SyncNamesResult = {
      channelsSaved: 0,
      usersSaved: 0
    };

    // Wrap the whole run so a failing step surfaces with detail. Without this,
    // a step whose retries are exhausted bubbles up as Cloudflare's opaque
    // "workflow" exception log (just the workflow name, no cause). Slack API
    // calls inside the steps throw on transient errors (rate limits, timeouts)
    // and on missing scopes — those are the usual culprits and are otherwise
    // invisible. We log the real cause, then rethrow to preserve retry/backoff.
    try {
      const team = await step.do("check-team", () =>
        checkTeam(event.payload.teamId)
      );
      if (team.drifted) return result;

      const channels = await step.do("sync-channels", () => syncChannels());
      result.channelsSaved = channels.channelsSaved;

      const users = await step.do("sync-users", () => syncUsers());
      result.usersSaved = users.usersSaved;

      return result;
    } catch (err) {
      console.error("[sync-names] workflow run failed", {
        instanceId: event.instanceId,
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined
      });
      throw err;
    }
  }
}
