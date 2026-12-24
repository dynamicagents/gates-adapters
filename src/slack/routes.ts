import { handleSlackEvent } from "./slack-webhook-handler.js";
import { handleSlackInteractivity } from "./slack-interactivity-handler.js";

/**
 * Slack's own routes, or `null` for a request that is not one. Each verifies
 * the Slack signature, refuses a workspace other than `teamId`, acks within Slack's 3s budget, and runs the work off-path
 * in `ctx.waitUntil`.
 */
export async function slackRoutes(
  request: Request,
  ctx: ExecutionContext,
  teamId: string
): Promise<Response | null> {
  if (request.method !== "POST") return null;
  const { pathname } = new URL(request.url);

  // Slack webhook ingest: classify the event and hand it to core.
  if (pathname === "/slack/events") {
    return handleSlackEvent(request, ctx, teamId);
  }

  // Slack Interactivity ingress: clicks and modal submissions from the
  // human-in-the-loop prompts. The app's Interactivity Request URL, separate
  // from the Events Request URL but verified with the same signing secret.
  if (pathname === "/slack/interactivity") {
    return handleSlackInteractivity(request, ctx, teamId);
  }
  return null;
}
