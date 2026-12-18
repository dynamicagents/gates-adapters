/**
 * `@dynamicagents/gates-channels/slack`: the Slack channel for a gate built on
 * `@dynamicagents/gates-core`. A deploying gate calls
 * {@link createSlackGate} at the top level of its entry module and re-exports
 * the Workflow classes it returns; the rest is what that gate's own code
 * (its built-in agents, its schema composition) reads of the Slack side.
 */

export {
  createSlackGate,
  type SlackGate,
  type SlackGateConfig
} from "./entry.js";
export { slackChannel } from "./channel.js";
export { slackEnv, type SlackEnv } from "./env.js";
export { ADMIN_CHANNEL_NAME } from "./config.js";

// Workflow classes, also on the gate, for an entry module that re-exports them
// by name.
export { MessageWorkflow } from "./workflows/message.js";
export { LifecycleWorkflow } from "./workflows/lifecycle.js";
export { ReconcileWorkflow } from "./workflows/reconcile.js";
export { ReactionWorkflow } from "./workflows/reaction.js";
export { CancelWorkflow } from "./workflows/cancel.js";

// The Slack directory: users, channels, the team anchor, and their schema.
export * as slackSchema from "./db/schema.js";
export { slackUsers, slackChannels } from "./db/schema.js";
export {
  getSlackUser,
  listActiveSlackUserIds,
  markUserDeleted,
  upsertSlackUser,
  type SlackUserRow,
  type UpsertSlackUserInput
} from "./db/models/users.js";
export {
  getSlackChannelIdByName,
  getSlackChannelName,
  upsertSlackChannel,
  type SlackChannelRow,
  type UpsertSlackChannelInput
} from "./db/models/channels.js";
export {
  SlackConfigKeys,
  getSlackTeamId,
  setSlackTeamId
} from "./db/models/configs.js";
export {
  buildUserAuthContext,
  type UserAuthContext
} from "./auth/authorize.js";

// Slack text: what a built-in that writes to Slack defangs with.
export {
  hasSlackBroadcast,
  pickDisplayName,
  sanitizeDisplayName,
  sanitizeSlackText
} from "./util/slack-text.js";
export { slackTsToIso } from "./util/slack-ts.js";

// A human-in-the-loop form as Slack shows it: the prompt posted in the thread
// and the modal that answers it. Exported so a deploying gate can check
// that what its own agents ask renders within Slack's limits.
export { formView, requestBlocks } from "./hitl/render.js";

export type {
  CancelWorkflowParams,
  ClassifiedMessageParams,
  LifecycleWorkflowParams,
  MessageWorkflowParams,
  ReactionWorkflowParams
} from "./types.js";
