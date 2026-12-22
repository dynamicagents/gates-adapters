/**
 * The host Worker the test pool boots: it owns the bindings in
 * `wrangler.jsonc` and exports the Workflow and Durable Object classes they
 * name, as a deploying gate's entry module does.
 *
 * No gate is installed here: `test/setup.ts` installs a fresh one before every
 * case, in this same isolate, which is where the Workflows run.
 */
export {
  GateRegistry,
  MaintenanceWorkflow
} from "@dynamicagents/gates-core/worker";
export {
  CancelWorkflow,
  LifecycleWorkflow,
  MessageWorkflow,
  ReactionWorkflow,
  ReconcileWorkflow,
  SlackDirectory
} from "../src/slack/index.js";

export default {
  async fetch(): Promise<Response> {
    return new Response("gates-channels test host", { status: 404 });
  }
} satisfies ExportedHandler;
