import type { SlackWebhookPayload } from "@chat-adapter/slack/webhook";
import { STOP_REACTION } from "../util/stop-reaction.js";
import type { Classification } from "./types.js";
import { isRecord, str } from "../util/json.js";
import { pickDisplayName } from "../util/slack-text.js";
import { normalizeWhitespace } from "../util/text-diff.js";

type SlackRecord = Record<string, unknown>;

const record = (value: unknown): SlackRecord => (isRecord(value) ? value : {});

const ignore = (reason: string): Classification => ({ kind: "ignore", reason });

/**
 * A message a person posts with something more than text. Every other subtype is
 * Slack's own notice (a join, a topic), which wakes nobody.
 */
const POSTED_SUBTYPES = new Set([
  "file_share",
  "thread_broadcast",
  "me_message"
]);

/**
 * Whether a payload came from a workspace other than `teamId`, the one the gate
 * serves: its channels and people are not this gate's, so nothing of it is
 * acted on. One that names no workspace is not another's.
 */
export function isOtherTeam(
  from: string | null | undefined,
  teamId: string
): boolean {
  if (!from || from === teamId) return false;
  console.error("[gate] refused a request from another Slack workspace", {
    from,
    teamId
  });
  return true;
}

/** An Events API delivery, however far the Chat SDK's parser typed it. */
function deliveryOf(payload: SlackWebhookPayload) {
  if (payload.kind === "app_mention" || payload.kind === "direct_message") {
    const { raw: event, eventId, teamId } = payload;
    return { event, eventId, teamId };
  }
  const envelope = payload.kind === "unsupported" ? record(payload.raw) : {};
  if (envelope.type !== "event_callback") return undefined;
  return {
    event: record(envelope.event),
    eventId: str(envelope.event_id),
    teamId: str(envelope.team_id)
  };
}

/**
 * Say what a parsed Slack webhook payload is, and so what the gate does with it.
 *
 * The Chat SDK types a mention and a direct message, and hands everything else
 * over as `unsupported` with its envelope, a channel's message included. The two
 * typed ones carry the event they were read from, so all of them are read here
 * from the event Slack sent, by the same rules. `teamId` is the workspace the gate
 * serves.
 */
export function classifyEvent(
  payload: SlackWebhookPayload,
  teamId: string
): Classification {
  if (payload.kind === "url_verification") {
    return { kind: "challenge", challenge: payload.challenge };
  }
  const delivery = deliveryOf(payload);
  if (!delivery) {
    return ignore(
      `not an event: ${payload.kind === "unsupported" ? payload.type : payload.kind}`
    );
  }
  if (isOtherTeam(delivery.teamId, teamId)) return { kind: "other-team" };
  // What the gate does once per event hangs on its id, so a delivery without one
  // is refused rather than given a made-up id that a retry of it would miss.
  const { event, eventId } = delivery;
  if (!eventId) return { kind: "invalid", reason: "event without an event id" };

  switch (event.type) {
    case "app_mention":
    case "message":
      return classifyMessage(event, eventId);
    case "reaction_added": {
      if (event.reaction !== STOP_REACTION) return ignore("another reaction");
      const item = record(event.item);
      const [channelId, ts, userId] = [item.channel, item.ts, event.user].map(
        str
      );
      if (!channelId || !ts || !userId)
        return ignore("incomplete stop reaction");
      return {
        kind: "cancel",
        params: { eventId, channelId, ts, userId }
      };
    }
    case "team_join": {
      const user = record(event.user);
      const profile = record(user.profile);
      const slackUserId = str(user.id);
      const displayName = pickDisplayName(
        str(profile.display_name),
        str(profile.real_name),
        str(user.name)
      );
      if (!slackUserId || !displayName) {
        return ignore("team_join without a user or name");
      }
      return {
        kind: "user-joined",
        user: { slackUserId, displayName }
      };
    }
    default:
      return ignore(`unsupported event: ${String(event.type)}`);
  }
}

/**
 * A message posted, edited or deleted, in a channel or a DM. An edit carries the
 * message as it now is in `message` and as it was in `previous_message`; a delete
 * only the latter. Its author, thread and `ts` are the message's own, never the
 * edit's.
 *
 * No bot's message is ever a turn, one that mentions the gate included: two
 * agents that answer each other would never stop. An edit says whose it is on the
 * message inside it, so the gate's own edit of a prompt is caught there.
 */
function classifyMessage(event: SlackRecord, eventId: string): Classification {
  const subtype = str(event.subtype);
  const editKind =
    subtype === "message_changed"
      ? "edited"
      : subtype === "message_deleted"
        ? "deleted"
        : undefined;
  const prev = record(event.previous_message);
  const message =
    editKind === "edited"
      ? record(event.message)
      : editKind === "deleted"
        ? prev
        : event;

  if (event.bot_id || message.bot_id || subtype === "bot_message") {
    return ignore("bot message");
  }
  if (subtype && !editKind && !POSTED_SUBTYPES.has(subtype)) {
    return ignore(`message subtype: ${subtype}`);
  }
  const text = editKind === "deleted" ? "" : (str(message.text) ?? "");
  const prevText = str(prev.text);
  if (
    editKind === "edited" &&
    normalizeWhitespace(text) === normalizeWhitespace(prevText ?? "")
  ) {
    return ignore("message edit with no text change");
  }
  const channelId = str(event.channel);
  const ts = str(message.ts) ?? str(event.deleted_ts) ?? str(event.ts);
  const userId =
    str(message.user) ?? str(record(message.edited).user) ?? str(prev.user);
  if (!channelId || !ts || !userId) {
    return ignore("message without a channel, a ts or a user id");
  }
  return {
    kind: "message",
    params: {
      eventId: editKind ? eventId : postedId(channelId, ts),
      channelId,
      threadTs: str(message.thread_ts) ?? str(prev.thread_ts) ?? ts,
      ts,
      userId,
      text,
      ...(editKind ? { editKind, prevText } : {})
    }
  };
}

/**
 * The id of a posted message, whichever event tells of it. A mention in a channel
 * arrives twice where the app subscribes to both `app_mention` and
 * `message.channels`, under two event ids, and core takes an id once. An edit or a
 * delete keeps its event's own, since it has the `ts` of the message it changes.
 * The dot goes because core uses the id as a Workflow instance's, which takes none.
 */
function postedId(channelId: string, ts: string): string {
  return `${channelId}-${ts.replace(".", "-")}`;
}
