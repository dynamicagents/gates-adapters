import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { introspectWorkflow } from "cloudflare:test";
import { SendMessageResponse, Task, TaskState } from "@a2a-js/sdk";
import {
  attachAgentChannel,
  createHitlForm,
  getHitlForm,
  getOpenAgentTaskInThread,
  registerAgent,
  setHitlFormPromptMessageId,
  STARTED_BY_PROCESS
} from "@dynamicagents/gates-core/storage";
import { useStorageReset } from "@dynamicagents/gates-core/testing";
import { makeTask } from "../../test/helpers/a2a.js";
import { setAllowedRemoteAgentDomains } from "../../test/helpers/app-configs.js";
import { testEnv as env } from "../../test/helpers/env.js";
import { choiceForm } from "../../test/helpers/hitl.js";
import {
  appMention,
  channelMessage,
  stopReaction,
  trigger
} from "../../test/helpers/slack-events.js";
import { upsertSlackUser } from "./db/models/users.js";
import { _resetPublicUrlCacheForTest } from "./slack-webhook-handler.js";
import { STOP_REACTION } from "./stop-reaction.js";
import { feedText, inboundTurn } from "./turn.js";
import type { ClassifiedMessageParams } from "./types.js";

useStorageReset();

function classified(
  overrides: Partial<ClassifiedMessageParams> = {}
): ClassifiedMessageParams {
  return {
    eventId: "Ev1",
    channelId: "C1",
    threadTs: "1700.1",
    ts: "1700.1",
    userId: "U1",
    text: "hello world",
    ...overrides
  };
}

describe("inboundTurn", () => {
  // The thread a message is in, which a later one is matched against to join its
  // task, and the thread a reply to it goes in, which a top-level message has
  // none of.
  it.each([
    ["a top-level message whose thread_ts is its own ts", "1700.1", null],
    ["a top-level message with no thread_ts", "", null],
    ["a reply in a thread", "1699.0", "1699.0"]
  ])("places %s", async (_what, threadTs, replyThreadId) => {
    const { ref } = await inboundTurn(classified({ threadTs }));
    expect(ref).toEqual({
      channelId: "C1",
      messageId: "1700.1",
      threadKey: replyThreadId ?? "1700.1",
      replyThreadId
    });
  });

  it.each([
    ["D012", true],
    ["C012", false],
    ["G012", false]
  ])("takes a message in %s as direct: %s", async (channelId, direct) => {
    expect((await inboundTurn(classified({ channelId }))).direct).toBe(direct);
  });

  it("is dated by its own ts", async () => {
    const { at } = await inboundTurn(classified({ ts: "1719331800.123456" }));
    expect(at).toBe("2024-06-25T16:10:00.123Z");
  });

  it("names the author from the directory", async () => {
    await upsertSlackUser({ slackUserId: "U1", displayName: "Ada" });
    const { author } = await inboundTurn(classified());
    expect(author).toEqual({ id: "U1", displayName: "Ada" });
  });

  it("takes a message by someone the directory has no name for yet", async () => {
    const { author } = await inboundTurn(classified());
    expect(author).toEqual({ id: "U1", displayName: null });
  });

  it("is started by the sender of a plain message, who asked for the work", async () => {
    const turn = await inboundTurn(classified({ text: "do it" }));
    expect(turn).toMatchObject({ text: "do it", startedBy: "U1" });
    expect(turn.routingText).toBeUndefined();
  });

  // The user id on an edit or a delete is the message's author, not whoever
  // made the change, so there is nobody on it to ask for an approval.
  it.each(["edited", "deleted"] as const)(
    "is started by nobody for a message that was %s",
    async (editKind) => {
      const turn = await inboundTurn(
        classified({ editKind, userId: "U_AUTHOR", prevText: "what was there" })
      );
      expect(turn.author.id).toBe("U_AUTHOR");
      expect(turn.startedBy).toBe(STARTED_BY_PROCESS);
    }
  );

  it("looks for an agent's name in what an edit replaced, too", async () => {
    const turn = await inboundTurn(
      classified({ editKind: "edited", text: "new", prevText: "@helper old" })
    );
    expect(turn.routingText).toBe("new @helper old");
  });
});

describe("feedText", () => {
  it("returns the message text verbatim for a plain message", () => {
    expect(feedText(classified({ text: "plain message" }))).toBe(
      "plain message"
    );
  });

  it("renders an edit as a wdiff of the changed words", () => {
    const result = feedText(
      classified({
        editKind: "edited",
        text: "the new text here",
        prevText: "the old text here"
      })
    );
    expect(result).toContain("edited");
    // Only the changed word is marked; unchanged surrounding words stay as context.
    expect(result).toContain("[-old-]");
    expect(result).toContain("[+new+]");
    expect(result).not.toContain("before:");
  });

  it("sends only the diff and its context, not the whole body, for a long edit", () => {
    const shared = "x".repeat(400);
    const result = feedText(
      classified({
        editKind: "edited",
        text: `${shared} alpha ${shared}`,
        prevText: `${shared} omega ${shared}`
      })
    );
    expect(result).toContain("[-omega-]");
    expect(result).toContain("[+alpha+]");
    // The full 400-char blocks must not be resent: context is truncated with an ellipsis.
    expect(result).not.toContain(shared);
    expect(result).toContain("…");
  });

  it("renders a delete with the prior text as transcript", () => {
    const result = feedText(
      classified({ editKind: "deleted", text: "", prevText: "deleted content" })
    );
    expect(result).toContain("deleted");
    expect(result).toContain("deleted content");
  });
});

// What becomes of a message is core's, and tested there against an in-memory
// adapter. This is what a person in Slack sees of it, from the signed event to
// the Web API calls, with core's own Workflows running in between.
describe("a message's life, as Slack shows it", () => {
  const AGENT = "helper";

  /** Slack's API and the agent, both on `fetch`. Returns what Slack was sent. */
  function stubSlackAndAgent(): { method: string; body: URLSearchParams }[] {
    const calls: { method: string; body: URLSearchParams }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);
        if (url.host === "slack.com") {
          const method = url.pathname.split("/").pop() ?? "";
          calls.push({
            method,
            body: new URLSearchParams(await request.text())
          });
          return Response.json({ ok: true, ts: "1700.9" });
        }
        const { id, method } = (await request.json()) as {
          id?: unknown;
          method: string;
        };
        const task = (state: TaskState) => makeTask({ id: "task-1", state });
        const result =
          method === "CancelTask"
            ? Task.toJSON(task(TaskState.TASK_STATE_CANCELED))
            : SendMessageResponse.toJSON({
                payload: {
                  $case: "task",
                  value: task(TaskState.TASK_STATE_SUBMITTED)
                }
              });
        return Response.json({ jsonrpc: "2.0", id, result });
      })
    );
    return calls;
  }

  /** Run `event` through ingress, and the one Workflow it starts to its end. */
  async function settle(
    workflow: "MESSAGE_WORKFLOW" | "CANCEL_WORKFLOW",
    event: string
  ): Promise<void> {
    const introspector = await introspectWorkflow(env[workflow]);
    try {
      expect((await trigger(event)).status).toBe(200);
      const instances = await introspector.get();
      expect(instances).toHaveLength(1);
      await instances[0].waitForStatus("complete");
    } finally {
      await introspector.dispose();
    }
  }

  beforeEach(async () => {
    _resetPublicUrlCacheForTest();
    await registerAgent({
      name: AGENT,
      kind: "remote",
      a2aEndpoint: "https://agent.example.com/a2a",
      tenantId: "main",
      notifyOn: "channel_messages"
    });
    await attachAgentChannel({ agentName: AGENT, channelId: "C1" });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("carries the 🛑 from its arrival until a person taps it", async () => {
    await setAllowedRemoteAgentDomains(["agent.example.com"]);
    const calls = stubSlackAndAgent();
    const reactions = () =>
      calls
        .filter(({ method }) => method.startsWith("reactions."))
        .map(({ method, body }) => [
          method,
          body.get("channel"),
          body.get("timestamp"),
          body.get("name")
        ]);

    await settle("MESSAGE_WORKFLOW", appMention("Ev-start", "1700.1"));
    expect(reactions()).toEqual([
      ["reactions.add", "C1", "1700.1", STOP_REACTION]
    ]);

    // The agent asks something, and its prompt is up when the stop comes.
    const task = await getOpenAgentTaskInThread(AGENT, "C1", "1700.1");
    await createHitlForm({
      requestId: "req-stop",
      token: task!.token,
      taskId: "task-1",
      contextId: task!.contextId,
      agentName: AGENT,
      channelId: "C1",
      replyThreadId: null,
      request: choiceForm("req-stop"),
      deadlineAt: Math.floor(Date.now() / 1000) + 600
    });
    await setHitlFormPromptMessageId("req-stop", "1700.5");

    await settle("CANCEL_WORKFLOW", stopReaction("Ev-stop", "1700.1"));

    expect(reactions().slice(1)).toEqual([
      ["reactions.remove", "C1", "1700.1", STOP_REACTION]
    ]);
    // The prompt it had open is closed, its buttons with it.
    expect((await getHitlForm("req-stop"))?.status).toBe("canceled");
    const updates = calls.filter(({ method }) => method === "chat.update");
    expect(updates).toHaveLength(1);
    expect(updates[0].body.get("ts")).toBe("1700.5");
    expect(updates[0].body.get("text")).toBe("🛑 Canceled.");
    expect(updates[0].body.get("blocks")).not.toContain('"actions"');
    expect(
      calls
        .filter(({ method }) => method === "chat.postMessage")
        .map(({ body }) => body.get("text"))
    ).toEqual(["🛑 Stopped."]);
  });

  it("is one message to its agent, though Slack tells of a mention twice", async () => {
    await setAllowedRemoteAgentDomains(["agent.example.com"]);
    const calls = stubSlackAndAgent();
    const introspector = await introspectWorkflow(env.MESSAGE_WORKFLOW);
    try {
      await trigger(appMention("Ev-mention", "1700.3"));
      await trigger(channelMessage("Ev-message", "1700.3"));
      const instances = await introspector.get();
      expect(instances).toHaveLength(1);
      await instances[0].waitForStatus("complete");
    } finally {
      await introspector.dispose();
    }
    expect(calls.map(({ method }) => method)).toEqual(["reactions.add"]);
  });

  it("says in its thread that no agent got it, and drops the 🛑", async () => {
    // No domain is approved, so the gate refuses to call the agent at all.
    const calls = stubSlackAndAgent();

    await settle(
      "MESSAGE_WORKFLOW",
      appMention("Ev-blocked", "1700.2", "1699.0")
    );

    const [notice, ...others] = calls.filter(
      ({ method }) => method === "chat.postMessage"
    );
    expect(others).toEqual([]);
    expect(notice.body.get("channel")).toBe("C1");
    expect(notice.body.get("thread_ts")).toBe("1699.0");
    expect(notice.body.get("text")).toContain("security policy");
    expect(
      calls
        .map(({ method }) => method)
        .filter((method) => method.startsWith("reactions."))
    ).toEqual(["reactions.add", "reactions.remove"]);
  });
});
