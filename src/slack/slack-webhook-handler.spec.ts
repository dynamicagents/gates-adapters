import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  registrySql,
  useStorageReset
} from "@dynamicagents/gates-core/testing";
import { testEnv as env } from "../../test/helpers/env.js";
import {
  _resetAnchorCacheForTest,
  _resetPublicUrlCacheForTest
} from "./slack-webhook-handler.js";
import { slackHeaders } from "../../test/helpers/slack.js";
import { trigger as post } from "../../test/helpers/slack-events.js";
import {
  getConfig,
  setConfig,
  SystemConfigKeys
} from "../../test/helpers/app-configs.js";
import { getSlackUserName } from "./db/models/users.js";
import { STOP_REACTION } from "./stop-reaction.js";
import {
  completeAgentTask,
  createAgentTask
} from "@dynamicagents/gates-core/storage";
import { _resetBotInfoCacheForTest } from "./wrappers/slack.js";
import { stubSlack } from "../../test/helpers/slack-stub.js";

useStorageReset();

// The handler adds the 🛑 reaction inline via a real Slack API call, so every
// test needs global fetch stubbed. Tests that assert on the reaction re-stub
// with a capturing handler; this default keeps the rest benign.
beforeEach(() => stubSlack(() => ({ ok: true })));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Spy on a workflow binding's `create`, resolving to a throwaway instance.
// Returns the spy so tests can assert on it: what the Workflow is started with is
// what the adapter handed core.
function spyWorkflow(binding: "MESSAGE_WORKFLOW" | "CANCEL_WORKFLOW") {
  return vi
    .spyOn(env[binding], "create")
    .mockResolvedValue({} as WorkflowInstance);
}

// A channel_messages agent on C1 so the handler's target gate resolves ≥1 agent
// and still starts the message's Workflow (app_mention, edits, plain msgs).
beforeEach(async () => {
  await registrySql(
    "INSERT OR IGNORE INTO da_agents (name, kind, enabled, notify_on, a2a_endpoint, tenant_id, task_deadline_seconds, context_scope) VALUES ('wf-c1', 'remote', 1, 'channel_messages', 'https://example.com/wf-c1', 'main', 3600, 'channel')"
  );
  await registrySql(
    "INSERT OR IGNORE INTO da_agent_channels (channel_id, agent_name) VALUES ('C1', 'wf-c1')"
  );
});

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

describe("verification", () => {
  it("rejects a missing / wrong signature with 401", async () => {
    const body = JSON.stringify({ type: "url_verification", challenge: "x" });
    const bad = await slackHeaders(body, "wrong-secret");
    const res = await post(body, bad);
    expect(res.status).toBe(401);
  });

  it("rejects missing signature headers with 401", async () => {
    const body = JSON.stringify({ type: "url_verification", challenge: "x" });
    const res = await post(body, {
      "Content-Type": "application/json"
    });
    expect(res.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// url_verification challenge
// ---------------------------------------------------------------------------

describe("url_verification", () => {
  it("echoes the challenge", async () => {
    const body = JSON.stringify({
      type: "url_verification",
      challenge: "abc123"
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    const json: { challenge: string } = await res.json();
    expect(json.challenge).toBe("abc123");
  });
});

// ---------------------------------------------------------------------------
// Message Workflow — app_mention and DM
// ---------------------------------------------------------------------------

describe("message events", () => {
  it("starts the one Workflow a mention has, whichever event tells of it", async () => {
    const create = spyWorkflow("MESSAGE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvMention",
      team_id: "T1",
      event: {
        type: "app_mention",
        user: "U1",
        text: "<@UBOT> hi",
        ts: "1700000000.000100",
        channel: "C1"
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(create).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledWith({
      id: "C1-1700000000-000100",
      params: expect.objectContaining({
        turn: {
          eventId: "C1-1700000000-000100",
          ref: {
            channelId: "C1",
            threadKey: "1700000000.000100",
            replyThreadId: null,
            messageId: "1700000000.000100"
          },
          direct: false,
          text: "<@UBOT> hi",
          author: { id: "U1", displayName: null },
          at: "2023-11-14T22:13:20.000Z",
          startedBy: "U1"
        }
      })
    });
  });

  it("starts one for a direct message", async () => {
    const create = spyWorkflow("MESSAGE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvDm",
      event: {
        type: "message",
        channel_type: "im",
        user: "U2",
        text: "hey",
        ts: "1700000000.000200",
        channel: "D1"
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(create).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ id: "D1-1700000000-000200" })
    );
  });
});

// ---------------------------------------------------------------------------
// The 🛑 on the trigger message
// ---------------------------------------------------------------------------

interface ReactionAddCall {
  channel: string;
  timestamp: string;
  name: string;
}

/**
 * Capture reactions.add calls. By default all Slack calls resolve ok; pass a
 * `respond` to simulate failures (e.g. missing_scope).
 */
function captureAddReactions(
  respond: () => unknown = () => ({ ok: true })
): ReactionAddCall[] {
  const calls: ReactionAddCall[] = [];
  stubSlack((method, body) => {
    if (method === "reactions.add") {
      calls.push({
        channel: body.get("channel") ?? "",
        timestamp: body.get("timestamp") ?? "",
        name: body.get("name") ?? ""
      });
    }
    return respond();
  });
  return calls;
}

describe("the 🛑 on the trigger message", () => {
  it("adds it inline, before any agent is reached", async () => {
    // Stubbed although nothing here asserts on it: left real it dispatches to
    // `wf-c1` for real, finds no approved domain, and posts an "unreachable"
    // notice into the thread after this test has ended, which another test's
    // Slack capture then sees as a post of its own.
    spyWorkflow("MESSAGE_WORKFLOW");
    const adds = captureAddReactions();
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvReact",
      team_id: "T1",
      event: {
        type: "app_mention",
        user: "U1",
        text: "<@UBOT> hi",
        ts: "1700000000.000100",
        channel: "C1"
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);

    expect(adds).toEqual([
      {
        channel: "C1",
        timestamp: "1700000000.000100",
        name: STOP_REACTION
      }
    ]);
  });

  it("still acks 200 when adding the reaction fails (best-effort)", async () => {
    const messageCreate = spyWorkflow("MESSAGE_WORKFLOW");
    captureAddReactions(() => ({ ok: false, error: "missing_scope" }));
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvReactAddFail",
      team_id: "T1",
      event: {
        type: "app_mention",
        user: "U1",
        text: "<@UBOT> hi",
        ts: "1700000000.000100",
        channel: "C1"
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    // The message workflow is authoritative and still runs.
    expect(messageCreate).toHaveBeenCalledOnce();
  });

  describe("in a thread whose agent has a task open", () => {
    const THREAD = "1700000000.000100";

    function threadReply(eventId: string): string {
      return JSON.stringify({
        type: "event_callback",
        event_id: eventId,
        team_id: "T1",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U1",
          text: "one more thing",
          ts: "1700000000.000200",
          thread_ts: THREAD,
          channel: "C1"
        }
      });
    }

    beforeEach(() =>
      createAgentTask({
        token: "tok-open",
        taskId: "task-open",
        agentName: "wf-c1",
        channelId: "C1",
        messageId: THREAD,
        replyThreadId: THREAD,
        threadKey: THREAD,
        eventId: "EvOpen",
        startedBy: "U1",
        contextId: "ctx-1"
      })
    );

    it("gives the message none: it joins the task", async () => {
      const messageCreate = spyWorkflow("MESSAGE_WORKFLOW");
      const adds = captureAddReactions();

      expect((await post(threadReply("EvJoin"))).status).toBe(200);

      // The opening message's 🛑 is the task's; this one has nothing to stop.
      expect(adds).toEqual([]);
      expect(messageCreate).toHaveBeenCalledWith({
        id: "C1-1700000000-000200",
        params: expect.objectContaining({ shown: false })
      });
    });

    it("gives it one when the lookup fails, rather than dropping it", async () => {
      const messageCreate = spyWorkflow("MESSAGE_WORKFLOW");
      const adds = captureAddReactions();
      // The open-task lookup throws; the workflow decides for good.
      await registrySql(
        "ALTER TABLE da_agent_tasks RENAME TO agent_tasks_away"
      );
      try {
        expect((await post(threadReply("EvLookup"))).status).toBe(200);
      } finally {
        await registrySql(
          "ALTER TABLE agent_tasks_away RENAME TO da_agent_tasks"
        );
      }

      expect(adds).toHaveLength(1);
      expect(messageCreate).toHaveBeenCalledWith({
        id: "C1-1700000000-000200",
        params: expect.objectContaining({ shown: true })
      });
    });

    it("gives it one once that task has ended, since it starts another", async () => {
      await completeAgentTask("tok-open");
      const messageCreate = spyWorkflow("MESSAGE_WORKFLOW");
      const adds = captureAddReactions();

      await post(threadReply("EvAfter"));

      expect(adds).toEqual([
        { channel: "C1", timestamp: "1700000000.000200", name: STOP_REACTION }
      ]);
      expect(messageCreate).toHaveBeenCalledWith({
        id: "C1-1700000000-000200",
        params: expect.objectContaining({ shown: true })
      });
    });
  });

  it("is not added for someone joining the workspace", async () => {
    const adds = captureAddReactions();
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvJoinNoReact",
      team_id: "T1",
      event: { type: "team_join", user: { id: "U2", name: "newbie" } }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(adds).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The 🛑 a person adds, which stops the message's tasks
// ---------------------------------------------------------------------------

describe("stop reaction (cancel)", () => {
  beforeEach(() => _resetBotInfoCacheForTest());

  function reactionBody(over: { eventId?: string; user?: string } = {}) {
    return JSON.stringify({
      type: "event_callback",
      event_id: over.eventId ?? "EvStop",
      team_id: "T1",
      event: {
        type: "reaction_added",
        user: over.user ?? "U2",
        reaction: STOP_REACTION,
        item: { type: "message", channel: "C1", ts: "1700.1" }
      }
    });
  }

  it("hands core a stop for a human 🛑 on a message", async () => {
    const create = spyWorkflow("CANCEL_WORKFLOW");
    const res = await post(reactionBody());
    expect(res.status).toBe(200);
    expect(create).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledWith({
      id: "EvStop",
      params: {
        eventId: "EvStop",
        message: { channelId: "C1", messageId: "1700.1" },
        userId: "U2"
      }
    });
  });

  it("does not cancel on the gate's own 🛑 (self-reaction filter)", async () => {
    // auth.test resolves the bot user id; a reaction by that same user is ours.
    stubSlack((method) =>
      method === "auth.test"
        ? { ok: true, user_id: "UBOT", team_id: "T1" }
        : { ok: true }
    );
    const create = spyWorkflow("CANCEL_WORKFLOW");
    const res = await post(reactionBody({ eventId: "EvSelf", user: "UBOT" }));
    expect(res.status).toBe(200);
    expect(create).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Someone joining the workspace, and message edits
// ---------------------------------------------------------------------------

describe("membership events", () => {
  it("saves a new user's name from the team_join itself", async () => {
    const res = await post(
      JSON.stringify({
        type: "event_callback",
        event_id: "EvTeam",
        team_id: "T1",
        event: {
          type: "team_join",
          user: { id: "U9", profile: { display_name: "New Bie" } }
        }
      })
    );
    expect(res.status).toBe(200);
    expect(await getSlackUserName("U9")).toBe("New Bie");
  });
});

describe("message edits", () => {
  it("wakes a mention-only agent when its name appears in prevText of a message_deleted", async () => {
    // Register a mention-only agent named "del-agent" on channel C1.
    await registrySql(
      "INSERT OR IGNORE INTO da_agents (name, kind, enabled, notify_on, a2a_endpoint, tenant_id, task_deadline_seconds, context_scope) VALUES ('del-agent', 'remote', 1, 'mention', 'https://example.com/del-agent', 'main', 3600, 'channel')"
    );
    await registrySql(
      "INSERT OR IGNORE INTO da_agent_channels (channel_id, agent_name) VALUES ('C1', 'del-agent')"
    );

    const create = spyWorkflow("MESSAGE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvChDel",
      event: {
        type: "message",
        subtype: "message_deleted",
        channel: "C1",
        channel_type: "channel",
        deleted_ts: "1700000000.1",
        previous_message: {
          ts: "1700000000.1",
          user: "U4",
          text: "hey @del-agent please check this"
        }
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    // The mention-only agent must be woken even though base.text is empty.
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({
          targets: expect.arrayContaining([
            expect.objectContaining({
              agent: expect.objectContaining({ name: "del-agent" })
            })
          ])
        })
      })
    );
  });
});

// ---------------------------------------------------------------------------
// Ignored events
// ---------------------------------------------------------------------------

describe("ignored events", () => {
  it("acks 200 for a slash command", async () => {
    const body = "command=%2Ffoo&channel_id=C1&user_id=U1&team_id=T1&text=bar";
    const res = await post(body, {
      ...(await slackHeaders(body)),
      "Content-Type": "application/x-www-form-urlencoded"
    });
    expect(res.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// An event with no id, which Slack should hear of
// ---------------------------------------------------------------------------

describe("malformed envelopes", () => {
  it("rejects an app_mention with no event_id", async () => {
    const create = spyWorkflow("MESSAGE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T1",
      event: {
        type: "app_mention",
        user: "U1",
        text: "<@B1> hi",
        channel: "C1",
        ts: "1700000000.1"
      }
    });
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(create).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Retry dedupe and error handling
// ---------------------------------------------------------------------------

describe("error handling", () => {
  it("acks 200 when the workflow instance already exists (Slack retry)", async () => {
    vi.spyOn(env.MESSAGE_WORKFLOW, "create").mockRejectedValue(
      new Error("instance with id C1-1-1 already exists")
    );
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvMention",
      event: {
        type: "app_mention",
        user: "U1",
        text: "hi",
        ts: "1.1",
        channel: "C1"
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
  });

  /** Every Slack call, by method, with what a notice would carry. */
  function captureSlackCalls(): { method: string; text?: string }[] {
    const calls: { method: string; text?: string }[] = [];
    stubSlack((method, body) => {
      calls.push({ method, text: body.get("text") ?? undefined });
      return { ok: true, ts: "1.2" };
    });
    return calls;
  }

  const mention = (eventId: string) =>
    JSON.stringify({
      type: "event_callback",
      event_id: eventId,
      event: {
        type: "app_mention",
        user: "U1",
        text: "hi",
        ts: "1.1",
        channel: "C1"
      }
    });

  it("retries a create that fails, then says so in the thread, with no 🛑 on it", async () => {
    // Slack is acked before the create runs, so it never redelivers: a message
    // whose workflow never starts is lost unless the thread is told.
    const create = vi
      .spyOn(env.MESSAGE_WORKFLOW, "create")
      .mockRejectedValue(new Error("internal error"));
    const calls = captureSlackCalls();

    const res = await post(mention("EvBoom"));

    expect(res.status).toBe(200);
    expect(create).toHaveBeenCalledTimes(3);
    const posts = calls.filter((c) => c.method === "chat.postMessage");
    expect(posts).toHaveLength(1);
    expect(posts[0].text).toContain("didn't reach its agents");
    expect(calls.map((c) => c.method)).not.toContain("reactions.add");
  }, 15_000);

  it("counts a create that takes on a retry as this delivery's own", async () => {
    const create = vi
      .spyOn(env.MESSAGE_WORKFLOW, "create")
      .mockRejectedValueOnce(new Error("internal error"))
      // The first attempt did start the instance; only its answer was lost.
      .mockRejectedValueOnce(
        new Error("instance with id C1-1-1 already exists")
      );
    const calls = captureSlackCalls();

    await post(mention("EvLate"));

    expect(create).toHaveBeenCalledTimes(2);
    expect(calls.filter((c) => c.method === "chat.postMessage")).toEqual([]);
    expect(calls.map((c) => c.method)).toContain("reactions.add");
  });
});

// ---------------------------------------------------------------------------
// Team-id guard
// ---------------------------------------------------------------------------

describe("team guard", () => {
  // These assert the guard, not what the event goes on to do, so the message
  // workflow is stubbed: a real one would dispatch and post after the test.
  beforeEach(() => spyWorkflow("MESSAGE_WORKFLOW"));

  afterEach(() => {
    // Storage is reset before each test (`useStorageReset()` above); only the
    // isolate-level memo needs manual clearing.
    _resetAnchorCacheForTest();
  });

  it("passes through when no anchor is stored (bootstrap grace window)", async () => {
    // No anchor set — first event ever should be allowed.
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvGrace",
      team_id: "T_ANY",
      event: {
        type: "app_mention",
        user: "U1",
        text: "hi",
        ts: "1.1",
        channel: "C1"
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
  });

  it("passes through when event team_id matches the pinned anchor", async () => {
    await setConfig(SystemConfigKeys.SLACK_TEAM_ID, "T_MATCH");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvMatch",
      team_id: "T_MATCH",
      event: {
        type: "app_mention",
        user: "U1",
        text: "hi",
        ts: "1.1",
        channel: "C1"
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
  });

  it("returns 403 when event team_id mismatches the pinned anchor", async () => {
    await setConfig(SystemConfigKeys.SLACK_TEAM_ID, "T_RIGHT");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvBad",
      team_id: "T_WRONG",
      event: {
        type: "app_mention",
        user: "U1",
        text: "hi",
        ts: "1.1",
        channel: "C1"
      }
    });
    const res = await post(body);
    expect(res.status).toBe(403);
  });

  it("blocks a team_join with a mismatching team_id, and saves no name", async () => {
    await setConfig(SystemConfigKeys.SLACK_TEAM_ID, "T_RIGHT");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvBadTeamJoin",
      team_id: "T_WRONG",
      event: { type: "team_join", user: { id: "U2", name: "stranger" } }
    });
    const res = await post(body);
    expect(res.status).toBe(403);
    expect(await getSlackUserName("U2")).toBeNull();
  });

  it("passes through when the event carries no team_id (skip-check path)", async () => {
    // Anchor is pinned but event has no team_id — should still pass (Q6).
    await setConfig(SystemConfigKeys.SLACK_TEAM_ID, "T_RIGHT");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvNoTeam",
      // no team_id field at the envelope level
      event: { type: "team_join", user: { id: "U2", name: "newbie" } }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(await getSlackUserName("U2")).toBe("newbie");
  });

  it("url_verification challenge is never blocked by the team guard", async () => {
    await setConfig(SystemConfigKeys.SLACK_TEAM_ID, "T_RIGHT");
    const body = JSON.stringify({
      type: "url_verification",
      challenge: "abc_guard"
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    const json: { challenge: string } = await res.json();
    expect(json.challenge).toBe("abc_guard");
  });
});

// ---------------------------------------------------------------------------
// Public-URL discovery — the JWT issuer/jku anchor is recorded only AFTER the
// Slack signature is verified, so an unauthenticated caller can't poison it.
// ---------------------------------------------------------------------------

describe("public url discovery", () => {
  afterEach(() => {
    _resetPublicUrlCacheForTest();
  });

  it("persists the gate public origin after a verified request", async () => {
    _resetPublicUrlCacheForTest();
    const body = JSON.stringify({ type: "url_verification", challenge: "x" });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(await getConfig(SystemConfigKeys.PUBLIC_URL)).toBe(
      "https://example.com"
    );
  });

  it("tries again at the next request when it could not be stored", async () => {
    _resetPublicUrlCacheForTest();
    const body = JSON.stringify({ type: "url_verification", challenge: "x" });
    vi.spyOn(env.GATE_REGISTRY, "getByName").mockImplementationOnce(() => {
      throw new Error("registry unavailable");
    });
    await expect(post(body)).rejects.toThrow("registry unavailable");
    expect(await getConfig(SystemConfigKeys.PUBLIC_URL)).toBeNull();

    await post(body);

    expect(await getConfig(SystemConfigKeys.PUBLIC_URL)).toBe(
      "https://example.com"
    );
  });

  it("does NOT persist the origin when the signature is invalid", async () => {
    _resetPublicUrlCacheForTest();
    const body = JSON.stringify({ type: "url_verification", challenge: "x" });
    const bad = await slackHeaders(body, "wrong-secret");
    const res = await post(body, bad);
    expect(res.status).toBe(401);
    expect(await getConfig(SystemConfigKeys.PUBLIC_URL)).toBeNull();
  });
});
