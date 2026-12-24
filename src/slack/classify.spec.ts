import { parseSlackWebhookBody } from "@chat-adapter/slack/webhook";
import { describe, expect, it } from "vitest";
import { classifyEvent } from "./classify.js";
import { STOP_REACTION } from "./stop-reaction.js";
import type { Classification } from "./types.js";

/** What the gate makes of a delivery, through the SDK's own parser. */
function classify(body: unknown): Classification {
  return classifyEvent(
    parseSlackWebhookBody(JSON.stringify(body), {
      headers: { "content-type": "application/json" }
    })
  );
}

const deliver = (event: Record<string, unknown>, eventId = "Ev1") =>
  classify({
    type: "event_callback",
    event_id: eventId,
    team_id: "T1",
    event
  });

const TS = "1700000000.000100";

/** Where a message can be posted, and the event Slack tells of it with. */
const PLACES: [string, Record<string, unknown>][] = [
  ["a channel", { type: "message", channel: "C1", channel_type: "channel" }],
  ["a DM", { type: "message", channel: "D1", channel_type: "im" }]
];

const posted = { user: "U1", text: "hello", ts: TS };

describe.each(PLACES)("a message in %s", (_where, at) => {
  const channelId = at.channel as string;

  it("is a turn by whoever posted it", () => {
    expect(deliver({ ...at, ...posted })).toEqual({
      kind: "message",
      params: {
        eventId: `${channelId}-1700000000-000100`,
        channelId,
        threadTs: TS,
        ts: TS,
        userId: "U1",
        teamId: "T1",
        text: "hello"
      }
    });
  });

  it("keeps the thread it was posted in", () => {
    expect(
      deliver({ ...at, ...posted, thread_ts: "1690000000.000001" })
    ).toMatchObject({ params: { threadTs: "1690000000.000001", ts: TS } });
  });

  it.each(["file_share", "thread_broadcast", "me_message"])(
    "is a turn when posted as a %s",
    (subtype) => {
      expect(deliver({ ...at, ...posted, subtype })).toMatchObject({
        kind: "message",
        params: { text: "hello", userId: "U1" }
      });
    }
  );

  it("is a turn again once edited, by its author, under the edit's own id", () => {
    expect(
      deliver(
        {
          ...at,
          subtype: "message_changed",
          ts: "1700000009.000900",
          message: { ...posted, text: "new", thread_ts: "1690000000.000001" },
          previous_message: posted
        },
        "EvEdit"
      )
    ).toEqual({
      kind: "message",
      params: {
        eventId: "EvEdit",
        channelId,
        threadTs: "1690000000.000001",
        ts: TS,
        userId: "U1",
        teamId: "T1",
        text: "new",
        editKind: "edited",
        prevText: "hello"
      }
    });
  });

  it("is a turn once deleted, holding what it said", () => {
    expect(
      deliver({
        ...at,
        subtype: "message_deleted",
        deleted_ts: TS,
        previous_message: posted
      })
    ).toMatchObject({
      kind: "message",
      params: {
        eventId: "Ev1",
        ts: TS,
        userId: "U1",
        text: "",
        editKind: "deleted",
        prevText: "hello"
      }
    });
  });

  it("names whoever edited it when it names no author", () => {
    expect(
      deliver({
        ...at,
        subtype: "message_changed",
        message: { ts: TS, text: "new", edited: { user: "U2" } },
        previous_message: { ts: TS, text: "old" }
      })
    ).toMatchObject({ params: { userId: "U2" } });
  });

  const bot = { bot_id: "B1", ts: TS };
  it.each<[string, string, Record<string, unknown>]>([
    ["a bot posted it", "bot message", { ...posted, ...bot }],
    [
      "a bot posted it, by subtype",
      "bot message",
      { ...posted, subtype: "bot_message" }
    ],
    // The gate changing its own prompt: the bot is named inside the event only.
    [
      "a bot edited its own",
      "bot message",
      {
        subtype: "message_changed",
        message: { ...bot, text: "Answered: Approve" },
        previous_message: { ...bot, text: "Approve?" }
      }
    ],
    [
      "a bot deleted its own",
      "bot message",
      {
        subtype: "message_deleted",
        deleted_ts: TS,
        previous_message: { ...bot, text: "Approve?" }
      }
    ],
    // Slack fires an edit for a link it unfurled, too.
    [
      "an edit changed no word",
      "message edit with no text change",
      {
        subtype: "message_changed",
        message: { ...posted, text: "hello  world " },
        previous_message: { ...posted, text: "hello world" }
      }
    ],
    [
      "it is Slack's own notice",
      "message subtype: channel_topic",
      { ...posted, subtype: "channel_topic" }
    ],
    [
      "it names no user",
      "message without a channel, a ts or a user id",
      { text: "hello", ts: TS }
    ],
    [
      "it was deleted and names no user",
      "message without a channel, a ts or a user id",
      {
        subtype: "message_deleted",
        deleted_ts: TS,
        previous_message: { ts: TS, text: "gone" }
      }
    ]
  ])("is ignored when %s", (_when, reason, event) => {
    expect(deliver({ ...at, ...event })).toEqual({ kind: "ignore", reason });
  });
});

describe("a mention of the gate", () => {
  const mention = { ...posted, type: "app_mention", channel: "C1" };

  it("is the same turn, under the same id, as the channel message it also is", () => {
    const [, channel] = PLACES[0];
    const asMention = deliver(mention, "EvMention");
    expect(asMention).toMatchObject({ kind: "message" });
    expect(asMention).toEqual(deliver({ ...channel, ...posted }, "EvMessage"));
  });

  it("is ignored from a bot, so two of them never answer each other", () => {
    expect(deliver({ ...mention, bot_id: "B1" })).toEqual({
      kind: "ignore",
      reason: "bot message"
    });
  });
});

describe("a reaction", () => {
  const reaction = {
    type: "reaction_added",
    user: "U2",
    reaction: STOP_REACTION,
    item: { type: "message", channel: "C1", ts: TS }
  };

  it("is a stop when it is the 🛑, on a message", () => {
    expect(deliver(reaction)).toEqual({
      kind: "cancel",
      params: {
        eventId: "Ev1",
        channelId: "C1",
        ts: TS,
        userId: "U2",
        teamId: "T1"
      }
    });
  });

  it.each([
    ["another emoji", { reaction: "thumbsup" }],
    ["on a file", { item: { type: "file", file: "F1" } }],
    ["by nobody", { user: undefined }],
    ["taken off", { type: "reaction_removed" }]
  ])("is ignored when it is %s", (_what, over) => {
    expect(deliver({ ...reaction, ...over }).kind).toBe("ignore");
  });
});

describe("someone joining the workspace", () => {
  it.each([
    ["their display name", { display_name: "New Bie", real_name: "N. B." }],
    ["their real name when they chose none", { real_name: "New Bie" }]
  ])("is known by %s", (_what, profile) => {
    expect(
      deliver({ type: "team_join", user: { id: "U9", name: "nb", profile } })
    ).toEqual({
      kind: "user-joined",
      user: { slackUserId: "U9", displayName: "New Bie" },
      teamId: "T1"
    });
  });

  it("is ignored when the event names nobody", () => {
    expect(deliver({ type: "team_join", user: { id: "U9" } }).kind).toBe(
      "ignore"
    );
  });
});

describe("everything else", () => {
  // Being able to post in a channel is the permission, so who joins or leaves
  // one, the admin channel included, is nothing for the gate to record.
  it.each(["member_joined_channel", "member_left_channel", "channel_rename"])(
    "ignores %s",
    (type) => {
      expect(deliver({ type, user: "U2", channel: "C1" })).toEqual({
        kind: "ignore",
        reason: `unsupported event: ${type}`
      });
    }
  );

  it("answers Slack's challenge", () => {
    expect(classify({ type: "url_verification", challenge: "abc" })).toEqual({
      kind: "challenge",
      challenge: "abc"
    });
  });

  it.each([
    ["app_mention", { ...posted, channel: "C1" }],
    ["message", { ...posted, channel: "C1" }],
    ["reaction_added", { reaction: STOP_REACTION }]
  ])("refuses a %s with no event id", (type, event) => {
    expect(
      classify({ type: "event_callback", event: { type, ...event } }).kind
    ).toBe("invalid");
  });

  // Neither is an event delivery, so neither owes an event id.
  it.each(["app_rate_limited", "some_unknown_thing"])(
    "ignores a %s, which carries no event",
    (type) => {
      expect(classify({ type }).kind).toBe("ignore");
    }
  );
});
