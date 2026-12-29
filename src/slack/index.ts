/**
 * `@dynamicagents/gates-adapters/slack`: the Slack adapter for a gate built on
 * `@dynamicagents/gates-core`. A deploying gate passes {@link slackAdapter} to
 * core's `createGate` at the top level of its entry module and re-exports the
 * Workflow and Durable Object classes of both packages; the rest is what the built-in
 * agents (`@dynamicagents/gates-builtins`) and a gate's own code read of the Slack side.
 */

export { slackAdapter, type SlackAdapterConfig } from "./adapter.js";
export { slackEnv, type SlackEnv } from "./env.js";

// The Workflow the cron starts, for an entry module to re-export: the runtime looks
// it up by name. Core's own classes are at `@dynamicagents/gates-core/worker`.
export { SyncNamesWorkflow } from "./workflows/sync-names.js";

// What the adapter keeps of its workspace: its users' names.
export {
  getSlackUserName,
  saveSlackUserNames,
  type SlackUserName
} from "./storage/users.js";

// Slack text: what a built-in that writes to Slack defangs with.
export {
  hasSlackBroadcast,
  pickDisplayName,
  sanitizeSlackText
} from "./util/slack-text.js";
export { slackTsToIso } from "./util/slack-ts.js";

// A human-in-the-loop form as Slack shows it: the prompt posted in the thread
// and the modal that answers it. Exported so a deploying gate can check
// that what its own agents ask renders within Slack's limits.
export { formView, requestBlocks } from "./hitl/render.js";
