import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { introspectWorkflow } from "cloudflare:test";
import { testEnv as env } from "../../../test/helpers/env.js";
import { AgentCard, Task, TaskState } from "@a2a-js/sdk";
import { registerAgent } from "@dynamicagents/gates-core/storage";
import {
  setPublicUrl,
  setAllowedRemoteAgentDomains
} from "../../../test/helpers/app-configs.js";
import {
  createAgentTask,
  getAgentTaskByToken,
  suspendForInput
} from "@dynamicagents/gates-core/storage";
import {
  createHitlForm,
  getHitlForm,
  setHitlFormPromptMessageId
} from "@dynamicagents/gates-core/storage";
import { cancelTaskRow } from "@dynamicagents/gates-core/dispatch";
import { buildAgentCard } from "@dynamicagents/gates-core/a2a";
import { makeTask } from "../../../test/helpers/a2a.js";
import { useStorageReset } from "../../../test/helpers/storage.js";
import { choiceForm } from "../../../test/helpers/hitl.js";

useStorageReset();

const ENDPOINT = "https://agent.example.com/a2a";
const ISSUER = "https://gw.example.com";

/**
 * Serve the agent card on GET and a fixed JSON-RPC payload on POST (tasks/cancel).
 * Slack `chat.update` bodies are recorded into `slackUpdates` when given.
 */
function stubCancelRemote(
  postPayload: (id: unknown) => unknown | Promise<unknown>,
  slackUpdates: URLSearchParams[] = []
) {
  const card = buildAgentCard({
    name: "Remote",
    description: "remote test agent",
    url: ENDPOINT
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const isReq = input instanceof Request;
      const url = isReq ? input.url : String(input);
      const method = init?.method ?? (isReq ? input.method : "GET");
      const body = isReq
        ? await input.clone().text()
        : String(init?.body ?? "");
      if (url.includes("chat.update")) {
        slackUpdates.push(new URLSearchParams(body));
        return Response.json({ ok: true, ts: "1700.9" });
      }
      if (method.toUpperCase() === "POST") {
        let id: unknown = 1;
        try {
          id = JSON.parse(body).id ?? 1;
        } catch {
          /* ignore */
        }
        return new Response(JSON.stringify(await postPayload(id)), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      return new Response(JSON.stringify(AgentCard.toJSON(card)), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    })
  );
}

/** `CancelTask` returns the Task itself, as protobuf-JSON on the wire. */
const canceledTask: unknown = Task.toJSON(
  makeTask({
    id: "task-9",
    contextId: "C1:T1",
    state: TaskState.TASK_STATE_CANCELED
  })
);

beforeEach(async () => {
  await registerAgent({
    name: "remoteagent",
    kind: "remote",
    a2aEndpoint: ENDPOINT,
    tenantId: "main",
    notifyOn: "mention"
  });
  await setPublicUrl(ISSUER);
  await setAllowedRemoteAgentDomains(["agent.example.com"]);
});

afterEach(() => vi.unstubAllGlobals());

async function seedTask(token: string, taskId: string | null): Promise<void> {
  await createAgentTask({
    token,
    taskId,
    agentName: "remoteagent",
    channelId: "C1",
    messageId: "1700.1",
    replyThreadId: null,
    threadKey: "1700.1",
    eventId: "Ev1",
    startedBy: "U1",
    contextId: "ctx-1"
  });
}

/** A human tapping the 🛑 — the origin for every case that isn't about the timeout. */
const USER_ORIGIN = { reason: "user", actorUserId: "U123" } as const;

describe("cancelTaskRow", () => {
  it("cancels a task with a known taskId and terminalizes the ledger row", async () => {
    stubCancelRemote((id) => ({ jsonrpc: "2.0", id, result: canceledTask }));
    await seedTask("t1", "task-9");
    const row = await getAgentTaskByToken("t1");

    const res = await cancelTaskRow(row!, USER_ORIGIN);
    expect(res).toEqual({ agentName: "remoteagent", kind: "stopped" });
    expect((await getAgentTaskByToken("t1"))?.status).toBe("canceled");
  });

  it("closes the prompt a parked task has open and strips its buttons", async () => {
    const slackUpdates: URLSearchParams[] = [];
    stubCancelRemote(
      (id) => ({ jsonrpc: "2.0", id, result: canceledTask }),
      slackUpdates
    );
    await seedTask("t7", "task-9");
    await createHitlForm({
      requestId: "req-stop",
      token: "t7",
      taskId: "task-9",
      contextId: "C1:T1",
      agentName: "remoteagent",
      channelId: "C1",
      replyThreadId: null,
      request: choiceForm("req-stop"),
      deadlineAt: Math.floor(Date.now() / 1000) + 600
    });
    await setHitlFormPromptMessageId("req-stop", "1700.5");
    await suspendForInput("t7");
    const row = await getAgentTaskByToken("t7");

    await cancelTaskRow(row!, USER_ORIGIN);

    expect((await getHitlForm("req-stop"))?.status).toBe("canceled");
    expect(slackUpdates).toHaveLength(1);
    expect(slackUpdates[0].get("ts")).toBe("1700.5");
    expect(slackUpdates[0].get("text")).toBe("🛑 Canceled.");
  });

  it("terminalizes the row before the agent is asked to stop", async () => {
    // The call goes to the agent being stopped, which decides how long it takes
    // to answer. A row still `pending` while it waits would let that agent's
    // reply through the notification boundary, so the stop is recorded first.
    let statusWhenAsked: string | undefined;
    stubCancelRemote(async (id) => {
      statusWhenAsked = (await getAgentTaskByToken("t7"))?.status;
      return { jsonrpc: "2.0", id, result: canceledTask };
    });
    await seedTask("t7", "task-9");
    const row = await getAgentTaskByToken("t7");

    const res = await cancelTaskRow(row!, USER_ORIGIN);
    expect(res).toEqual({ agentName: "remoteagent", kind: "stopped" });
    expect(statusWhenAsked).toBe("canceled");
  });

  it("records intent (no cancel call) when the taskId isn't known yet", async () => {
    // No POST should happen — a bare fetch would 500 the card discovery instead.
    const fetchSpy = vi.fn(async () => new Response("nope", { status: 500 }));
    vi.stubGlobal("fetch", fetchSpy);
    await seedTask("t2", null);
    const row = await getAgentTaskByToken("t2");

    const res = await cancelTaskRow(row!, USER_ORIGIN);
    expect(res).toEqual({ agentName: "remoteagent", kind: "stopped" });
    // The row stays pending, flagged for the dispatch's accept path to honor.
    const after = await getAgentTaskByToken("t2");
    expect(after?.status).toBe("pending");
    expect(after?.cancelRequested).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("terminalizes even when the agent refuses to cancel (unsupported)", async () => {
    stubCancelRemote((id) => ({
      jsonrpc: "2.0",
      id,
      error: { code: -32004, message: "unsupported" }
    }));
    await seedTask("t3", "task-9");
    const row = await getAgentTaskByToken("t3");

    const res = await cancelTaskRow(row!, USER_ORIGIN);
    expect(res).toEqual({ agentName: "remoteagent", kind: "unsupported" });
    // The agent may run on, but the stop stands: the row is terminal and the reply
    // it still produces is dropped at the notification boundary.
    expect((await getAgentTaskByToken("t3"))?.status).toBe("canceled");
  });

  it("terminalizes even when the cancel attempt fails (error)", async () => {
    stubCancelRemote((id) => ({
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: "boom" }
    }));
    await seedTask("t5", "task-9");
    const row = await getAgentTaskByToken("t5");

    const res = await cancelTaskRow(row!, USER_ORIGIN);
    expect(res).toEqual({ agentName: "remoteagent", kind: "error" });
    // A failed attempt doesn't reprieve the task — the user asked for it to stop,
    // so the row goes terminal and any late callback is dropped.
    expect((await getAgentTaskByToken("t5"))?.status).toBe("canceled");
  });

  it("treats an already-terminal task as stopped (idempotent)", async () => {
    stubCancelRemote((id) => ({
      jsonrpc: "2.0",
      id,
      error: { code: -32002, message: "not cancelable" }
    }));
    await seedTask("t4", "task-9");
    const row = await getAgentTaskByToken("t4");

    const res = await cancelTaskRow(row!, USER_ORIGIN);
    expect(res).toEqual({ agentName: "remoteagent", kind: "stopped" });
    expect((await getAgentTaskByToken("t4"))?.status).toBe("canceled");
  });

  it("records the same canceled status when the gate times the task out", async () => {
    stubCancelRemote((id) => ({ jsonrpc: "2.0", id, result: canceledTask }));
    await seedTask("t6", "task-9");
    const row = await getAgentTaskByToken("t6");

    const res = await cancelTaskRow(row!, {
      reason: "task-timeout",
      actorUserId: null
    });
    // One terminal state for both triggers — which one fired lives in the log line,
    // since the actor is not a column.
    expect(res).toEqual({ agentName: "remoteagent", kind: "stopped" });
    expect((await getAgentTaskByToken("t6"))?.status).toBe("canceled");
  });
});

describe("CancelWorkflow replay", () => {
  /** Answer every Slack call, keeping what `chat.postMessage` was sent. */
  function captureSlackPosts(): URLSearchParams[] {
    const posts: URLSearchParams[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        if (request.url.includes("chat.postMessage")) {
          posts.push(new URLSearchParams(await request.text()));
        }
        return Response.json({ ok: true, ts: "1700.9" });
      })
    );
    return posts;
  }

  it("confirms in the thread of a row cached before the property was renamed", async () => {
    const posts = captureSlackPosts();
    await createAgentTask({
      token: "tok-replay",
      taskId: null,
      agentName: "remoteagent",
      channelId: "C1",
      messageId: "1700.2",
      replyThreadId: "1700.1",
      threadKey: "1700.1",
      eventId: "Ev-trigger",
      startedBy: "U1",
      contextId: "ctx-1"
    });
    // A task row as `resolve-tasks` cached it while the thread to reply in was
    // `replyThreadTs` and the trigger message `messageTs`.
    const cached = {
      token: "tok-replay",
      taskId: null,
      agentName: "remoteagent",
      channelId: "C1",
      messageTs: "1700.2",
      replyThreadTs: "1700.1",
      eventId: "Ev-trigger",
      startedBy: "U1",
      contextId: "ctx-1",
      status: "pending",
      cancelRequested: 0,
      lastError: null,
      receivedMessageIds: null,
      createdAt: 1_700_000_000,
      completedAt: null
    };
    const introspector = await introspectWorkflow(env.CANCEL_WORKFLOW);
    try {
      await introspector.modifyAll(async (m) => {
        await m.mockStepResult({ name: "resolve-tasks" }, [cached]);
      });
      await env.CANCEL_WORKFLOW.create({
        id: "Ev-cancel-replay",
        params: {
          eventId: "Ev-cancel-replay",
          channelId: "C1",
          ts: "1700.2",
          userId: "U1",
          teamId: "T1"
        }
      });
      const [instance] = await introspector.get();
      await instance.waitForStatus("complete");

      const stopped = posts.find((p) => p.get("text") === "🛑 Stopped.");
      expect(stopped?.get("thread_ts")).toBe("1700.1");
    } finally {
      await introspector.dispose();
    }
  });
});
