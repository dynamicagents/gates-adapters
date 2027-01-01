import {
  defineAdapter,
  type GateAdapter,
  type GateOptions,
  type HitlPromptState,
  type PostedHitlForm
} from "@dynamicagents/gates-core";
import {
  answersText,
  saveHitlFormPlatformRef
} from "@dynamicagents/gates-core/hitl";
import { GateSetupError } from "@dynamicagents/gates-core/worker";
import { slackEnv, type SlackEnv } from "./env.js";
import { requestReference } from "./hitl/reference.js";
import {
  answeredBlocks,
  answeredFallbackBlocks,
  fallbackText,
  requestBlocks,
  requestFallbackText,
  resolvedBlocks
} from "./hitl/render.js";
import { CANCELED_NOTE, EXPIRED_NOTE, TASK_ENDED_NOTE } from "./hitl/notes.js";
import { slackRoutes } from "./ingress/routes.js";
import { JOINED_REACTION, JOINED_REACTION_MS } from "./util/joined-reaction.js";
import { sanitizeSlackText } from "./util/slack-text.js";
import { STOP_REACTION } from "./util/stop-reaction.js";
import {
  addReaction,
  postBlocks,
  postReply,
  removeReaction,
  slackErrorFields,
  updateBlocks
} from "./wrappers/slack.js";

/**
 * A task that ended in a failure state, as the thread reads it. A2A gives a
 * failing task no structured error, so its explanation is prose shaped exactly
 * like an answer; the prefix is what keeps it from reading as one.
 */
function terminalFailureText(
  agentName: string,
  state: string,
  text: string
): string {
  return text
    ? `⚠️ *Agent ${agentName}* (${state}):\n${text}`
    : `*Agent ${agentName}* ended without a reply (state: ${state}). If you were expecting an answer, please contact the agent developer.`;
}

/** The note a prompt closed without an answer shows, by why it closed. */
const RESOLVED_NOTES: Record<Exclude<HitlPromptState, "answered">, string> = {
  closed: TASK_ENDED_NOTE,
  canceled: CANCELED_NOTE,
  expired: EXPIRED_NOTE
};

/**
 * Put a prompt in its answered state. Should Slack still refuse it, the prompt
 * falls back to a bare "answered by" line rather than keep live controls that
 * would claim an answer already sent. Cosmetic: the answer is recorded whether
 * or not the prompt says so, so neither failure is thrown.
 */
async function showAnswered(form: PostedHitlForm): Promise<void> {
  const answeredBy = form.answeredBy ?? "";
  const answers = form.answers ?? {};
  const label = answersText(form.request, answers) || "answered";
  const text = fallbackText(`Answered: ${label}`);
  try {
    await updateBlocks({
      channelId: form.ref.channelId,
      ts: form.promptId,
      blocks: answeredBlocks({ request: form.request, answers, answeredBy }),
      text
    });
    return;
  } catch (err) {
    console.error("[hitl] failed to update answered prompt", {
      requestId: form.requestId,
      ...slackErrorFields(err)
    });
  }
  try {
    await updateBlocks({
      channelId: form.ref.channelId,
      ts: form.promptId,
      blocks: answeredFallbackBlocks(answeredBy),
      text
    });
  } catch (err) {
    console.error("[hitl] failed to mark the prompt answered", {
      requestId: form.requestId,
      ...slackErrorFields(err)
    });
  }
}

/** `C…` for a channel, `G…` for some older private ones: never a name's shape. */
const SLACK_CHANNEL_ID = /^[CG][A-Z0-9]{8,}$/;

/**
 * Refuse an admin channel that is not a Slack channel id. A channel's name in its
 * place would match no channel, and so leave the admin agent unreachable with
 * nothing to say why.
 */
function assertAdminChannelId({ adminChannelId }: GateOptions): void {
  if (SLACK_CHANNEL_ID.test(adminChannelId)) return;
  throw new GateSetupError(
    "gate option adminChannelId must be a Slack channel id, such as " +
      `C0123456789, got ${JSON.stringify(adminChannelId)}. Slack shows a channel's id ` +
      "in its details, at the end of the About tab"
  );
}

/** A workspace's id: never its name or its `slack.com` address. */
const SLACK_TEAM_ID = /^T[A-Z0-9]{8,}$/;

function assertTeamId(teamId: string): void {
  if (SLACK_TEAM_ID.test(teamId)) return;
  throw new GateSetupError(
    "slackAdapter teamId must be a Slack workspace id, such as T0123456789, got " +
      `${JSON.stringify(teamId)}. It is in the address of the workspace opened in a ` +
      "browser, after app.slack.com/client/"
  );
}

/** What the deploying gate gives the Slack adapter. */
export interface SlackAdapterConfig {
  /**
   * The id of the workspace the gate serves (`T…`). A gate is bound to one for
   * good, since every channel and user id it keeps is that workspace's: a request
   * from another is refused, and a bot token of another saves no names.
   */
  teamId: string;
}

/**
 * The Slack adapter: what core asks of Slack, answered with the Slack code this
 * package carries. The deploying gate installs it with core's `createGate`. Throws a
 * `GateSetupError` for a `teamId` that is not a workspace id.
 */
export function slackAdapter<Env extends SlackEnv = SlackEnv>(
  config: SlackAdapterConfig
): GateAdapter<Env> {
  const { teamId } = config;
  assertTeamId(teamId);
  return defineAdapter<Env>({
    name: "slack",
    // The adapter contract this adapter is written against, as a literal. Left
    // out, it would be read from whichever gates-core is installed beside this
    // package, and core's startup check against that same value could not fail.
    contractVersion: 2,

    // No length cap here: core applies its own after this.
    sanitize: sanitizeSlackText,

    async deliver(ref, reply) {
      const { displayName, iconUrl } = reply.author;
      await postReply(
        ref.channelId,
        ref.replyThreadId,
        reply.failure
          ? terminalFailureText(displayName, reply.failure.state, reply.text)
          : reply.text,
        displayName,
        iconUrl
      );
    },

    async askHuman(ref, form) {
      const reference = requestReference(form.requestId);
      if ("k" in reference) {
        await saveHitlFormPlatformRef(form.requestId, reference.k);
      }
      // `startedBy` is whoever sent the message that woke the agent, so a form
      // with a question in it mentions the person who started the task; a
      // sentinel renders as no mention at all.
      const ts = await postBlocks({
        channelId: ref.channelId,
        threadTs: ref.replyThreadId,
        blocks: requestBlocks(form.request, form.startedBy),
        text: requestFallbackText(form.request, form.startedBy),
        username: form.author.displayName,
        iconUrl: form.author.iconUrl
      });
      return { promptId: ts };
    },

    // Updated by `ts`, never by `response_url`, which expires long before the
    // HITL TTL does. Best-effort: the row is already settled in storage, so a failed
    // update is logged here with Slack's own account of it, and not thrown.
    async updateHumanPrompt(form, state) {
      if (state === "answered") {
        await showAnswered(form);
        return;
      }
      const note = RESOLVED_NOTES[state];
      try {
        await updateBlocks({
          channelId: form.ref.channelId,
          ts: form.promptId,
          blocks: resolvedBlocks(form.request, note),
          text: note
        });
      } catch (err) {
        console.error("[hitl] failed to update resolved prompt", {
          requestId: form.requestId,
          ...slackErrorFields(err)
        });
      }
    },

    // App branding (no username or icon): a gate notice, not an agent reply.
    async notify(ref, text) {
      await postReply(ref.channelId, ref.replyThreadId, text, null, null);
    },

    // The 🛑 says agents are working and is what a person taps to stop them.
    async workStarted(message) {
      await addReaction(message.channelId, message.messageId, STOP_REACTION);
    },

    // It comes off once nothing is left for it to stop.
    async workEnded(message) {
      await removeReaction(message.channelId, message.messageId, STOP_REACTION);
    },

    // A ✅ that comes off by itself. Both calls take "already so" as done, so core
    // can run this again from the start after a failure between them.
    async messageJoined({ channelId, messageId }) {
      await addReaction(channelId, messageId, JOINED_REACTION);
      await scheduler.wait(JOINED_REACTION_MS);
      await removeReaction(channelId, messageId, JOINED_REACTION);
    },

    // Saves the names of the workspace's users and channels again, following any
    // rename. Logged, not rethrown: the next tick starts another.
    async scheduled(_controller, env) {
      try {
        const instance = await env.SYNC_NAMES_WORKFLOW.create({
          params: { teamId }
        });
        console.log("Name sync started", { id: instance.id });
      } catch (err) {
        console.error("Name sync failed to start", err);
      }
    },

    checkOptions(options) {
      assertAdminChannelId(options);
      const env = slackEnv();
      const missing = (
        [
          "GATE_JWT_PRIVATE_KEY",
          "SLACK_BOT_TOKEN",
          "SLACK_SIGNING_SECRET"
        ] as const
      ).filter((name) => !env[name]?.trim());
      if (missing.length > 0) {
        throw new GateSetupError(
          `Required Slack gate secrets are missing or empty: ${missing.join(", ")}`
        );
      }
    },
    routes: (request, _env, ctx) => slackRoutes(request, ctx, teamId)
  });
}
