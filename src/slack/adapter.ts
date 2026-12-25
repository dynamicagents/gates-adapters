import {
  defineAdapter,
  type AdapterBuiltins,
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
import { configureSlackTeamId, type SlackEnv } from "./env.js";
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
import { slackRoutes } from "./routes.js";
import { sanitizeSlackText } from "./util/slack-text.js";
import { STOP_REACTION } from "./stop-reaction.js";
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
export interface SlackAdapterConfig<Env extends SlackEnv = SlackEnv> {
  /**
   * The id of the workspace the gate serves (`T…`). A gate is bound to one for
   * good, since every channel and user id it keeps is that workspace's: a request
   * from another is refused, and a bot token of another saves no names.
   */
  teamId: string;
  /**
   * The built-in agents the gate hosts, if any. They run on the agent
   * runtime, which this package never imports, so the deploying Worker builds
   * them and passes them in.
   */
  builtins?: AdapterBuiltins<Env>;
}

/**
 * The Slack adapter: what core asks of Slack, answered with the Slack code this
 * package carries. The deploying gate installs it with core's `createGate`. Throws a
 * `GateSetupError` for a `teamId` that is not a workspace id.
 */
export function slackAdapter<Env extends SlackEnv = SlackEnv>(
  config: SlackAdapterConfig<Env>
): GateAdapter<Env> {
  const { teamId } = config;
  assertTeamId(teamId);
  return defineAdapter<Env>({
    name: "slack",
    // The adapter contract this adapter is written against, as a literal. Left
    // out, it would be read from whichever gates-core is installed beside this
    // package, and core's startup check against that same value could not fail.
    contractVersion: 1,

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

    // The convergence backstop that repairs registry drift against Slack
    // reality. Logged, not rethrown: a failed run retries on the next tick.
    async scheduled(_controller, env) {
      try {
        const instance = await env.RECONCILE_WORKFLOW.create({
          params: { teamId }
        });
        console.log("Reconciliation workflow triggered", { id: instance.id });
      } catch (err) {
        console.error("Reconciliation failed", err);
      }
    },

    checkOptions(options) {
      assertAdminChannelId(options);
      configureSlackTeamId(teamId);
    },
    routes: (request, _env, ctx) => slackRoutes(request, ctx, teamId),
    ...(config.builtins ? { builtins: config.builtins } : {})
  });
}
