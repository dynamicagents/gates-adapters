import type {
  GateAdapter,
  AdapterBuiltins,
  GateOptions
} from "@dynamicagents/gates-core";
import {
  GateSetupError,
  createGate,
  type Gate
} from "@dynamicagents/gates-core/worker";
import { slackAdapter } from "./adapter.js";
import type { SlackEnv } from "./env.js";
import { handleSlackEvent } from "./slack-webhook-handler.js";
import { handleSlackInteractivity } from "./slack-interactivity-handler.js";
import { CancelWorkflow } from "./workflows/cancel.js";
import { MessageWorkflow } from "./workflows/message.js";
import { ReactionWorkflow } from "./workflows/reaction.js";
import { ReconcileWorkflow } from "./workflows/reconcile.js";

/** What the deploying gate hands the Slack adapter. */
export interface SlackGateConfig<Env extends SlackEnv = SlackEnv> {
  /**
   * What the deployment decides, read by core and by this adapter alike. The
   * `adminChannelId` is a Slack channel id (`C…`, or `G…` for some older private
   * channels), never the channel's name.
   */
  options: GateOptions;
  /**
   * The built-in agents the gate hosts, if any. They run on the agent
   * runtime, which this package never imports, so the deploying Worker builds
   * them and passes them in.
   */
  builtins?: AdapterBuiltins<Env>;
}

/**
 * The installed Slack gate: core's handlers, Slack's ingress on top, and every
 * Workflow class the entry module must re-export under its `class_name`.
 */
export interface SlackGate<Env extends SlackEnv = SlackEnv> extends Gate<Env> {
  /**
   * Serve core's routes (JWKS, the push callback, the built-ins' own), then
   * Slack's ingress. Returns `null` for any other request, so the entry module
   * can serve routes of its own before answering 404.
   */
  handle(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response | null>;
  /** {@link SlackGate.handle}, with a 404 for a request nothing serves. */
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>;
  MessageWorkflow: typeof MessageWorkflow;
  ReconcileWorkflow: typeof ReconcileWorkflow;
  ReactionWorkflow: typeof ReactionWorkflow;
  CancelWorkflow: typeof CancelWorkflow;
}

/**
 * Slack's own routes, or `null` for a request that is not one. Each verifies
 * the Slack signature, acks within Slack's 3s budget, and runs the work
 * off-path in a Workflow or `ctx.waitUntil`.
 */
async function slackRoutes(
  request: Request,
  ctx: ExecutionContext
): Promise<Response | null> {
  if (request.method !== "POST") return null;
  const { pathname } = new URL(request.url);

  // Slack webhook ingest: classify the event and trigger the matching durable
  // Workflow. The gate's public origin (JWT issuer and jku anchor) is
  // recorded inside, only after the Slack signature has been verified.
  if (pathname === "/slack/events") return handleSlackEvent(request, ctx);

  // Slack Interactivity ingress: clicks and modal submissions from the
  // human-in-the-loop prompts. The app's Interactivity Request URL, separate
  // from the Events Request URL but verified with the same signing secret.
  if (pathname === "/slack/interactivity") {
    return handleSlackInteractivity(request, ctx);
  }
  return null;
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

/**
 * Install the Slack gate and return its handlers. Call it once, at the top
 * level of the Worker's entry module, so Workflow and Durable Object isolates,
 * which load the same module, install it too:
 *
 * ```ts
 * const gate = createSlackGate({ options, builtins });
 * export const { MaintenanceWorkflow, MessageWorkflow, ... } = gate;
 * export { GateRegistry } from "@dynamicagents/gates-core/worker";
 * export { SlackDirectory } from "@dynamicagents/gates-adapters/slack";
 * export default { fetch: gate.fetch, scheduled: gate.scheduled };
 * ```
 *
 * The cron starts Slack's ReconcileWorkflow (the adapter's `scheduled` hook),
 * then core's MaintenanceWorkflow.
 *
 * Throws a `GateSetupError` for an `adminChannelId` that is not a Slack channel
 * id, and for everything `createGate` refuses.
 */
export function createSlackGate<Env extends SlackEnv>(
  config: SlackGateConfig<Env>
): SlackGate<Env> {
  assertAdminChannelId(config.options);
  const adapter: GateAdapter<Env> = {
    ...slackAdapter,
    ...(config.builtins ? { builtins: config.builtins } : {})
  };
  const gate = createGate({ adapter, options: config.options });

  async function handle(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response | null> {
    return (
      (await gate.handle(request, env, ctx)) ??
      (await slackRoutes(request, ctx))
    );
  }

  return {
    ...gate,
    handle,
    async fetch(request, env, ctx) {
      return (
        (await handle(request, env, ctx)) ??
        new Response("Not found", { status: 404 })
      );
    },
    MessageWorkflow,
    ReconcileWorkflow,
    ReactionWorkflow,
    CancelWorkflow
  };
}
