import { STARTED_BY_PROCESS } from "@dynamicagents/gates-core/storage";
import type { TurnAuthor } from "@dynamicagents/gates-core/dispatch";
import type { InboundTurn } from "@dynamicagents/gates-core/turns";
import { getSlackUserName } from "./db/models/users.js";
import type { ClassifiedMessageParams } from "./types.js";
import { slackTsToIso } from "./util/slack-ts.js";
import { renderEditDiff } from "./util/text-diff.js";

/**
 * Render the body fanned out to agents. Plain turns carry the user text; edits
 * and deletes become a feed turn describing the change so agents stay aware of
 * the evolving channel reality (A2A has no edit/delete primitive).
 *
 * Edits send only a compact diff (the agent already holds the prior message in
 * session), not both full bodies — see {@link renderEditDiff}.
 */
export function feedText(p: ClassifiedMessageParams): string {
  if (p.editKind === "deleted") {
    return `[deleted a message (ts ${p.ts})] ${p.prevText ?? ""}`.trim();
  }
  if (p.editKind === "edited") {
    const diff = renderEditDiff(p.prevText ?? "", p.text);
    return `[edited a message (ts ${p.ts})] changed:\n${diff}`;
  }
  return p.text;
}

/** Whoever wrote a turn. One the directory has no name for yet is named by id. */
export async function authorOf(userId: string): Promise<TurnAuthor> {
  return {
    id: userId,
    displayName: await getSlackUserName(userId).catch(() => null)
  };
}

/** A classified Slack message as core takes it. */
export async function inboundTurn(
  p: ClassifiedMessageParams
): Promise<InboundTurn> {
  return {
    eventId: p.eventId,
    ref: {
      channelId: p.channelId,
      // A top-level message starts the thread its own `ts` names.
      threadKey: p.threadTs || p.ts,
      // A real thread reply has a `thread_ts` that is not its own `ts`.
      replyThreadId: p.threadTs && p.threadTs !== p.ts ? p.threadTs : null,
      messageId: p.ts
    },
    // A DM's id starts with `D`, a channel's with `C` and a group's with `G`.
    direct: p.channelId.startsWith("D"),
    text: feedText(p),
    // An agent named in what an edit replaced is told of it too.
    ...(p.editKind
      ? { routingText: `${p.text} ${p.prevText ?? ""}`.trim() }
      : {}),
    author: await authorOf(p.userId),
    at: slackTsToIso(p.ts),
    // An edit and a delete carry the message's author, not whoever made the
    // change, so nobody on them asked for the work, and nobody is mentioned.
    startedBy: p.editKind ? STARTED_BY_PROCESS : p.userId
  };
}
