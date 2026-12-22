import {
  defineChannel,
  type ChannelAdapter,
  type HitlPromptState,
  type PostedHitlForm
} from "@dynamicagents/gates-core";
import { answersText } from "@dynamicagents/gates-core/hitl";
import { getSlackChannelName } from "./db/models/channels.js";
import type { SlackEnv } from "./env.js";
import {
  answeredBlocks,
  answeredFallbackBlocks,
  fallbackText,
  requestBlocks,
  requestFallbackText,
  resolvedBlocks
} from "./hitl/render.js";
import { CANCELED_NOTE, EXPIRED_NOTE, TASK_ENDED_NOTE } from "./hitl/notes.js";
import { sanitizeDisplayName, sanitizeSlackText } from "./util/slack-text.js";
import { slackTsToIso } from "./util/slack-ts.js";
import { signalReactionSync } from "./workflows/reaction-helpers.js";
import {
  postBlocks,
  postReply,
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

/**
 * The Slack channel: what core asks of Slack, answered with the Slack code this
 * package carries. Built-ins are not part of it; `createSlackGate` adds the
 * deploying gate's.
 */
export const slackChannel: ChannelAdapter<SlackEnv> = defineChannel<SlackEnv>({
  name: "slack",
  // The channel contract this adapter is written against, as a literal. Left
  // out, it would be read from whichever gates-core is installed beside this
  // package, and core's startup check against that same value could not fail.
  contractVersion: 1,

  // Slack DM channel ids start with `D` (`C` = channel, `G` = group).
  isDirect(ref) {
    return ref.channelId.startsWith("D");
  },

  channelName(ref) {
    return getSlackChannelName(ref.channelId);
  },

  turnInstant(ref) {
    return slackTsToIso(ref.messageId);
  },

  // No length cap here: core applies its own after this.
  sanitize: sanitizeSlackText,
  sanitizeName: sanitizeDisplayName,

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

  // The ReactionWorkflow owning the event's 🛑 re-reads the ledger now. A send
  // to an instance that has already finished fails, expectedly, so failures
  // are logged at warn level there and never thrown.
  async taskLedgerChanged(eventId, change) {
    await signalReactionSync(eventId, change ?? {});
  },

  // The convergence backstop that repairs registry drift against Slack
  // reality. Logged, not rethrown: a failed run retries on the next tick.
  async scheduled(_controller, env) {
    try {
      const instance = await env.RECONCILE_WORKFLOW.create({});
      console.log("Reconciliation workflow triggered", { id: instance.id });
    } catch (err) {
      console.error("Reconciliation failed", err);
    }
  }
});
