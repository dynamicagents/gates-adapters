import { env } from "cloudflare:workers";
import type { GateEnv } from "@dynamicagents/gates-core";

/**
 * The bindings the Slack adapter reads, declared structurally on top of core's
 * slice. A published package cannot name the deploying gate's generated
 * `Env`; that `Env` satisfies this one with no cast, under the same binding
 * names the gate's `wrangler.jsonc` declares.
 */
export interface SlackEnv extends GateEnv {
  /** Bot token (`xoxb-...`) every Slack Web API call is made with. */
  SLACK_BOT_TOKEN: string;
  /** Verifies the signature on every `/slack/events` and `/slack/interactivity` request. */
  SLACK_SIGNING_SECRET: string;
  /** Runs `SyncNamesWorkflow`, which the cron starts. */
  SYNC_NAMES_WORKFLOW: Workflow;
}

/**
 * The isolate's `env`, narrowed to what the Slack adapter reads. `env` is typed
 * as the ambient `Cloudflare.Env`, which this package generates empty on
 * purpose (`--include-env=false`), so this is the one place the narrowing is
 * written.
 */
export function slackEnv(): SlackEnv {
  return env as SlackEnv;
}

/** The adapter is installed in every isolate, including a resumed Workflow. */
let teamId: string | undefined;

export function configureSlackTeamId(configuredTeamId: string): void {
  teamId = configuredTeamId;
}

export function configuredSlackTeamId(): string {
  if (!teamId)
    throw new Error("The Slack adapter has not configured a workspace id");
  return teamId;
}
