/**
 * `@dynamicagents/gates-adapters/slack`: the Slack adapter for a gate built on
 * `@dynamicagents/gates-core`. A deploying gate calls
 * {@link createSlackGate} at the top level of its entry module and re-exports
 * the Workflow and Durable Object classes of both packages; the rest is what that gate's own
 * code (its built-in agents) reads of the Slack side.
 */

export {
  createSlackGate,
  type SlackGate,
  type SlackGateConfig
} from "./entry.js";
export { slackAdapter } from "./adapter.js";
export { slackEnv, type SlackEnv } from "./env.js";

// The classes the runtime looks up by name, for an entry module to re-export:
// the Workflow the cron starts and the Durable Object the Slack directory lives
// in. Core's own are at `@dynamicagents/gates-core/worker`.
export { ReconcileWorkflow } from "./workflows/reconcile.js";
export { SlackDirectory } from "./db/directory.js";

// What the adapter keeps of its workspace: its users' names, and the team anchor.
export {
  getSlackUserName,
  upsertSlackUser,
  type UpsertSlackUserInput
} from "./db/models/users.js";
export {
  SlackConfigKeys,
  getSlackTeamId,
  setSlackTeamId
} from "./db/models/configs.js";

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
