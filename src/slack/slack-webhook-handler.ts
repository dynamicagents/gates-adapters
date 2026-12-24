import {
  verifySlackRequest,
  parseSlackWebhookBody,
  SlackWebhookVerificationError
} from "@chat-adapter/slack/webhook";
import type { SlackWebhookPayload } from "@chat-adapter/slack/webhook";
import { slackEnv } from "./env.js";
import { isRecord, str } from "./util/json.js";
import { normalizeWhitespace } from "./util/text-diff.js";
import { pickDisplayName } from "./util/slack-text.js";
import { getSlackTeamId } from "./db/models/configs.js";
import { upsertSlackUser } from "./db/models/users.js";
import { recordVerifiedOrigin } from "@dynamicagents/gates-core/storage";
import { receiveStop, receiveTurn } from "@dynamicagents/gates-core/turns";
import { STOP_REACTION } from "./stop-reaction.js";
import { inboundTurn } from "./turn.js";
import { getBotUserId } from "./wrappers/slack.js";
import type { Classification } from "./types.js";
export type { Classification };

const MESSAGE_EDIT_SUBTYPES = new Set(["message_changed", "message_deleted"]);

function userIdOf(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (isRecord(value)) return str(value.id);
  return undefined;
}

/** Extracted fields for a message edit/delete, normalized from the inner event. */
interface MessageEdit {
  editKind: "edited" | "deleted";
  ts?: string;
  threadTs?: string;
  userId?: string;
  /** New text after edit (empty for deletes). */
  text: string;
  /** Prior text — the transcript on delete, the before-image on edit. */
  prevText?: string;
  /**
   * Bot id of the edited/deleted message's author, when it was posted by an app.
   * A `message_changed` carries this on the nested `message` (not the top-level
   * event), so the outer bot filter misses it. Present ⇒ the gate's own edit
   * (e.g. swapping a HITL prompt to its answered state); such edits are dropped,
   * never fed back as a turn.
   */
  botId?: string;
}

/**
 * Pull the edit/delete shape out of a Slack `message` event. `message_changed`
 * carries the new body in `event.message` and the old in `event.previous_message`;
 * `message_deleted` carries only `previous_message` plus `deleted_ts`. Returns the
 * authored ts/user (not the edit's own ts) so the feed turn attributes the origin.
 */
function messageEditFromEvent(raw: unknown, subtype: string): MessageEdit {
  const event = isRecord(raw) ? (isRecord(raw.event) ? raw.event : raw) : {};
  const inner = isRecord(event.message) ? event.message : undefined;
  const prev = isRecord(event.previous_message)
    ? event.previous_message
    : undefined;
  const prevText = str(prev?.text);
  if (subtype === "message_deleted") {
    return {
      editKind: "deleted",
      ts: str(event.deleted_ts) ?? str(prev?.ts),
      threadTs: str(prev?.thread_ts),
      userId: userIdOf(prev?.user),
      text: "",
      prevText,
      botId: str(prev?.bot_id)
    };
  }
  const edited = isRecord(inner?.edited) ? inner.edited : undefined;
  return {
    editKind: "edited",
    ts: str(inner?.ts) ?? str(event.ts),
    threadTs: str(inner?.thread_ts) ?? str(prev?.thread_ts),
    userId:
      userIdOf(inner?.user) ?? userIdOf(edited?.user) ?? userIdOf(prev?.user),
    text: str(inner?.text) ?? "",
    prevText,
    botId: str(inner?.bot_id)
  };
}

/**
 * True when an "edit" changed no visible text — e.g. Slack re-firing
 * `message_changed` for link unfurling/embedding, or a whitespace-only tweak.
 * These carry no signal for agents, so they are ignored rather than dispatched.
 * Deletes are never no-ops (empty `text` differs from the prior transcript).
 */
function isNoOpEdit(edit: MessageEdit): boolean {
  return (
    edit.editKind === "edited" &&
    normalizeWhitespace(edit.text) === normalizeWhitespace(edit.prevText ?? "")
  );
}

/**
 * Say what a parsed Slack webhook payload is, and so what the gate does with it.
 *
 * Exported for unit-testing in isolation. The gate calls this via
 * handleSlackEvent — not directly.
 *
 * Note: parseSlackWebhookBody only types app_mention, direct_message,
 * slash/interactive, and url_verification. Every other event (a channel
 * message, a reaction, a `team_join`) arrives as kind:"unsupported" with the
 * event type on payload.type and the full envelope on payload.raw, so we
 * classify those from raw.
 */
export function classifyEvent(payload: SlackWebhookPayload): Classification {
  // Returned above the event-id gate: a challenge carries no `event_id`.
  if (payload.kind === "url_verification") {
    return { kind: "challenge", challenge: payload.challenge };
  }

  // `unsupported` is the Chat SDK's Slack adapter's catch-all (`raw: unknown`), so it carries both
  // real Events API envelopes (joins, reactions, channel messages) and any
  // other POST that reached this route. Only an `event_callback` envelope is an
  // event delivery and therefore owes us an `event_id`.
  const envelope =
    payload.kind === "unsupported" && isRecord(payload.raw)
      ? payload.raw
      : undefined;
  const isEventDelivery =
    payload.kind === "app_mention" ||
    payload.kind === "direct_message" ||
    str(envelope?.type) === "event_callback";
  if (!isEventDelivery) {
    // Slash commands, interactive payloads, `app_rate_limited`, non-Slack POSTs —
    // acked and dropped as before. These never carry an `event_id`, so they must
    // clear the gate below rather than be rejected by it.
    return payload.kind === "unsupported"
      ? { kind: "ignore", reason: `unsupported event: ${payload.type}` }
      : { kind: "ignore", reason: `interactive: ${payload.kind}` };
  }

  // `event_id` is Slack's idempotency key and this gate's dedupe anchor: core
  // derives its Workflow instance ids and the task tokens from it. Minting a substitute (a random UUID) would make a Slack
  // retry miss every one of those and double-dispatch the whole fan-out, so an
  // event delivery without one is rejected rather than guessed at. Narrowing this
  // once here is what lets every branch below use `eventId` directly.
  const eventId =
    payload.kind === "app_mention" || payload.kind === "direct_message"
      ? payload.eventId
      : str(envelope?.event_id);
  if (!eventId) {
    return { kind: "invalid", reason: `${payload.kind} without an event id` };
  }

  switch (payload.kind) {
    case "app_mention":
      if (!payload.userId) {
        return { kind: "ignore", reason: "app_mention without a user id" };
      }
      return {
        kind: "message",
        params: {
          eventId,
          channelId: payload.channelId,
          threadTs: payload.threadTs,
          ts: payload.ts,
          userId: payload.userId,
          teamId: payload.teamId,
          text: payload.text
        }
      };

    case "direct_message": {
      if (payload.subtype && MESSAGE_EDIT_SUBTYPES.has(payload.subtype)) {
        // DM edit/delete → feed turn for the onboarding agent (DMs are an
        // implicit mention, so the agent is always woken). raw is the inner event.
        const edit = messageEditFromEvent(payload.raw, payload.subtype);
        if (edit.botId) {
          // The bot editing its own DM message (e.g. an `ask_user` prompt
          // flipping to its answered state) must never become a feed turn.
          return { kind: "ignore", reason: "bot message edit" };
        }
        if (isNoOpEdit(edit)) {
          return { kind: "ignore", reason: "message edit with no text change" };
        }
        const userId = edit.userId ?? payload.userId;
        if (!userId) {
          return {
            kind: "ignore",
            reason: "DM message edit without a user id"
          };
        }
        return {
          kind: "message",
          params: {
            eventId,
            channelId: payload.channelId,
            threadTs: edit.threadTs ?? payload.threadTs,
            ts: edit.ts ?? payload.ts,
            userId,
            teamId: payload.teamId,
            text: edit.text,
            prevText: edit.prevText,
            editKind: edit.editKind
          }
        };
      }
      if (payload.botId || payload.subtype === "bot_message") {
        return { kind: "ignore", reason: "bot message" };
      }
      if (!payload.userId) {
        return { kind: "ignore", reason: "direct message without a user id" };
      }
      return {
        kind: "message",
        params: {
          eventId,
          channelId: payload.channelId,
          threadTs: payload.threadTs,
          ts: payload.ts,
          userId: payload.userId,
          teamId: payload.teamId,
          text: payload.text
        }
      };
    }

    case "unsupported": {
      const eventType = payload.type;
      const event =
        envelope && isRecord(envelope.event) ? envelope.event : undefined;
      const subtype = event ? str(event.subtype) : undefined;

      // 🛑 stop reaction → cancel the reacted message's in-flight fan-out. Only
      // the STOP_REACTION on a message item is actionable; every other emoji and
      // `reaction_removed` falls through to `ignore`. The reactor (event.user) is
      // carried so the handler can drop the gate's own initial reaction.
      if (eventType === "reaction_added" && event) {
        const reaction = str(event.reaction);
        if (reaction !== STOP_REACTION) {
          return {
            kind: "ignore",
            reason: `reaction: ${reaction ?? "unknown"}`
          };
        }
        const item = isRecord(event.item) ? event.item : undefined;
        const channelId = item ? str(item.channel) : undefined;
        const ts = item ? str(item.ts) : undefined;
        const userId = userIdOf(event.user);
        if (!channelId || !ts) {
          return {
            kind: "ignore",
            reason: "stop reaction without a message item"
          };
        }
        if (!userId) {
          return { kind: "ignore", reason: "stop reaction without a user id" };
        }
        return {
          kind: "cancel",
          params: {
            eventId,
            channelId,
            ts,
            userId,
            teamId: envelope ? str(envelope.team_id) : undefined
          }
        };
      }

      // Someone new in the workspace. The event carries their profile, so their
      // name is saved now rather than at the next reconcile.
      if (eventType === "team_join" && event) {
        const user = isRecord(event.user) ? event.user : undefined;
        const profile = isRecord(user?.profile) ? user.profile : undefined;
        const slackUserId = str(user?.id);
        const displayName = pickDisplayName(
          str(profile?.display_name),
          str(profile?.real_name),
          str(user?.name)
        );
        if (!slackUserId || !displayName) {
          return { kind: "ignore", reason: "team_join without a user or name" };
        }
        return {
          kind: "user-joined",
          user: { slackUserId, displayName },
          teamId: envelope ? str(envelope.team_id) : undefined
        };
      }

      // Plain channel messages (and their edits/deletes) arrive here because the
      // Chat SDK's Slack adapter only types app_mention + DMs. Every one becomes a feed turn so
      // channel_messages agents see the full channel reality; mention agents are
      // filtered later by name. Bot/system traffic and senderless events are dropped.
      if (eventType === "message" && event) {
        if (str(event.bot_id) || subtype === "bot_message") {
          return { kind: "ignore", reason: "bot message" };
        }
        const channelId = str(event.channel);
        if (!channelId) {
          return { kind: "ignore", reason: "message without a channel" };
        }
        if (subtype && MESSAGE_EDIT_SUBTYPES.has(subtype)) {
          const edit = messageEditFromEvent(event, subtype);
          if (edit.botId) {
            // The bot editing its own message (e.g. a HITL prompt flipping to its
            // answered state) — the outer bot filter can't see the nested author.
            return { kind: "ignore", reason: "bot message edit" };
          }
          if (isNoOpEdit(edit)) {
            return {
              kind: "ignore",
              reason: "message edit with no text change"
            };
          }
          if (!edit.userId) {
            return { kind: "ignore", reason: "message edit without a user id" };
          }
          return {
            kind: "message",
            params: {
              eventId,
              channelId,
              threadTs: edit.threadTs ?? edit.ts ?? "",
              ts: edit.ts ?? "",
              userId: edit.userId,
              teamId: envelope ? str(envelope.team_id) : undefined,
              text: edit.text,
              prevText: edit.prevText,
              editKind: edit.editKind
            }
          };
        }
        if (subtype) {
          return { kind: "ignore", reason: `message subtype: ${subtype}` };
        }
        const userId = userIdOf(event.user);
        if (!userId) {
          return {
            kind: "ignore",
            reason: "channel message without a user id"
          };
        }
        const ts = str(event.ts) ?? "";
        return {
          kind: "message",
          params: {
            eventId,
            channelId,
            threadTs: str(event.thread_ts) ?? ts,
            ts,
            userId,
            teamId: envelope ? str(envelope.team_id) : undefined,
            text: str(event.text) ?? ""
          }
        };
      }

      return { kind: "ignore", reason: `unsupported event: ${eventType}` };
    }

    // slash_command, block_actions, block_suggestion, view_submission, view_closed
    default:
      return { kind: "ignore", reason: `interactive: ${payload.kind}` };
  }
}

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
