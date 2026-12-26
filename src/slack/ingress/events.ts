import {
  verifySlackRequest,
  parseSlackWebhookBody,
  SlackWebhookVerificationError
} from "@chat-adapter/slack/webhook";
import { classifyEvent } from "./classify.js";
import { slackEnv } from "../env.js";
import { saveSlackUserNames } from "../storage/users.js";
import { receiveStop, receiveTurn } from "@dynamicagents/gates-core/turns";
import { inboundTurn } from "./turn.js";
import { getBotUserId } from "../wrappers/slack.js";

const OK = () => new Response("ok", { status: 200 });

/**
 * Verify the Slack signature, classify the event, hand it to core, and return
 * 200 before any agent work runs. `teamId` is the workspace the gate serves.
 *
 * Returns 401 on bad signature, 403 on another workspace's event, 400 on a malformed
 * delivery (an event envelope with no `event_id`), and 200 for everything else —
 * including ignored events, event ids core has already seen, and a failure after
 * the ack, which Slack never hears of. For a message, core tells its thread.
 */
export async function handleSlackEvent(
  request: Request,
  ctx: ExecutionContext,
  teamId: string
): Promise<Response> {
  let rawBody: string;
  try {
    rawBody = await verifySlackRequest(request, {
      signingSecret: slackEnv().SLACK_SIGNING_SECRET
    });
  } catch (err) {
    if (err instanceof SlackWebhookVerificationError) {
      return new Response("Invalid signature", { status: 401 });
    }
    throw err;
  }

  const payload = parseSlackWebhookBody(rawBody, { headers: request.headers });
  const classification = classifyEvent(payload, teamId);

  switch (classification.kind) {
    case "challenge":
      console.log("[gate] url_verification challenge");
      return Response.json({ challenge: classification.challenge });

    case "other-team":
      return new Response("Forbidden", { status: 403 });

    case "message":
      // Off-path, so the ack is never delayed.
      ctx.waitUntil(inboundTurn(classification.params).then(receiveTurn));
      return OK();

    case "user-joined": {
      const { user } = classification;
      // One idempotent write, so no Workflow: should it fail, their turns name
      // them by id until the next reconcile saves it.
      ctx.waitUntil(
        saveSlackUserNames([user]).catch((err: unknown) => {
          console.error("[gate] failed to save a new user's name", {
            userId: user.slackUserId,
            err: String(err)
          });
        })
      );
      return OK();
    }

    case "cancel": {
      const params = classification.params;
      // The gate pre-adds the 🛑 itself, which fires a reaction_added for the
      // bot. Filter it here (getBotUserId is cached), so the gate never stops
      // its own tasks. Off-path so the ack is never delayed.
      ctx.waitUntil(
        (async () => {
          const botUserId = await getBotUserId();
          if (botUserId && params.userId === botUserId) return;
          await receiveStop({
            eventId: params.eventId,
            message: { channelId: params.channelId, messageId: params.ts },
            userId: params.userId
          });
        })()
      );
      return OK();
    }

    case "ignore":
      console.log("[gate] event ignored", {
        reason: classification.reason
      });
      return OK();

    // Malformed enough that acking 200 would hide it. Slack retries a non-2xx up
    // to 3×, but the defect is deterministic so those also fail and the delivery
    // surfaces in the app dashboard — which is the point.
    case "invalid":
      console.warn("[gate] event rejected", {
        reason: classification.reason
      });
      return new Response("Bad Request", { status: 400 });
  }
}
