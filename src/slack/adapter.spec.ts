import { afterEach, describe, expect, it, vi } from "vitest";
import { ADAPTER_CONTRACT_VERSION } from "@dynamicagents/gates-core";
import { getAgent, registerAgent } from "@dynamicagents/gates-core/agents";
import {
  adapter,
  choiceForm,
  createAgentTask,
  deliverHitlRequest,
  getAgentTaskByToken,
  makeSnapshot,
  useStorageReset,
  getHitlForm
} from "@dynamicagents/gates-core/testing";
import { TaskState } from "@a2a-js/sdk";
import { CANCELED_NOTE, EXPIRED_NOTE, TASK_ENDED_NOTE } from "./hitl/notes.js";
import { formView } from "./hitl/render.js";
import { JOINED_REACTION, JOINED_REACTION_MS } from "./util/joined-reaction.js";
import { STOP_REACTION } from "./util/stop-reaction.js";
import { stubSlack } from "../../test/helpers/slack-stub.js";

useStorageReset();

// The Slack adapter against core's contract, with only Slack's HTTP stubbed:
// what core hands over arrives in Slack in the shape Slack needs. Core's own
// conformance spec covers the contract's semantics against an in-memory
// adapter; these are the cases only a real Slack adapter can get wrong.

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface SlackCall {
  method: string;
  body: URLSearchParams;
}

/** Record every Slack Web API call, answering each the way Slack would. */
function captureSlack(ts = "1700.9"): SlackCall[] {
  const calls: SlackCall[] = [];
  stubSlack((method, body) => {
    calls.push({ method, body });
    return { ok: true, ts };
  });
  return calls;
}

const AUTHOR = { displayName: "Helper", iconUrl: "https://example.com/i.png" };

describe("Slack adapter: what it answers about Slack", () => {
  it("is the adapter core installs, at the contract version it was built for", () => {
    expect(adapter().name).toBe("slack");
    expect(adapter().contractVersion).toBe(2);
  });

  it("defuses broadcast mentions, without a length cap", () => {
    const long = "x".repeat(20_000);
    expect(adapter().sanitize(`<!channel> ${long}`)).toBe(`channel ${long}`);
  });
});

describe("Slack adapter: posting", () => {
  it("posts a reply at top level when replyThreadId is null", async () => {
    const calls = captureSlack();
    await adapter().deliver(
      { channelId: "C1", replyThreadId: null },
      { text: "done", author: AUTHOR }
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("chat.postMessage");
    expect(calls[0].body.get("channel")).toBe("C1");
    expect(calls[0].body.has("thread_ts")).toBe(false);
    expect(calls[0].body.get("username")).toBe("Helper");
    expect(calls[0].body.get("icon_url")).toBe(AUTHOR.iconUrl);
  });

  it("posts a reply into its thread when replyThreadId is set", async () => {
    const calls = captureSlack();
    await adapter().deliver(
      { channelId: "C1", replyThreadId: "1700.1" },
      { text: "done", author: AUTHOR }
    );
    expect(calls[0].body.get("thread_ts")).toBe("1700.1");
  });

  it("marks a failure as one, and says so when the agent explained nothing", async () => {
    const calls = captureSlack();
    const ref = { channelId: "C1", replyThreadId: null };
    await adapter().deliver(ref, {
      text: "it broke",
      author: AUTHOR,
      failure: { state: "failed" }
    });
    await adapter().deliver(ref, {
      text: "",
      author: AUTHOR,
      failure: { state: "rejected" }
    });
    // Slack mrkdwn of the copy `*Agent Helper* (failed):`.
    expect(calls[0].body.get("text")).toMatch(/Agent Helper.* \(failed\):\n/);
    expect(calls[0].body.get("text")).toMatch(/^⚠️ /);
    expect(calls[0].body.get("text")).toContain("it broke");
    expect(calls[1].body.get("text")).toContain(
      "ended without a reply (state: rejected). If you were expecting an answer, please contact the agent developer."
    );
  });

  it("posts a gate notice under the app's own name", async () => {
    const calls = captureSlack();
    await adapter().notify({ channelId: "C1", replyThreadId: "1700.1" }, "hi");
    expect(calls[0].body.has("username")).toBe(false);
    expect(calls[0].body.has("icon_url")).toBe(false);
    expect(calls[0].body.get("thread_ts")).toBe("1700.1");
  });

  it("throws when Slack refuses a reply, so core retries the delivery", async () => {
    stubSlack(() => ({ ok: false, error: "channel_not_found" }));
    await expect(
      adapter().deliver(
        { channelId: "C1", replyThreadId: null },
        { text: "done", author: AUTHOR }
      )
    ).rejects.toThrow();
  });
});

describe("Slack adapter: human-in-the-loop prompts", () => {
  async function seedTask(token: string): Promise<void> {
    await registerAgent({
      name: "asker",
      kind: "remote",
      a2aEndpoint: "https://agent.example.com/a2a",
      tenantId: "main",
      notifyOn: "mention"
    });
    await createAgentTask({
      token,
      taskId: "task-1",
      agentName: "asker",
      channelId: "C1",
      messageId: "1700.1",
      replyThreadId: "1700.1",
      threadKey: "1700.1",
      eventId: "Ev-hitl",
      startedBy: "U0STARTER",

      contextId: "ctx-1"
    });
  }

  it("defuses <!channel> in a HITL label, from core's delivery to the rendered form", async () => {
    const calls = captureSlack("1700.5");
    await seedTask("tok-hitl");
    const row = (await getAgentTaskByToken("tok-hitl"))!;
    const agent = (await getAgent("asker"))!;
    const form = choiceForm("req-1", "<!channel> ping everyone?", [
      { id: "yes", label: "<!channel> yes" },
      { id: "no", label: "@here no" }
    ]);

    await deliverHitlRequest(
      row,
      agent,
      makeSnapshot({ state: TaskState.TASK_STATE_INPUT_REQUIRED }),
      form
    );

    // The prompt as posted: into the task's thread, addressed to who started
    // it, no broadcast left in it.
    const post = calls.find((c) => c.method === "chat.postMessage")!;
    const message = `${post.body.get("blocks")}\n${post.body.get("text")}`;
    expect(post.body.get("thread_ts")).toBe("1700.1");
    expect(message).toContain("<@U0STARTER>");
    expect(message).toContain("channel ping everyone?");
    expect(message).not.toContain("<!channel>");

    // The labels as stored, which is what the form's modal renders.
    const stored = await getHitlForm("req-1");
    expect(stored?.promptMessageId).toBe("1700.5");
    const modal = JSON.stringify(formView(stored!.requestJson));
    expect(modal).toContain("channel yes");
    expect(modal).not.toContain("<!channel>");
    expect(modal).not.toMatch(/(?<![\w@])@here\b/);
  });

  const posted = {
    requestId: "req-2",
    ref: { channelId: "C1", replyThreadId: "1700.1" },
    promptId: "1700.5",
    request: choiceForm("req-2"),
    answeredBy: null,
    answers: null
  };

  it.each([
    ["closed", TASK_ENDED_NOTE],
    ["canceled", CANCELED_NOTE],
    ["expired", EXPIRED_NOTE]
  ] as const)(
    "updates a %s prompt by its ts, controls gone, with its note",
    async (state, note) => {
      const calls = captureSlack();
      await adapter().updateHumanPrompt(posted, state);
      expect(calls).toHaveLength(1);
      expect(calls[0].method).toBe("chat.update");
      expect(calls[0].body.get("ts")).toBe("1700.5");
      expect(calls[0].body.get("text")).toBe(note);
      expect(calls[0].body.get("blocks")).toContain(note);
      expect(calls[0].body.get("blocks")).not.toContain('"actions"');
    }
  );

  it("shows an answered prompt with who answered and what", async () => {
    const calls = captureSlack();
    await adapter().updateHumanPrompt(
      {
        ...posted,
        answeredBy: "U_ANS",
        answers: { q1: { optionIds: ["approve"] } }
      },
      "answered"
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].body.get("text")).toBe("Answered: Approve");
    expect(calls[0].body.get("blocks")).toContain("Answered by <@U_ANS>");
  });

  it("falls back to a bare answered line when Slack refuses the full one", async () => {
    const calls: SlackCall[] = [];
    stubSlack((method, body) => {
      calls.push({ method, body });
      return calls.length === 1
        ? { ok: false, error: "invalid_blocks" }
        : { ok: true };
    });
    await adapter().updateHumanPrompt(
      {
        ...posted,
        answeredBy: "U_ANS",
        answers: { q1: { optionIds: ["no"] } }
      },
      "answered"
    );
    expect(calls).toHaveLength(2);
    expect(calls[1].body.get("blocks")).toContain(
      ":white_check_mark: Answered by <@U_ANS>."
    );
  });
});

describe("Slack adapter: a message its agents are working on", () => {
  const message = { channelId: "C1", messageId: "1700.1" };

  it.each([
    ["workStarted", "reactions.add"],
    ["workEnded", "reactions.remove"]
  ] as const)("%s calls %s with the 🛑", async (hook, method) => {
    const calls = captureSlack();
    await adapter()[hook](message);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe(method);
    expect(Object.fromEntries(calls[0].body)).toEqual({
      channel: "C1",
      timestamp: "1700.1",
      name: STOP_REACTION
    });
  });

  // Core calls either again whenever it can't tell that the last call landed, so
  // the state it asks for already being there has to read as done.
  it.each([
    ["workStarted", "already_reacted"],
    ["workEnded", "no_reaction"],
    ["workEnded", "message_not_found"]
  ] as const)("%s takes Slack's %s as done", async (hook, error) => {
    stubSlack(() => ({ ok: false, error }));
    await expect(adapter()[hook](message)).resolves.toBeUndefined();
  });

  it("messageJoined shows a ✅, and takes it off after a moment", async () => {
    const calls = captureSlack();
    const wait = vi.spyOn(scheduler, "wait").mockImplementation(async () => {
      expect(calls.map(({ method }) => method)).toEqual(["reactions.add"]);
    });

    await adapter().messageJoined?.(message);

    expect(wait).toHaveBeenCalledExactlyOnceWith(JOINED_REACTION_MS);
    expect(calls.map(({ method }) => method)).toEqual([
      "reactions.add",
      "reactions.remove"
    ]);
    for (const { body } of calls) {
      expect(Object.fromEntries(body)).toEqual({
        channel: "C1",
        timestamp: "1700.1",
        name: JOINED_REACTION
      });
    }
  });

  it("messageJoined can run again after it failed to take the ✅ off", async () => {
    vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
    let on = false;
    let outage = true;
    stubSlack((method) => {
      if (method === "reactions.add") {
        if (on) return { ok: false, error: "already_reacted" };
        on = true;
        return { ok: true };
      }
      if (outage) return { ok: false, error: "internal_error" };
      on = false;
      return { ok: true };
    });

    await expect(adapter().messageJoined?.(message)).rejects.toThrow(
      "internal_error"
    );
    outage = false;
    await adapter().messageJoined?.(message);

    expect(on).toBe(false);
  });

  it("fails on any other error, so core tries again", async () => {
    stubSlack(() => ({ ok: false, error: "internal_error" }));
    await expect(adapter().workEnded(message)).rejects.toThrow(
      "internal_error"
    );
  });
});

describe("@dynamicagents/gates-core", () => {
  it("resolves inside workerd at the adapter contract this package targets", () => {
    // A literal, not a reference: an adapter here is written against one
    // contract, and a core that moved to another must fail this, not pass it.
    expect(ADAPTER_CONTRACT_VERSION).toBe(2);
  });

  it("is the contract the Slack adapter says it was written against", () => {
    // The adapter carries its own literal, which is what core's startup check
    // reads in a deployed gate. Against a core on another contract the two
    // differ, here and at that check.
    expect(adapter().contractVersion).toBe(ADAPTER_CONTRACT_VERSION);
  });
});
