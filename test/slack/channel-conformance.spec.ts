import { afterEach, describe, expect, it, vi } from "vitest";
import { TaskState } from "@a2a-js/sdk";
import { JWKS_PATH } from "@dynamicagents/g2a-protocol";
import { channel } from "@dynamicagents/gates-core/worker";
import {
  collectIfEventDrained,
  wakeTask
} from "@dynamicagents/gates-core/dispatch";
import { deliverHitlRequest } from "@dynamicagents/gates-core/notifications";
import {
  createAgentTask,
  getAgent,
  getAgentTaskByToken,
  getHitlForm,
  registerAgent,
  suspendForInput
} from "@dynamicagents/gates-core/storage";
import { slackChannel } from "../../src/slack/channel.js";
import { upsertSlackChannel } from "../../src/slack/db/models/channels.js";
import {
  CANCELED_NOTE,
  EXPIRED_NOTE,
  TASK_ENDED_NOTE
} from "../../src/slack/hitl/notes.js";
import { formView } from "../../src/slack/hitl/render.js";
import { REACTION_SYNC_EVENT } from "../../src/slack/workflows/reaction-helpers.js";
import { makeSnapshot } from "../helpers/a2a.js";
import { testEnv as env } from "../helpers/env.js";
import { fakeBuiltins, installSlackGate } from "../helpers/gate.js";
import { choiceForm } from "../helpers/hitl.js";
import { useStorageReset } from "../helpers/storage.js";
import { stubSlack } from "../wrappers/slack-stub.js";

useStorageReset();

// The Slack adapter against core's contract, with only Slack's HTTP stubbed:
// what core hands over arrives in Slack in the shape Slack needs. Core's own
// conformance spec covers the contract's semantics against an in-memory
// channel; these are the cases only a real Slack adapter can get wrong.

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

describe("Slack channel: what it answers about Slack", () => {
  it("is the channel core installs, at the contract version it was built for", () => {
    expect(channel().name).toBe("slack");
    expect(slackChannel.contractVersion).toBe(1);
  });

  it("treats a D-prefixed channel as direct, and nothing else", () => {
    expect(slackChannel.isDirect({ channelId: "D012" })).toBe(true);
    expect(slackChannel.isDirect({ channelId: "C012" })).toBe(false);
    expect(slackChannel.isDirect({ channelId: "G012" })).toBe(false);
  });

  it("names a channel from the Slack directory, and a DM not at all", async () => {
    await upsertSlackChannel({ channelId: "C_GEN", name: "general" });
    expect(await slackChannel.channelName({ channelId: "C_GEN" })).toBe(
      "general"
    );
    expect(await slackChannel.channelName({ channelId: "D1" })).toBeNull();
  });

  it("reads a message ts as the instant it names", () => {
    expect(slackChannel.turnInstant({ messageId: "1719331800.123456" })).toBe(
      "2024-06-25T16:10:00.123Z"
    );
  });

  it("defuses broadcast mentions in text and names, without a length cap", () => {
    const long = "x".repeat(20_000);
    expect(slackChannel.sanitize(`<!channel> ${long}`)).toBe(`channel ${long}`);
    expect(slackChannel.sanitizeName("  @here\n team ")).toBe("here team");
  });
});

describe("Slack channel: posting", () => {
  it("posts a reply at top level when replyThreadId is null", async () => {
    const calls = captureSlack();
    await slackChannel.deliver(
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
    await slackChannel.deliver(
      { channelId: "C1", replyThreadId: "1700.1" },
      { text: "done", author: AUTHOR }
    );
    expect(calls[0].body.get("thread_ts")).toBe("1700.1");
  });

  it("marks a failure as one, and says so when the agent explained nothing", async () => {
    const calls = captureSlack();
    const ref = { channelId: "C1", replyThreadId: null };
    await slackChannel.deliver(ref, {
      text: "it broke",
      author: AUTHOR,
      failure: { state: "failed" }
    });
    await slackChannel.deliver(ref, {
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
    await slackChannel.notify(
      { channelId: "C1", replyThreadId: "1700.1" },
      "hi"
    );
    expect(calls[0].body.has("username")).toBe(false);
    expect(calls[0].body.has("icon_url")).toBe(false);
    expect(calls[0].body.get("thread_ts")).toBe("1700.1");
  });

  it("throws when Slack refuses a reply, so core retries the delivery", async () => {
    stubSlack(() => ({ ok: false, error: "channel_not_found" }));
    await expect(
      slackChannel.deliver(
        { channelId: "C1", replyThreadId: null },
        { text: "done", author: AUTHOR }
      )
    ).rejects.toThrow();
  });
});

describe("Slack channel: human-in-the-loop prompts", () => {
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
      "tok-hitl",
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
      await slackChannel.updateHumanPrompt(posted, state);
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
    await slackChannel.updateHumanPrompt(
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
    await slackChannel.updateHumanPrompt(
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

describe("Slack channel: the task ledger reaches the ReactionWorkflow", () => {
  function spyOnReaction() {
    const sendEvent = vi.fn(async () => {});
    const get = vi
      .spyOn(env.REACTION_WORKFLOW, "get")
      .mockResolvedValue({ sendEvent } as unknown as WorkflowInstance);
    return { get, sendEvent };
  }

  it("sends `routed` from core's drain check to the event's ReactionWorkflow", async () => {
    const { get, sendEvent } = spyOnReaction();
    await collectIfEventDrained("Ev-routed", { routed: true });
    expect(get).toHaveBeenCalledWith("react-Ev-routed");
    expect(sendEvent).toHaveBeenCalledWith({
      type: REACTION_SYNC_EVENT,
      payload: { routed: true }
    });
  });

  it("sends `fresh` for an answered task, so only its own budget restarts", async () => {
    await registerAgent({
      name: "asker",
      kind: "remote",
      a2aEndpoint: "https://agent.example.com/a2a",
      tenantId: "main",
      notifyOn: "mention"
    });
    await createAgentTask({
      token: "tok-fresh",
      taskId: "task-1",
      agentName: "asker",
      channelId: "C1",
      messageId: "1700.1",
      replyThreadId: null,
      threadKey: "1700.1",
      eventId: "Ev-fresh",
      startedBy: "U1",

      contextId: "ctx-1"
    });
    await suspendForInput("tok-fresh");
    const { sendEvent } = spyOnReaction();
    await wakeTask("tok-fresh", true);
    expect(sendEvent).toHaveBeenCalledWith({
      type: REACTION_SYNC_EVENT,
      payload: { fresh: "tok-fresh" }
    });
  });

  it("does not throw when the workflow has already finished", async () => {
    vi.spyOn(env.REACTION_WORKFLOW, "get").mockRejectedValue(
      new Error("instance not found")
    );
    await expect(
      slackChannel.taskLedgerChanged("Ev-gone", {})
    ).resolves.toBeUndefined();
  });
});

describe("createSlackGate", () => {
  const ctx = {
    waitUntil: () => {},
    passThroughOnException: () => {}
  } as unknown as ExecutionContext;

  it("serves core's JWKS, Slack's ingress, and 404 for the rest", async () => {
    const gate = installSlackGate();
    const jwks = await gate.fetch(
      new Request(`https://gw.example.com${JWKS_PATH}`),
      env,
      ctx
    );
    expect(jwks.status).toBe(200);

    // Reached the Slack handler: an unsigned request fails its signature check.
    for (const path of ["/slack/events", "/slack/interactivity"]) {
      const res = await gate.fetch(
        new Request(`https://gw.example.com${path}`, {
          method: "POST",
          body: "{}"
        }),
        env,
        ctx
      );
      expect(res.status).toBe(401);
    }

    const other = new Request("https://gw.example.com/elsewhere");
    expect(await gate.handle(other, env, ctx)).toBeNull();
    expect((await gate.fetch(other, env, ctx)).status).toBe(404);
  });

  it("hands every other request to the built-ins' routes before Slack's", async () => {
    const routes = vi.fn(async (request: Request) =>
      new URL(request.url).pathname.startsWith("/icons/")
        ? new Response("icon")
        : null
    );
    const gate = installSlackGate({ builtins: fakeBuiltins({ routes }) });
    const res = await gate.fetch(
      new Request("https://gw.example.com/icons/admin/0123456789abcdef.png"),
      env,
      ctx
    );
    expect(await res.text()).toBe("icon");
  });

  it("installs no built-ins when given none", () => {
    installSlackGate({ builtins: null });
    expect(channel().builtins).toBeUndefined();
  });

  it("starts Reconcile, then core's Maintenance, on the cron", async () => {
    const gate = installSlackGate();
    const order: string[] = [];
    vi.spyOn(env.RECONCILE_WORKFLOW, "create").mockImplementation(async () => {
      order.push("reconcile");
      return { id: "r" } as WorkflowInstance;
    });
    vi.spyOn(env.MAINTENANCE_WORKFLOW, "create").mockImplementation(
      async () => {
        order.push("maintenance");
        return { id: "m" } as WorkflowInstance;
      }
    );
    await gate.scheduled({} as ScheduledController, env, ctx);
    expect(order).toEqual(["reconcile", "maintenance"]);
  });

  it("still starts Maintenance when Reconcile will not start", async () => {
    const gate = installSlackGate();
    vi.spyOn(env.RECONCILE_WORKFLOW, "create").mockRejectedValue(
      new Error("down")
    );
    const maintenance = vi
      .spyOn(env.MAINTENANCE_WORKFLOW, "create")
      .mockResolvedValue({ id: "m" } as WorkflowInstance);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await gate.scheduled({} as ScheduledController, env, ctx);
    expect(maintenance).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      "Reconciliation failed",
      expect.any(Error)
    );
  });

  it("exposes every Slack Workflow class the entry module re-exports", () => {
    const gate = installSlackGate();
    for (const name of [
      "MessageWorkflow",
      "LifecycleWorkflow",
      "ReconcileWorkflow",
      "ReactionWorkflow",
      "CancelWorkflow",
      "MaintenanceWorkflow"
    ] as const) {
      expect(typeof gate[name]).toBe("function");
    }
  });
});
