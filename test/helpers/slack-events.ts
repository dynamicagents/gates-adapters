import { STOP_REACTION } from "../../src/slack/stop-reaction.js";
import { handleSlackEvent } from "../../src/slack/slack-webhook-handler.js";
import { TEAM_ID } from "./gate.js";
import { slackHeaders } from "./slack.js";

const event = (eventId: string, inner: Record<string, unknown>): string =>
  JSON.stringify({
    type: "event_callback",
    event_id: eventId,
    team_id: TEAM_ID,
    event: inner
  });

/** U1 mentioning the bot in C1: at its top level, or in `threadTs`'s thread. */
export function appMention(
  eventId: string,
  ts: string,
  threadTs?: string
): string {
  return event(eventId, {
    type: "app_mention",
    channel: "C1",
    user: "U1",
    text: "<@UBOT> hi",
    ts,
    event_ts: ts,
    ...(threadTs ? { thread_ts: threadTs } : {})
  });
}

/** The message {@link appMention} is, as a subscriber to the channel's gets it. */
export function channelMessage(eventId: string, ts: string): string {
  return event(eventId, {
    type: "message",
    channel: "C1",
    channel_type: "channel",
    user: "U1",
    text: "<@UBOT> hi",
    ts,
    event_ts: ts
  });
}

/** U2 adding the 🛑 to a message in C1. */
export function stopReaction(eventId: string, ts: string): string {
  return event(eventId, {
    type: "reaction_added",
    user: "U2",
    reaction: STOP_REACTION,
    item: { type: "message", channel: "C1", ts }
  });
}

/** Deliver a signed event, and wait for what ingress runs after the ack. */
export async function trigger(
  body: string,
  headers?: Record<string, string>
): Promise<Response> {
  const waitUntilPromises: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => {
      waitUntilPromises.push(p);
    },
    passThroughOnException: () => {}
  } as unknown as ExecutionContext;
  const res = await handleSlackEvent(
    new Request("https://example.com/slack/events", {
      method: "POST",
      headers: headers ?? (await slackHeaders(body)),
      body
    }),
    ctx,
    TEAM_ID
  );
  await Promise.allSettled(waitUntilPromises);
  return res;
}
