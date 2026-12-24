import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import {
  registrySql,
  useStorageReset
} from "@dynamicagents/gates-core/testing";
import { testEnv as env } from "../../../test/helpers/env.js";
import { introspectWorkflow } from "cloudflare:test";
import {
  completeAgentTask,
  getAgentTaskByToken,
  saveChannelNames,
  suspendForInput,
  updateAgent
} from "@dynamicagents/gates-core/storage";
import { AGENT_UNREACHABLE_BASE_TEXT } from "./message-helpers.js";
import { STOP_REACTION } from "./reaction.js";
import { buildDispatchId } from "@dynamicagents/gates-core/dispatch";
import {
  _resetIssuerCacheForTest,
  installSlackGate
} from "../../../test/helpers/gate.js";
import {
  setAllowedRemoteAgentDomains,
  setPublicUrl
} from "../../../test/helpers/app-configs.js";
import { buildAgentCard } from "@dynamicagents/gates-core/a2a";
import { AgentCard, SendMessageResponse, TaskState } from "@a2a-js/sdk";
import { agentMessage, makeTask } from "../../../test/helpers/a2a.js";
import {
  trigger,
  type PostCall,
  type ReactionCall
} from "../../../test/helpers/slack-events.js";

useStorageReset();

// The single MessageWorkflow handles every woken agent for an event, dispatching
// each over A2A. The built-in agents' end-to-end cases run where the built-ins
// are hosted, in the deploying gate; here, remote custom agents (HTTP +
// async push callback) against the one workflow binding.

// ---------------------------------------------------------------------------
// Remote custom agents (HTTP + async push callback)
// ---------------------------------------------------------------------------

describe("MessageWorkflow — remote custom agents", () => {
  const REMOTE_ENDPOINT = "https://remote.example.com/a2a";
  /** Which agent at that endpoint — sent on every dispatch, and in the token. */
  const REMOTE_TENANT = "main";
  const REMOTE_CHANNEL = "C_REMOTE";
  const AGENT_NAME = "remote-test";

  type RemoteMode = "accepted" | "contract_violation" | "protocol_error";

  /**
   * Stub global fetch to route Slack API calls and remote agent calls separately.
   * The remote endpoint returns either an accepted Task ack or a contract-violating
   * Message (which `dispatchToAgent` normalises to `error_reply`).
   */
  function stubFetch({
    remoteMode = "accepted" as RemoteMode,
    joinMode = "accepted" as "accepted" | "refused",
    slackPosts,
    slackReactions,
    remotePosts,
    remoteMessages,
    onJoin
  }: {
    remoteMode?: RemoteMode;
    /** How the agent answers a message sent onto a task it has open. */
    joinMode?: "accepted" | "refused";
    slackPosts?: PostCall[];
    slackReactions?: ReactionCall[];
    /** Counts dispatch POSTs so a test can assert the step did not retry. */
    remotePosts?: { count: number };
    /** Every JSON-RPC request the agent was sent, as sent. */
    remoteMessages?: unknown[];
    /** Runs as a message onto an open task arrives, before it is answered. */
    onJoin?: () => Promise<void>;
  } = {}) {
    const card = buildAgentCard({
      name: "Remote Test",
      description: "test remote agent",
      url: REMOTE_ENDPOINT
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = request.url;

        // Route Slack API calls (chat.postMessage, reactions.add / .remove, etc.)
        if (url.includes("slack.com")) {
          const method = new URL(url).pathname.split("/").pop() ?? "";
          const raw = typeof init?.body === "string" ? init.body : "";
          const params = new URLSearchParams(raw);
          if (method === "chat.postMessage" && slackPosts) {
            slackPosts.push({
              channel: params.get("channel") ?? "",
              text: params.get("text") ?? "",
              thread_ts: params.get("thread_ts") ?? undefined
            });
          }
          if (
            (method === "reactions.add" || method === "reactions.remove") &&
            slackReactions
          ) {
            slackReactions.push({
              method,
              channel: params.get("channel") ?? "",
              timestamp: params.get("timestamp") ?? "",
              name: params.get("name") ?? ""
            });
          }
          return new Response(JSON.stringify({ ok: true, ts: "1700.5" }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }

        // Remote agent card discovery (GET) — served as protobuf-JSON.
        if (request.method === "GET")
          return Response.json(AgentCard.toJSON(card));

        // Remote agent dispatch (POST).
        const rpc = (await request.clone().json()) as {
          id?: unknown;
          params?: { message?: { taskId?: string } };
        };
        if (remotePosts) remotePosts.count += 1;
        remoteMessages?.push(rpc);

        if (rpc.params?.message?.taskId) {
          await onJoin?.();
          // A message onto an open task: taken, or refused the way core
          // refuses one on a task that has closed.
          return Response.json(
            joinMode === "refused"
              ? {
                  jsonrpc: "2.0",
                  id: rpc.id ?? 1,
                  error: { code: -32004, message: "task is closed" }
                }
              : {
                  jsonrpc: "2.0",
                  id: rpc.id ?? 1,
                  result: SendMessageResponse.toJSON({
                    payload: {
                      $case: "task",
                      value: makeTask({
                        id: rpc.params.message.taskId,
                        contextId: "ctx",
                        state: TaskState.TASK_STATE_WORKING
                      })
                    }
                  })
                }
          );
        }

        if (remoteMode === "protocol_error") {
          // A deterministic A2A refusal: the agent understood the request and
          // said no (here: it doesn't speak v1.0).
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id ?? 1,
            error: { code: -32009, message: "unsupported version" }
          });
        }

        if (remoteMode === "accepted") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id ?? 1,
            result: SendMessageResponse.toJSON({
              payload: {
                $case: "task",
                value: makeTask({
                  id: "task-remote-1",
                  contextId: "ctx",
                  state: TaskState.TASK_STATE_SUBMITTED
                })
              }
            })
          });
        }

        // contract_violation: returns a Message instead of a Task.
        // dispatchToAgent normalises this to { kind: "error_reply" }.
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id ?? 1,
          result: SendMessageResponse.toJSON({
            payload: {
              $case: "message",
              value: agentMessage("unexpected sync reply", {
                messageId: "m1",
                contextId: "ctx"
              })
            }
          })
        });
      })
    );
  }

  let seq = 0;
  /**
   * Each message gets its own ts; `threadTs` puts it in that message's thread. An earlier test's `ReactionWorkflow` is never
   * awaited and can remove its 🛑 after the next test has stubbed `fetch`, so a
   * reaction assertion counts only the calls on its own message.
   */
  function makeChannelMessageRequest(channelId: string, threadTs?: string) {
    const eventId = `Ev-remote-${++seq}`;
    const ts = `1700.${String(seq).padStart(6, "0")}`;
    const body = JSON.stringify({
      type: "event_callback",
      event_id: eventId,
      team_id: "T1",
      event: {
        type: "message",
        channel_type: "channel",
        channel: channelId,
        user: "U1",
        text: threadTs ? "one more thing" : "hello remote",
        ts,
        event_ts: ts,
        ...(threadTs ? { thread_ts: threadTs } : {})
      }
    });
    return { body, eventId, ts };
  }

  // Compute the deterministic push token the workflow uses for this event + agent.
  async function tokenFor(eventId: string): Promise<string> {
    return buildDispatchId(eventId, {
      name: AGENT_NAME,
      kind: "remote"
    });
  }

  /** The `contextId` a JSON-RPC request to the agent carried. */
  function contextSent(rpc: unknown): string | undefined {
    return (rpc as { params?: { message?: { contextId?: string } } }).params
      ?.message?.contextId;
  }

  beforeEach(async () => {
    await registrySql(
      `INSERT OR IGNORE INTO da_agents
         (name, kind, enabled, notify_on, a2a_endpoint, tenant_id, task_deadline_seconds, context_scope)
       VALUES ('${AGENT_NAME}', 'remote', 1, 'channel_messages', '${REMOTE_ENDPOINT}', '${REMOTE_TENANT}', 3600, 'channel')`
    );
    await registrySql(
      `INSERT OR IGNORE INTO da_agent_channels (channel_id, agent_name)
       VALUES ('${REMOTE_CHANNEL}', '${AGENT_NAME}')`
    );
    await setPublicUrl("https://gate.test");
    await setAllowedRemoteAgentDomains(["remote.example.com"]);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    _resetIssuerCacheForTest();
    await setAllowedRemoteAgentDomains([]);
  });

  it("record-task pre-writes the correlation row; update-task backfills the remote taskId on accepted", async () => {
    stubFetch({ remoteMode: "accepted" });
    const introspector = await introspectWorkflow(env.MESSAGE_WORKFLOW);
    try {
      const { body, eventId } = makeChannelMessageRequest(REMOTE_CHANNEL);
      expect((await trigger(body)).status).toBe(200);

      const [instance] = await introspector.get();
      await instance.waitForStatus("complete");

      // record-task wrote the row before dispatch, update-task backfilled taskId.
      const row = await getAgentTaskByToken(await tokenFor(eventId));
      expect(row).not.toBeNull();
      expect(row?.taskId).toBe("task-remote-1");
      expect(row?.agentName).toBe(AGENT_NAME);
      // The sender of the message that woke the agent, so an approval this task
      // later raises can mention whoever started it. It comes from the Slack
      // envelope and from nowhere else — nothing an agent says can set it. Which
      // turns record a sentinel instead is `startedBy`'s own test, in
      // message-helpers.spec.
      expect(row?.startedBy).toBe("U1");
    } finally {
      await introspector.dispose();
    }
  });

  it("tells the agent the channel's name, or its id while it has none", async () => {
    const remoteMessages: unknown[] = [];
    stubFetch({ remoteMessages });
    const introspector = await introspectWorkflow(env.MESSAGE_WORKFLOW);
    try {
      const send = async () => {
        const { body } = makeChannelMessageRequest(REMOTE_CHANNEL);
        expect((await trigger(body)).status).toBe(200);
        const instance = (await introspector.get()).at(-1)!;
        await instance.waitForStatus("complete");
      };
      await send();
      await saveChannelNames([{ channelId: REMOTE_CHANNEL, name: "general" }]);
      await send();

      const channels = remoteMessages.map(
        (rpc) => /channel=\\"([^"\\]*)\\"/.exec(JSON.stringify(rpc))?.[1]
      );
      expect(channels).toEqual([REMOTE_CHANNEL, "general"]);
    } finally {
      await introspector.dispose();
    }
  });

  it("task row deleted when dispatch ends in error_reply (remote contract violation)", async () => {
    const slackPosts: PostCall[] = [];
    stubFetch({ remoteMode: "contract_violation", slackPosts });
    const introspector = await introspectWorkflow(env.MESSAGE_WORKFLOW);
    try {
      const { body, eventId } = makeChannelMessageRequest(REMOTE_CHANNEL);
      expect((await trigger(body)).status).toBe(200);

      const [instance] = await introspector.get();
      await instance.waitForStatus("complete");

      // No push callback will arrive — the row must be cleaned up.
      expect(await getAgentTaskByToken(await tokenFor(eventId))).toBeNull();
      // The error_reply text is posted to Slack so the user isn't left in silence.
      expect(slackPosts).toHaveLength(1);
      expect(slackPosts[0].text).toContain("required task acknowledgment");
    } finally {
      await introspector.dispose();
    }
  });

  it("task row deleted and a specific notice posted on an A2A protocol refusal, without retrying", async () => {
    // The whole point of classifying protocol errors: a deterministic refusal
    // must reach the user as itself, on the first attempt, rather than being
    // retried until it degrades into the generic "unreachable" notice.
    const slackPosts: PostCall[] = [];
    const remotePosts = { count: 0 };
    stubFetch({ remoteMode: "protocol_error", slackPosts, remotePosts });
    const introspector = await introspectWorkflow(env.MESSAGE_WORKFLOW);
    try {
      const { body, eventId } = makeChannelMessageRequest(REMOTE_CHANNEL);
      expect((await trigger(body)).status).toBe(200);

      const [instance] = await introspector.get();
      await instance.waitForStatus("complete");

      // No push callback will arrive — the row must be cleaned up.
      expect(await getAgentTaskByToken(await tokenFor(eventId))).toBeNull();
      expect(slackPosts).toHaveLength(1);
      expect(slackPosts[0].text).toContain("A2A v1.0");
      expect(slackPosts[0].text).toContain(AGENT_NAME);
      expect(slackPosts[0].text).not.toContain(AGENT_UNREACHABLE_BASE_TEXT);
      // Dispatched exactly once: the step returned a result, so it never retried.
      expect(remotePosts.count).toBe(1);
    } finally {
      await introspector.dispose();
    }
  });

  it("task row deleted and unreachable notice posted when dispatch retries exhausted", async () => {
    const slackPosts: PostCall[] = [];
    stubFetch({ slackPosts });
    const introspector = await introspectWorkflow(env.MESSAGE_WORKFLOW);
    try {
      await introspector.modifyAll(async (m) => {
        await m.disableRetryDelays([{ name: `dispatch:${AGENT_NAME}` }]);
        await m.mockStepError(
          { name: `dispatch:${AGENT_NAME}` },
          new Error("connection refused")
        );
      });

      const { body, eventId } = makeChannelMessageRequest(REMOTE_CHANNEL);
      expect((await trigger(body)).status).toBe(200);

      const [instance] = await introspector.get();
      await instance.waitForStatus("complete");

      // No push callback will arrive — row must be gone.
      expect(await getAgentTaskByToken(await tokenFor(eventId))).toBeNull();
      // User gets an explicit notice instead of silence.
      expect(slackPosts).toHaveLength(1);
      expect(slackPosts[0].channel).toBe(REMOTE_CHANNEL);
      expect(slackPosts[0].text).toContain(AGENT_UNREACHABLE_BASE_TEXT);
      expect(slackPosts[0].text).toContain(AGENT_NAME);
      expect(slackPosts[0].text).toContain("connection refused");
    } finally {
      await introspector.dispose();
    }
  });

  /** Open a task in a new thread, and return its message's event and ts. */
  async function openTask(
    introspector: Awaited<ReturnType<typeof introspectWorkflow>>
  ) {
    const first = makeChannelMessageRequest(REMOTE_CHANNEL);
    expect((await trigger(first.body)).status).toBe(200);
    const [instance] = await introspector.get();
    await instance.waitForStatus("complete");
    expect(
      (await getAgentTaskByToken(await tokenFor(first.eventId)))?.taskId
    ).toBe("task-remote-1");
    return first;
  }

  it("a message in the thread of an open task joins it: no task, row or 🛑 of its own", async () => {
    const slackReactions: ReactionCall[] = [];
    const remoteMessages: unknown[] = [];
    stubFetch({ slackReactions, remoteMessages });
    const msgIntrospector = await introspectWorkflow(env.MESSAGE_WORKFLOW);
    const reactionIntrospector = await introspectWorkflow(
      env.REACTION_WORKFLOW
    );
    try {
      const first = await openTask(msgIntrospector);
      const reply = makeChannelMessageRequest(REMOTE_CHANNEL, first.ts);
      expect((await trigger(reply.body)).status).toBe(200);
      const instances = await msgIntrospector.get();
      expect(instances).toHaveLength(2);
      await instances[1].waitForStatus("complete");

      // Sent onto the open task, with its push token, so its callbacks land on
      // the task's own row.
      expect(remoteMessages).toHaveLength(2);
      const join = JSON.stringify(remoteMessages[1]);
      expect(join).toContain('"taskId":"task-remote-1"');
      expect(join).toContain("one more thing");
      expect(join).toContain(await tokenFor(first.eventId));
      expect(
        await getAgentTaskByToken(await tokenFor(reply.eventId))
      ).toBeNull();

      // The opening message's 🛑 stops the task; this one has none to stop.
      expect(slackReactions.filter((r) => r.timestamp === reply.ts)).toEqual(
        []
      );
      expect(await reactionIntrospector.get()).toHaveLength(1);
    } finally {
      await msgIntrospector.dispose();
      await reactionIntrospector.dispose();
    }
  });

  it("a refused join opens a task of its own, with its own 🛑", async () => {
    const slackReactions: ReactionCall[] = [];
    const remoteMessages: unknown[] = [];
    stubFetch({ joinMode: "refused", slackReactions, remoteMessages });
    const msgIntrospector = await introspectWorkflow(env.MESSAGE_WORKFLOW);
    const reactionIntrospector = await introspectWorkflow(
      env.REACTION_WORKFLOW
    );
    try {
      const first = await openTask(msgIntrospector);
      const reply = makeChannelMessageRequest(REMOTE_CHANNEL, first.ts);
      await trigger(reply.body);
      const instances = await msgIntrospector.get();
      await instances[1].waitForStatus("complete");

      // Refused onto the old task, then dispatched as a task of its own.
      expect(remoteMessages).toHaveLength(3);
      expect(JSON.stringify(remoteMessages[2])).not.toContain('"taskId"');
      expect(
        (await getAgentTaskByToken(await tokenFor(reply.eventId)))?.status
      ).toBe("pending");

      // The handler saw a task open and gave none; the workflow did.
      expect(
        slackReactions
          .filter((r) => r.timestamp === reply.ts)
          .map((r) => r.method)
      ).toEqual(["reactions.add"]);
      expect(await reactionIntrospector.get()).toHaveLength(2);
    } finally {
      await msgIntrospector.dispose();
      await reactionIntrospector.dispose();
    }
  });

  it("a join carries its task's own contextId, even after the agent's scope has changed", async () => {
    const remoteMessages: unknown[] = [];
    stubFetch({ remoteMessages });
    const introspector = await introspectWorkflow(env.MESSAGE_WORKFLOW);
    try {
      const first = await openTask(introspector);
      const opened = await getAgentTaskByToken(await tokenFor(first.eventId));
      expect(opened?.contextId).toBe(
        `agent=remote%3A${AGENT_NAME}&channel=${REMOTE_CHANNEL}`
      );

      // Narrowed while the task is open: a new task here would now get a
      // thread's context, but this message joins the open one.
      await updateAgent(AGENT_NAME, { contextScope: "thread" });
      const reply = makeChannelMessageRequest(REMOTE_CHANNEL, first.ts);
      await trigger(reply.body);
      const instances = await introspector.get();
      await instances[1].waitForStatus("complete");

      expect(remoteMessages).toHaveLength(2);
      expect(JSON.stringify(remoteMessages[1])).toContain(
        '"taskId":"task-remote-1"'
      );
      expect(contextSent(remoteMessages[1])).toBe(opened?.contextId);
    } finally {
      await introspector.dispose();
    }
  });

  it("under thread, a later message in a thread whose task has closed starts a task in the thread's context", async () => {
    await updateAgent(AGENT_NAME, { contextScope: "thread" });
    const remoteMessages: unknown[] = [];
    stubFetch({ remoteMessages });
    const introspector = await introspectWorkflow(env.MESSAGE_WORKFLOW);
    try {
      const first = await openTask(introspector);
      const firstToken = await tokenFor(first.eventId);
      await completeAgentTask(firstToken);

      const reply = makeChannelMessageRequest(REMOTE_CHANNEL, first.ts);
      await trigger(reply.body);
      const instances = await introspector.get();
      await instances[1].waitForStatus("complete");

      // A task of its own, not a join: the first one is over.
      expect(remoteMessages).toHaveLength(2);
      expect(JSON.stringify(remoteMessages[1])).not.toContain('"taskId"');
      // In the same context as the thread's first task, so the agent carries
      // on the same conversation: a context never ends inside a thread.
      const context = `agent=remote%3A${AGENT_NAME}&channel=${REMOTE_CHANNEL}&thread=${first.ts}`;
      expect(contextSent(remoteMessages[0])).toBe(context);
      expect(contextSent(remoteMessages[1])).toBe(context);
      expect(
        (await getAgentTaskByToken(await tokenFor(reply.eventId)))?.contextId
      ).toBe(context);
    } finally {
      await introspector.dispose();
    }
  });

  it("records the reply's thread and the thread key from the message, whatever the scope", async () => {
    // The widest scope: one context for the agent, but its replies still go
    // where each message was.
    await updateAgent(AGENT_NAME, { contextScope: "agent" });
    const remoteMessages: unknown[] = [];
    stubFetch({ remoteMessages });
    const introspector = await introspectWorkflow(env.MESSAGE_WORKFLOW);
    try {
      const first = await openTask(introspector);
      await completeAgentTask(await tokenFor(first.eventId));
      const reply = makeChannelMessageRequest(REMOTE_CHANNEL, first.ts);
      await trigger(reply.body);
      const instances = await introspector.get();
      await instances[1].waitForStatus("complete");

      const context = `agent=remote%3A${AGENT_NAME}`;
      // A top-level message replies at channel level...
      const opened = await getAgentTaskByToken(await tokenFor(first.eventId));
      expect(opened?.contextId).toBe(context);
      expect(opened?.replyThreadId).toBeNull();
      // ...and is keyed by itself, which is the thread a reply to it is in.
      expect(opened?.threadKey).toBe(first.ts);
      // A message in a thread replies in that thread, and is keyed by it.
      const threaded = await getAgentTaskByToken(await tokenFor(reply.eventId));
      expect(threaded?.contextId).toBe(context);
      expect(threaded?.replyThreadId).toBe(first.ts);
      expect(threaded?.threadKey).toBe(first.ts);
    } finally {
      await introspector.dispose();
    }
  });

  it("wakes a parked task before the join goes, so the turn's callbacks find it working", async () => {
    let atJoin: string | undefined;
    let token = "";
    stubFetch({
      onJoin: async () => {
        atJoin = (await getAgentTaskByToken(token))?.status;
      }
    });
    const introspector = await introspectWorkflow(env.MESSAGE_WORKFLOW);
    try {
      const first = await openTask(introspector);
      token = await tokenFor(first.eventId);
      expect(await suspendForInput(token)).toBe(true);

      await trigger(makeChannelMessageRequest(REMOTE_CHANNEL, first.ts).body);
      const instances = await introspector.get();
      await instances[1].waitForStatus("complete");

      expect(atJoin).toBe("pending");
      expect((await getAgentTaskByToken(token))?.status).toBe("pending");
    } finally {
      await introspector.dispose();
    }
  });

  it("parks it again when the join is refused", async () => {
    stubFetch({ joinMode: "refused" });
    const introspector = await introspectWorkflow(env.MESSAGE_WORKFLOW);
    try {
      const first = await openTask(introspector);
      const token = await tokenFor(first.eventId);
      await suspendForInput(token);

      await trigger(makeChannelMessageRequest(REMOTE_CHANNEL, first.ts).body);
      const instances = await introspector.get();
      await instances[1].waitForStatus("complete");

      // Still waiting on its person, as an agent that takes no joins left it.
      expect((await getAgentTaskByToken(token))?.status).toBe("awaiting-input");
    } finally {
      await introspector.dispose();
    }
  });

  it("says so, and starts no task, when a join's retries run out", async () => {
    const slackPosts: PostCall[] = [];
    stubFetch({ slackPosts });
    const introspector = await introspectWorkflow(env.MESSAGE_WORKFLOW);
    try {
      const first = await openTask(introspector);
      const token = await tokenFor(first.eventId);
      await suspendForInput(token);
      await introspector.modifyAll(async (m) => {
        await m.disableRetryDelays([{ name: `join:${AGENT_NAME}` }]);
        await m.mockStepError(
          { name: `join:${AGENT_NAME}` },
          new Error("connection refused")
        );
      });

      const reply = makeChannelMessageRequest(REMOTE_CHANNEL, first.ts);
      await trigger(reply.body);
      const instances = await introspector.get();
      await instances[1].waitForStatus("complete");

      // It may have been taken: a task of its own could run it twice.
      expect(
        await getAgentTaskByToken(await tokenFor(reply.eventId))
      ).toBeNull();
      expect(slackPosts.map((p) => p.text).join("\n")).toContain(
        AGENT_UNREACHABLE_BASE_TEXT
      );
      expect((await getAgentTaskByToken(token))?.status).toBe("awaiting-input");
    } finally {
      await introspector.dispose();
    }
  });

  describe("a built-in nothing can serve, in the same fan-out", () => {
    // The declared `admin` row, attached to the channel like any agent, which
    // puts it in the route beside the remote one.
    beforeEach(async () => {
      await registrySql(
        `INSERT OR IGNORE INTO da_agent_channels (channel_id, agent_name)
         VALUES ('${REMOTE_CHANNEL}', 'admin')`
      );
    });

    async function adminToken(eventId: string): Promise<string> {
      return buildDispatchId(eventId, { name: "admin", kind: "local" });
    }

    /** The notices telling the thread the admin could not be reached. */
    function notHosted(posts: PostCall[]): PostCall[] {
      return posts.filter(
        (m) =>
          m.text.includes("admin") &&
          m.text.includes("this gate does not host it")
      );
    }

    /** Send one message and return what the fan-out left behind. */
    async function fanOut() {
      const slackPosts: PostCall[] = [];
      const remotePosts = { count: 0 };
      stubFetch({ remoteMode: "accepted", slackPosts, remotePosts });
      const introspector = await introspectWorkflow(env.MESSAGE_WORKFLOW);
      try {
        const { body, eventId } = makeChannelMessageRequest(REMOTE_CHANNEL);
        expect((await trigger(body)).status).toBe(200);
        const [instance] = await introspector.get();
        await instance.waitForStatus("complete");
        return { slackPosts, remotePosts, eventId };
      } finally {
        await introspector.dispose();
      }
    }

    it("still dispatches the others on a gate that hosts no built-ins", async () => {
      installSlackGate({ builtins: null });
      const { slackPosts, remotePosts, eventId } = await fanOut();

      // The remote agent got its task, on a row recorded before the dispatch.
      expect(remotePosts.count).toBe(1);
      expect((await getAgentTaskByToken(await tokenFor(eventId)))?.taskId).toBe(
        "task-remote-1"
      );
      // The built-in got no row, and the thread is told once, without retries.
      expect(await getAgentTaskByToken(await adminToken(eventId))).toBeNull();
      expect(notHosted(slackPosts)).toHaveLength(1);
    });

    it("still dispatches the others when the admin is outside its channel", async () => {
      // Built-ins are hosted, but the admin has an identity only in the admin
      // channel, which this one is not.
      const { slackPosts, remotePosts, eventId } = await fanOut();

      expect(remotePosts.count).toBe(1);
      expect((await getAgentTaskByToken(await tokenFor(eventId)))?.taskId).toBe(
        "task-remote-1"
      );
      expect(await getAgentTaskByToken(await adminToken(eventId))).toBeNull();
      expect(notHosted(slackPosts)).toHaveLength(1);
    });
  });

  it("collect-reaction fires when all dispatches end in non-accepted (error_reply)", async () => {
    const slackReactions: ReactionCall[] = [];
    stubFetch({ remoteMode: "contract_violation", slackReactions });
    const msgIntrospector = await introspectWorkflow(env.MESSAGE_WORKFLOW);
    const reactionIntrospector = await introspectWorkflow(
      env.REACTION_WORKFLOW
    );
    try {
      const { body, ts } = makeChannelMessageRequest(REMOTE_CHANNEL);
      expect((await trigger(body)).status).toBe(200);

      const [msg] = await msgIntrospector.get();
      const [reaction] = await reactionIntrospector.get();
      await msg.waitForStatus("complete");
      await reaction.waitForStatus("complete");

      // 🛑 added by the handler; removed after the collect-reaction signal.
      const onThis = slackReactions.filter((r) => r.timestamp === ts);
      expect(onThis.map((r) => r.method)).toEqual([
        "reactions.add",
        "reactions.remove"
      ]);
      expect(onThis[0]).toMatchObject({
        name: STOP_REACTION,
        channel: REMOTE_CHANNEL
      });
    } finally {
      await msgIntrospector.dispose();
      await reactionIntrospector.dispose();
    }
  });

  it("collect-reaction suppressed while at least one dispatch is accepted", async () => {
    const slackReactions: ReactionCall[] = [];
    stubFetch({ remoteMode: "accepted", slackReactions });
    const msgIntrospector = await introspectWorkflow(env.MESSAGE_WORKFLOW);
    try {
      const { body, ts } = makeChannelMessageRequest(REMOTE_CHANNEL);
      expect((await trigger(body)).status).toBe(200);

      const [instance] = await msgIntrospector.get();
      await instance.waitForStatus("complete");

      // Message workflow completed but no collect-reaction signal was sent —
      // the 🛑 must persist until the push-notification callback (or backstop)
      // removes it, so the user sees "in progress" until the agent actually replies.
      const onThis = slackReactions.filter((r) => r.timestamp === ts);
      expect(onThis.filter((r) => r.method === "reactions.add")).toHaveLength(
        1
      );
      expect(
        onThis.filter((r) => r.method === "reactions.remove")
      ).toHaveLength(0);
    } finally {
      await msgIntrospector.dispose();
    }
  });
});
