import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useStorageReset } from "@dynamicagents/gates-core/testing";
import { introspectWorkflow } from "cloudflare:test";
import { testEnv as env } from "../../../test/helpers/env.js";
import { Task, TaskState } from "@a2a-js/sdk";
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
import { makeTask } from "../../../test/helpers/a2a.js";
import { choiceForm } from "../../../test/helpers/hitl.js";

useStorageReset();

const ENDPOINT = "https://agent.example.com/a2a";
const ISSUER = "https://gw.example.com";

/**
 * Answer the agent's `CancelTask` with the canceled Task, and Slack's
 * `chat.update` as Slack would, returning the bodies Slack was sent.
 */
function stubAgentAndSlack(): URLSearchParams[] {
  const slackUpdates: URLSearchParams[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      if (request.url.includes("chat.update")) {
        slackUpdates.push(new URLSearchParams(await request.text()));
        return Response.json({ ok: true, ts: "1700.9" });
      }
      const { id } = (await request.json()) as { id?: unknown };
      return Response.json({ jsonrpc: "2.0", id, result: canceledTask });
    })
  );
  return slackUpdates;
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

// What a stop leaves in the ledger is core's, tested beside `cancelTaskRow`
// there. This is what the person sees of it in Slack.
describe("cancelTaskRow, on a prompt Slack shows", () => {
  it("closes the prompt a parked task has open and strips its buttons", async () => {
    const slackUpdates = stubAgentAndSlack();
    await createAgentTask({
      token: "t7",
      taskId: "task-9",
      agentName: "remoteagent",
      channelId: "C1",
      messageId: "1700.1",
      replyThreadId: null,
      threadKey: "1700.1",
      eventId: "Ev1",
      startedBy: "U1",
      contextId: "ctx-1"
    });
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

    await cancelTaskRow(row!, { reason: "user", actorUserId: "U123" });

    expect((await getHitlForm("req-stop"))?.status).toBe("canceled");
    expect(slackUpdates).toHaveLength(1);
    expect(slackUpdates[0].get("ts")).toBe("1700.5");
    expect(slackUpdates[0].get("text")).toBe("🛑 Canceled.");
    expect(slackUpdates[0].get("blocks")).not.toContain('"actions"');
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
