import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import type { SlackEnv } from "../env.js";
import { upsertSlackUser } from "../db/models/users.js";
import {
  saveChannelNames,
  type ChannelName
} from "@dynamicagents/gates-core/storage";
import { getSlackTeamId, setSlackTeamId } from "../db/models/configs.js";
import {
  iterateSlackUsers,
  iterateSlackChannels,
  getBotInfo
} from "../wrappers/slack.js";

export interface ReconcileResult {
  channelsUpserted: number;
  usersUpserted: number;
  /** True only when the Slack team_id anchor was pinned for the first time. */
  teamIdBootstrapped: boolean;
}

export interface TeamIdAnchorResult {
  teamIdBootstrapped: boolean;
  drifted: boolean;
}

export interface ChannelSyncResult {
  channelsUpserted: number;
}

export interface UserSyncResult {
  usersUpserted: number;
}

type ReconcileWorkflowPayload = Record<string, never>;

/**
 * Team-id anchor — Trust-On-First-Use (TOFU). On mismatch, log loudly and
 * abort reconcile without throwing so Workflow retries are not wasted.
 */
export async function anchorTeamId(): Promise<TeamIdAnchorResult> {
  const result: TeamIdAnchorResult = {
    teamIdBootstrapped: false,
    drifted: false
  };

  const { teamId: liveTeamId } = await getBotInfo();
  if (!liveTeamId) return result;

  const pinned = await getSlackTeamId();
  if (pinned === null) {
    await setSlackTeamId(liveTeamId);
    result.teamIdBootstrapped = true;
    console.log("[reconcile] Slack team_id anchored (first run)", {
      teamId: liveTeamId
    });
    return result;
  }

  if (pinned !== liveTeamId) {
    result.drifted = true;
    console.error(
      `[reconcile] FATAL: bot token has drifted to a different Slack workspace. ` +
        `This worker's state is permanently bound to team_id=${pinned}. ` +
        `All channel IDs, user IDs, and auth assumptions belong to that workspace. ` +
        `Continuing would silently corrupt the registry. ` +
        `Deploy a brand-new Worker for the new workspace — see README for migration guidance.`,
      { pinned, liveTeamId }
    );
  }

  return result;
}

/** Save every named Slack channel's name in core from a single conversations.list pass. */
export async function syncChannels(): Promise<ChannelSyncResult> {
  const channels: ChannelName[] = [];
  for await (const c of iterateSlackChannels()) {
    channels.push({ channelId: c.id, name: c.name });
  }
  await saveChannelNames(channels);
  return { channelsUpserted: channels.length };
}

/** Upsert every Slack user's name into the directory from a single users.list pass. */
export async function syncUsers(): Promise<UserSyncResult> {
  let usersUpserted = 0;
  for await (const u of iterateSlackUsers()) {
    await upsertSlackUser({ slackUserId: u.id, displayName: u.displayName });
    usersUpserted++;
  }
  return { usersUpserted };
}

/** Durable, retriable reconcile runner with granular retry boundaries. */
export class ReconcileWorkflow extends WorkflowEntrypoint<
  SlackEnv,
  ReconcileWorkflowPayload
> {
  async run(
    event: WorkflowEvent<ReconcileWorkflowPayload>,
    step: WorkflowStep
  ) {
    const result: ReconcileResult = {
      channelsUpserted: 0,
      usersUpserted: 0,
      teamIdBootstrapped: false
    };

    // Wrap the whole run so a failing step surfaces with detail. Without this,
    // a step whose retries are exhausted bubbles up as Cloudflare's opaque
    // "workflow" exception log (just the workflow name, no cause). Slack API
    // calls inside the steps throw on transient errors (rate limits, timeouts)
    // and on missing scopes — those are the usual culprits and are otherwise
    // invisible. We log the real cause, then rethrow to preserve retry/backoff.
    try {
      const anchor = await step.do("anchor-team-id", () => anchorTeamId());
      result.teamIdBootstrapped = anchor.teamIdBootstrapped;
      if (anchor.drifted) return result;

      const channels = await step.do("sync-channels", () => syncChannels());
      result.channelsUpserted = channels.channelsUpserted;

      const users = await step.do("sync-users", () => syncUsers());
      result.usersUpserted = users.usersUpserted;

      return result;
    } catch (err) {
      console.error("[reconcile] workflow run failed", {
        instanceId: event.instanceId,
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined
      });
      throw err;
    }
  }
}
