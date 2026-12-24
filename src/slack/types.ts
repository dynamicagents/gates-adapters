import type { UpsertSlackUserInput } from "./db/models/users.js";

// ---------------------------------------------------------------------------
// What the classifier read from an event, in Slack's own terms
// ---------------------------------------------------------------------------

/** A message, an edit or a delete. `inboundTurn` puts it in core's terms. */
export interface ClassifiedMessageParams {
  /** The same for every event that tells of one posted message; an edit's own. */
  eventId: string;
  channelId: string;
  threadTs: string;
  ts: string;
  userId: string;
  text: string;
  /** Set for edits/deletes: the message's prior text (transcript on delete). */
  prevText?: string;
  /** Marks an edit or a delete, which agents are told of as a change. */
  editKind?: "edited" | "deleted";
}

/**
 * A 🛑 added to a message: the message it is on (`channelId` and `ts`), and who
 * added it, since the gate's own 🛑 arrives here too.
 */
export interface ClassifiedStopParams {
  /** The reaction event's own Slack `event_id` (dedupe key for Slack retries). */
  eventId: string;
  channelId: string;
  /** `ts` of the reacted-to (trigger) message. */
  ts: string;
  /** Slack user who added the reaction. */
  userId: string;
}

// ---------------------------------------------------------------------------
// Classification — the routing verdict produced by classifyEvent()
// ---------------------------------------------------------------------------

export type Classification =
  | { kind: "challenge"; challenge: string }
  | { kind: "message"; params: ClassifiedMessageParams }
  /** Someone joined the workspace: their name is saved, and nothing else runs. */
  | { kind: "user-joined"; user: UpsertSlackUserInput }
  | { kind: "cancel"; params: ClassifiedStopParams }
  | { kind: "ignore"; reason: string }
  /** From a workspace this gate does not serve: refused, whatever it is. */
  | { kind: "other-team" }
  /**
   * Malformed delivery — acked with a 4xx rather than a 200, so the failure is
   * visible in Slack's app dashboard instead of silently swallowed. Distinct from
   * `ignore`, which is a well-formed event we simply have no interest in.
   */
  | { kind: "invalid"; reason: string };
