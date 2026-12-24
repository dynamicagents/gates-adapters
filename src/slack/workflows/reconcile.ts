import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import type { SlackEnv } from "../env.js";
import { ADMIN_CHANNEL_NAME } from "../config.js";
import { upsertSlackUser } from "../db/models/users.js";
import {
  getAdminChannelId,
  setAdminChannelId
} from "@dynamicagents/gates-core/storage";
import { getSlackTeamId, setSlackTeamId } from "../db/models/configs.js";
import {
  upsertSlackChannel,
  getSlackChannelIdByName
} from "../db/models/channels.js";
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

/** Upsert every named Slack channel into the directory from a single conversations.list pass. */
export async function syncChannels(): Promise<ChannelSyncResult> {
  let channelsUpserted = 0;
  for await (const c of iterateSlackChannels()) {
    await upsertSlackChannel({ channelId: c.id, name: c.name });
    channelsUpserted++;
  }
  return { channelsUpserted };
}

/**
 * Point the gate at its admin channel, from the channel directory (populated by
 * syncChannels in the prior step). Writes only on change.
 *
 * Never clears the pointer: a name that resolves to nothing is a deployment
 * mid-rename, not an instruction to leave the agents unadministered. The stored
 * pointer is an id and a Slack rename keeps a channel's id, so between renaming
 * {@link ADMIN_CHANNEL_NAME} here and renaming the channel in Slack, in either
 * order, the name resolves to nothing while the pointer is still right.
 */
export async function resolveAdminChannel(): Promise<void> {
  const byName = await getSlackChannelIdByName(ADMIN_CHANNEL_NAME);
  if (byName && byName !== (await getAdminChannelId())) {
    await setAdminChannelId(byName);
  }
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

      await step.do("resolve-admin-channel", () => resolveAdminChannel());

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
