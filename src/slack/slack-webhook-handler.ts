import {
  verifySlackRequest,
  parseSlackWebhookBody,
  SlackWebhookVerificationError
} from "@chat-adapter/slack/webhook";
import { classifyEvent } from "./classify.js";
import { slackEnv } from "./env.js";
import { getSlackTeamId } from "./db/models/configs.js";
import { upsertSlackUser } from "./db/models/users.js";
import { recordVerifiedOrigin } from "@dynamicagents/gates-core/storage";
import { receiveStop, receiveTurn } from "@dynamicagents/gates-core/turns";
import { inboundTurn } from "./turn.js";
import { getBotUserId } from "./wrappers/slack.js";

const OK = () => new Response("ok", { status: 200 });

// ---------------------------------------------------------------------------
// Team-id guard — stored anchor check with isolate-level memoization
// ---------------------------------------------------------------------------

/**
 * Isolate-level memo of the pinned Slack team_id anchor. Starts as null
 * (not yet loaded). Once the anchor is read from the registry and found to be a
 * non-null string, it is cached here for the lifetime of the isolate,
 * avoiding a registry call on every subsequent request.
 *
 * While the anchor is unset (bootstrap grace) this stays null and each request
 * reads it again, which is cheap given the grace window is temporary.
 */
let cachedAnchorTeamId: string | null = null;

/** Reset the isolate-level anchor cache. Only for test isolation. */
export function _resetAnchorCacheForTest(): void {
  cachedAnchorTeamId = null;
}

/**
 * Isolate-level memo of the gate's public origin (the JWT `iss` + `jku` host
 * for remote agents). Discovered from the first *signature-verified* Slack
 * request and stored once per isolate, so core's Workflows, which
 * have no `Request` in scope, can read it when signing gate tokens. Resets to
 * null on cold start (new deploy, domain change), triggering a fresh write.
 */
let cachedPublicUrl: string | null = null;

/** Reset the isolate-level public-url cache. Only for test isolation. */
export function _resetPublicUrlCacheForTest(): void {
  cachedPublicUrl = null;
}

/**
 * Persist the gate's public origin, derived from a request that has already
 * passed Slack signature verification — so an unauthenticated caller can never
 * set or poison this trust anchor. Cheap after the first write: the isolate memo
 * short-circuits every subsequent request.
 */
async function discoverPublicUrl(request: Request): Promise<void> {
  if (cachedPublicUrl !== null) return;
  const origin = new URL(request.url).origin;
  await recordVerifiedOrigin(origin);
  // Only once it is stored: after a write that failed, the next request writes it.
  cachedPublicUrl = origin;
}

/**
 * Enforce the team_id invariant: every request must come from the workspace
 * whose `team_id` was pinned on first reconcile. On mismatch, log and return
 * a 403. Passes through when the anchor is not yet set (bootstrap grace) or
 * when the event carries no `team_id`.
 *
 * Uses an isolate-level memo so the anchor is read at most once per isolate
 * lifetime. Until it is pinned, each request does a single read.
 */
export async function guardTeamId(
  eventTeamId: string | undefined
): Promise<Response | null> {
  if (!eventTeamId) return null; // no team_id in this event — skip check

  if (cachedAnchorTeamId === null) {
    const anchor = await getSlackTeamId();
    if (anchor !== null) {
      cachedAnchorTeamId = anchor; // pin once; never cleared in production
    }
  }

  if (cachedAnchorTeamId === null) {
    // Anchor not yet pinned — bootstrap grace; reconcile will set it on its next run.
    console.log(
      "[gate] team_id anchor not yet set — skipping guard (bootstrap grace)"
    );
    return null;
  }

  if (eventTeamId !== cachedAnchorTeamId) {
    console.error("[gate] team_id mismatch — rejecting event", {
      eventTeamId,
      anchor: cachedAnchorTeamId
    });
    return new Response("Forbidden", { status: 403 });
  }

  return null;
}

// ---------------------------------------------------------------------------
// Entry point — called by the gate fetch handler
// ---------------------------------------------------------------------------

/**
 * Verify the Slack signature, classify the event, run the team-id guard,
 * hand it to core, and return 200 before any agent work runs.
 *
 * Returns 401 on bad signature, 403 on team_id mismatch, 400 on a malformed
 * delivery (an event envelope with no `event_id`), and 200 for everything else —
 * including ignored events, event ids core has already seen, and a failure after
 * the ack, which Slack never hears of. For a message, core tells its thread.
 */
export async function handleSlackEvent(
  request: Request,
  ctx: ExecutionContext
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

  // Signature verified above — safe to record the gate's public origin now.
  await discoverPublicUrl(request);

  const payload = parseSlackWebhookBody(rawBody, { headers: request.headers });
  const classification = classifyEvent(payload);

  switch (classification.kind) {
    case "challenge":
      console.log("[gate] url_verification challenge");
      return Response.json({ challenge: classification.challenge });

    case "message": {
      const guardResponse = await guardTeamId(classification.params.teamId);
      if (guardResponse) return guardResponse;
      // Off-path, so the ack is never delayed.
      ctx.waitUntil(inboundTurn(classification.params).then(receiveTurn));
      return OK();
    }

    case "user-joined": {
      const guardResponse = await guardTeamId(classification.teamId);
      if (guardResponse) return guardResponse;
      const { user } = classification;
      // One idempotent write, so no Workflow: should it fail, their turns name
      // them by id until the next reconcile saves it.
      ctx.waitUntil(
        upsertSlackUser(user).catch((err: unknown) => {
          console.error("[gate] failed to save a new user's name", {
            userId: user.slackUserId,
            err: String(err)
          });
        })
      );
      return OK();
    }

    case "cancel": {
      const guardResponse = await guardTeamId(classification.params.teamId);
      if (guardResponse) return guardResponse;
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
