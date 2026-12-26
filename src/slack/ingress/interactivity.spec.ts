import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  HITL_REQUEST_TYPE,
  HITL_RESPONSE_TYPE,
  type HitlRequestData,
  MAX_MESSAGE_TEXT_BYTES
} from "@dynamicagents/g2a-protocol";
import { registerAgent } from "@dynamicagents/gates-core/agents";
import { saveHitlDraft } from "@dynamicagents/gates-core/hitl";
import { saveChannelNames } from "@dynamicagents/gates-core/storage";
import { turnAuthorId } from "@dynamicagents/gates-core/turns";
import {
  accepts,
  adapter,
  agentEndpoint,
  approvalForm,
  cancelHitlFormsByToken,
  choiceForm,
  completeAgentTask,
  createAgentTask,
  createHitlForm,
  dataOf,
  getAgentTaskByToken,
  partsText,
  renderTurn,
  repliesInline,
  setAllowedRemoteAgentDomains,
  setHitlFormPromptMessageId,
  suspendForInput,
  useStorageReset,
  getHitlForm
} from "@dynamicagents/gates-core/testing";
import {
  createExecutionContext,
  waitOnExecutionContext
} from "cloudflare:test";
import type { Message } from "@a2a-js/sdk";
import { TEAM_ID } from "../../../test/helpers/gate.js";
import {
  BACK_ACTION,
  FORM_CALLBACK_ID,
  planForm,
  OPEN_ACTION,
  otherBlockId,
  requestBlocks
} from "../hitl/render.js";
import { handleSlackInteractivity } from "./interactivity.js";
import { slackHeaders } from "../../../test/helpers/slack.js";
import {
  blocksText,
  messageViolations,
  viewViolations
} from "../../../test/helpers/slack-limits.js";

useStorageReset();

const ENDPOINT = "https://remote.example.com/a2a";
const ISSUER = "https://gate.test";

interface Captured {
  slackUpdates: URLSearchParams[];
  /** Views opened with `views.open`, decoded. */
  views?: Record<string, unknown>[];
  /** `views.update` calls: the view replaced, its new content, and the hash. */
  viewUpdates?: {
    viewId: string;
    view: Record<string, unknown>;
    hash: string;
  }[];
  slackEphemerals: URLSearchParams[];
  /** Plain `chat.postMessage` thread replies (e.g. the resume-failed notice). */
  slackReplies: URLSearchParams[];
  resumeMessages: Message[];
}

/**
 * Route Slack API calls and the remote A2A send to a single capturing stub. Pass
 * `rejectResume` to make the remote break the async contract (a sync message
 * reply instead of a Task ack), so the continuation is not accepted. Pass
 * `failResume: n` to make the first `n` sends fail in transport — no verdict,
 * the kind of failure worth retrying.
 */
function stub(
  captured: Captured,
  opts: {
    rejectResume?: boolean;
    failResume?: number;
    /** Runs before each `chat.update` is answered, to hold or interleave it. */
    onUpdate?: (params: URLSearchParams) => Promise<void>;
    /**
     * Refuse a `chat.update` the way Slack refuses one, even if its blocks fit:
     * return the `response_metadata.messages` to refuse it with.
     */
    refuseUpdate?: (params: URLSearchParams) => string[] | undefined;
  } = {}
) {
  let failuresLeft = opts.failResume ?? 0;
  const agent = agentEndpoint([], ({ message }) => {
    captured.resumeMessages.push(message);
    if (failuresLeft > 0) {
      failuresLeft--;
      throw new TypeError("fetch failed");
    }
    // A sync reply where a Task was due: the gate treats it as a non-accept.
    return opts.rejectResume ? repliesInline() : accepts();
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      const url = request.url;
      if (url.includes("chat.update")) {
        const params = new URLSearchParams(await request.clone().text());
        captured.slackUpdates.push(params);
        await opts.onUpdate?.(params);
        // Refuse what real Slack refuses, so an answered state that would not
        // render cannot pass here as one that did.
        const violations = messageViolations(blocksOf(params));
        const refusal = violations.length
          ? violations
          : opts.refuseUpdate?.(params);
        if (refusal) {
          return Response.json({
            ok: false,
            error: "invalid_blocks",
            response_metadata: { messages: refusal }
          });
        }
        return Response.json({ ok: true, ts: "1700.9" });
      }
      if (url.includes("views.update")) {
        const params = new URLSearchParams(await request.clone().text());
        captured.viewUpdates?.push({
          viewId: params.get("view_id") ?? "",
          view: JSON.parse(params.get("view") ?? "{}") as Record<
            string,
            unknown
          >,
          hash: params.get("hash") ?? ""
        });
        return Response.json({ ok: true, view: { id: "V1" } });
      }
      if (url.includes("views.open")) {
        const params = new URLSearchParams(await request.clone().text());
        captured.views?.push(
          JSON.parse(params.get("view") ?? "{}") as Record<string, unknown>
        );
        return Response.json({ ok: true, view: { id: "V1" } });
      }
      if (url.includes("chat.postEphemeral")) {
        captured.slackEphemerals.push(
          new URLSearchParams(await request.clone().text())
        );
        return Response.json({ ok: true, message_ts: "1700.99" });
      }
      if (url.includes("chat.postMessage")) {
        captured.slackReplies.push(
          new URLSearchParams(await request.clone().text())
        );
        return Response.json({ ok: true, ts: "1700.98" });
      }
      return agent(request);
    })
  );
}

/** A signed Slack Interactivity POST (form-encoded `payload=`). */
async function interactivityRequest(payload: unknown): Promise<Request> {
  const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const headers = await slackHeaders(body);
  return new Request(`${ISSUER}/slack/interactivity`, {
    method: "POST",
    headers: {
      ...headers,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body
  });
}

/** The form of one question, submitted from its modal with `values` entered. */
function submission(requestId: string, values: Record<string, unknown>) {
  return {
    type: "view_submission",
    user: { id: "U1" },
    view: {
      callback_id: FORM_CALLBACK_ID,
      private_metadata: JSON.stringify({ r: requestId, p: 0 }),
      state: { values }
    }
  };
}

/** The question's words typed, with no option picked. */
function freeformSubmission(requestId: string, text: string) {
  return submission(requestId, {
    [otherBlockId(0)]: { value: { type: "plain_text_input", value: text } }
  });
}

/** `optionId` picked, with nothing typed. */
function pickSubmission(requestId: string, optionId: "approve" | "reject") {
  const value = String(["approve", "reject"].indexOf(optionId));
  return submission(requestId, {
    "q0:choice": {
      value: { type: "radio_buttons", selected_option: { value } }
    }
  });
}

const emptyCapture = (): Captured & Required<Pick<Captured, "views">> => ({
  slackUpdates: [],
  views: [],
  viewUpdates: [],
  slackEphemerals: [],
  slackReplies: [],
  resumeMessages: []
});

/** Post `payload` as Slack does, and wait for what it set going. */
async function send(payload: unknown): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await handleSlackInteractivity(
    await interactivityRequest(payload),
    ctx,
    TEAM_ID
  );
  await waitOnExecutionContext(ctx);
  return res;
}

async function seedParkedRequest(
  requestId: string,
  prompt = "Proceed?",
  request = choiceForm(requestId, prompt)
) {
  await createAgentTask({
    token: "tok-1",
    taskId: "task-1",
    agentName: "remoteagent",
    channelId: "C1",
    messageId: "1700.1",
    replyThreadId: "1700.1",
    threadKey: "1700.1",
    eventId: "Ev1",
    startedBy: "U1",
    contextId: "ctx-1"
  });
  await suspendForInput("tok-1");
  await createHitlForm({
    requestId,
    token: "tok-1",
    taskId: "task-1",
    contextId: "reply",
    agentName: "remoteagent",
    channelId: "C1",
    replyThreadId: "1700.1",
    request,
    deadlineAt: Math.floor(Date.now() / 1000) + 600
  });
  // Simulate the prompt having been posted, so the answered-state update targets it.
  await setHitlFormPromptMessageId(requestId, "1700.9");
}

beforeEach(async () => {
  await setAllowedRemoteAgentDomains(["remote.example.com"]);
  await registerAgent({
    name: "remoteagent",
    kind: "remote",
    a2aEndpoint: ENDPOINT,
    tenantId: "main",
    notifyOn: "mention"
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The blocks a captured `chat.update` set. */
function blocksOf(update: URLSearchParams | undefined): unknown[] {
  return JSON.parse(update?.get("blocks") ?? "[]") as unknown[];
}

/** Whether a captured `chat.update` put the prompt in its answered state. */
function isAnswered(update: URLSearchParams | undefined): boolean {
  return update?.get("text")?.startsWith("Answered:") ?? false;
}

/** The words inside the `<turn>` an answer is sent in. */
function turnBody(text: string): string | undefined {
  return /^<turn [^>]*>([\s\S]*)<\/turn>$/.exec(text)?.[1];
}

/**
 * The bytes the `<turn>` around U1's answer in C1 adds: neither has a row, so
 * both are named by id, and an ISO instant is the same length at any time.
 */
const WRAPPER_BYTES = new TextEncoder().encode(
  renderTurn("", {
    author: { id: "U1", displayName: null },
    channel: "C1",
    at: new Date(0).toISOString()
  })
).byteLength;

describe("handleSlackInteractivity", () => {
  it("rejects a request with a bad signature", async () => {
    const req = new Request(`${ISSUER}/slack/interactivity`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "x-slack-request-timestamp": "1",
        "x-slack-signature": "v0=deadbeef"
      },
      body: "payload=%7B%7D"
    });
    const ctx = createExecutionContext();
    const res = await handleSlackInteractivity(req, ctx, TEAM_ID);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(401);
  });

  it("refuses an answer from another workspace, and leaves the prompt open", async () => {
    await seedParkedRequest("req-1");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await send({
      ...pickSubmission("req-1", "approve"),
      team: { id: "T0000000000" }
    });
    expect(res.status).toBe(403);
    expect((await getHitlForm("req-1"))?.status).toBe("awaiting");
  });

  it("claims an answer, updates Slack, and resumes the task", async () => {
    await seedParkedRequest("req-1");
    const captured = emptyCapture();
    stub(captured);

    const res = await send(pickSubmission("req-1", "approve"));

    expect(res.status).toBe(200);

    // Request is now answered by U1.
    const row = await getHitlForm("req-1");
    expect(row?.status).toBe("answered");
    expect(row?.answeredBy).toBe("U1");
    expect(row?.answersJson).toEqual({ q1: { optionIds: ["approve"] } });

    expect(captured.slackUpdates).toHaveLength(1);
    expect(isAnswered(captured.slackUpdates[0])).toBe(true);

    // Task resumed: an A2A continuation went to the remote carrying the answer.
    expect(captured.resumeMessages).toHaveLength(1);
    const resume = captured.resumeMessages[0];
    expect(resume.taskId).toBe("task-1");
    expect(resume.referenceTaskIds).toEqual(["task-1"]);
    const answer = resume.parts.map(dataOf).find((d) => d !== undefined);
    expect(answer).toMatchObject({
      type: HITL_RESPONSE_TYPE,
      requestId: "req-1",
      answers: { q1: { optionIds: ["approve"] } }
    });
    // The human-readable option label rides in the text part, in a `<turn>`
    // naming whoever answered.
    expect(turnBody(partsText(resume.parts))).toBe("Approve");
    expect(turnAuthorId(partsText(resume.parts))).toBe("U1");

    // The paired task row is un-parked.
    expect((await getAgentTaskByToken("tok-1"))?.status).toBe("pending");
  });

  it("sends the answer in a `<turn>` that names the channel", async () => {
    await saveChannelNames([{ channelId: "C1", name: "general" }]);
    await seedParkedRequest("req-named");
    const captured = emptyCapture();
    stub(captured);

    await send(pickSubmission("req-named", "approve"));

    expect(partsText(captured.resumeMessages[0].parts)).toContain(
      ' channel="general"'
    );
  });

  it("posts an ephemeral and does not resume when already answered", async () => {
    await seedParkedRequest("req-2");
    const captured = emptyCapture();
    stub(captured);

    // First answer wins.
    await send(pickSubmission("req-2", "approve"));

    // Second click on the same (now answered) prompt.
    await send(pickSubmission("req-2", "reject"));

    expect(captured.resumeMessages).toHaveLength(1); // only the first resumed
    expect(captured.slackEphemerals).toHaveLength(1); // second got a notice
    expect(captured.slackEphemerals[0].get("user")).toBe("U1");
  });

  it("notifies the thread when the remote does not accept the resumed answer", async () => {
    await seedParkedRequest("req-3");
    const captured = emptyCapture();
    stub(captured, { rejectResume: true });

    await send(pickSubmission("req-3", "approve"));

    // The answer is recorded and the prompt shows the answered state — the
    // human's action stands; only the handoff to the agent failed.
    const row = await getHitlForm("req-3");
    expect(row?.status).toBe("answered");
    expect(isAnswered(captured.slackUpdates.at(-1))).toBe(true);

    // A refusal is a verdict: the same request would earn the same one, so it is
    // attempted once and not retried.
    expect(captured.resumeMessages).toHaveLength(1);
    expect((await getAgentTaskByToken("tok-1"))?.status).toBe("awaiting-input");

    // The thread is told the agent couldn't be reached, so the user can fix it.
    expect(captured.slackReplies).toHaveLength(1);
    expect(captured.slackReplies[0].get("thread_ts")).toBe("1700.1");
    expect(captured.slackReplies[0].get("text")).toContain("remoteagent");
  });
});

/**
 * An answer that doesn't reach the agent.
 *
 * All of it runs in `ctx.waitUntil`, after Slack has its ack and shows nothing
 * more of its own accord, so every sign of what happened is an update the
 * gate makes. The waits between attempts are the runtime's
 * `scheduler.wait`, stubbed here so the ladder is recorded rather than slept.
 */
describe("an answer that doesn't reach the agent", () => {
  let waits: number[];
  beforeEach(() => {
    waits = [];
    vi.spyOn(scheduler, "wait").mockImplementation(async (ms: number) => {
      waits.push(ms);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is retried after 2s and 5s, and resumes when a retry gets through", async () => {
    await seedParkedRequest("req-retry");
    const captured = emptyCapture();
    stub(captured, { failResume: 2 });

    await send(pickSubmission("req-retry", "approve"));

    expect(waits).toEqual([2_000, 5_000]);
    // One answer, sent three times under one id, so the agent can only take it once.
    expect(captured.resumeMessages).toHaveLength(3);
    expect(new Set(captured.resumeMessages.map((m) => m.messageId)).size).toBe(
      1
    );
    expect((await getHitlForm("req-retry"))?.status).toBe("answered");
    expect((await getAgentTaskByToken("tok-1"))?.status).toBe("pending");
    expect(isAnswered(captured.slackUpdates.at(-1))).toBe(true);
    expect(captured.slackEphemerals).toEqual([]);
  });

  it("re-opens the prompt when every attempt fails, telling its author", async () => {
    await seedParkedRequest("req-lost");
    const captured = emptyCapture();
    stub(captured, { failResume: 3 });

    await send(pickSubmission("req-lost", "approve"));

    expect(captured.resumeMessages).toHaveLength(3);
    const row = await getHitlForm("req-lost");
    expect(row?.status).toBe("awaiting");
    expect(row?.answeredBy).toBeNull();
    expect(row?.answersJson).toBeNull();
    expect((await getAgentTaskByToken("tok-1"))?.status).toBe("awaiting-input");
    // The prompt still offers its Answer button: nothing touched it.
    expect(captured.slackUpdates).toEqual([]);
    expect(captured.slackEphemerals).toHaveLength(1);
    expect(captured.slackEphemerals[0].get("text")).toContain("*Approve*");
  });

  it("hands a typed answer back to its author", async () => {
    await seedParkedRequest("req-typed");
    const captured = emptyCapture();
    stub(captured, { failResume: 3 });

    await send(freeformSubmission("req-typed", "ship it on friday"));

    expect(captured.resumeMessages).toHaveLength(3);
    expect((await getHitlForm("req-typed"))?.status).toBe("awaiting");
    // A modal submission carries no blocks, so the prompt was never touched.
    expect(captured.slackUpdates).toEqual([]);
    expect(captured.slackEphemerals).toHaveLength(1);
    expect(captured.slackEphemerals[0].get("user")).toBe("U1");
    expect(captured.slackEphemerals[0].get("text")).toContain(
      "ship it on friday"
    );
  });

  it("stays answered when the task ends while the answer is on its way, and is given back", async () => {
    await seedParkedRequest("req-ended");
    const captured = emptyCapture();
    stub(captured, { failResume: 3 });
    // The task finishes during the first wait — a 🛑, or the agent giving up.
    vi.mocked(scheduler.wait).mockImplementation(async (ms: number) => {
      waits.push(ms);
      await completeAgentTask("tok-1");
    });

    await send(freeformSubmission("req-ended", "ship it on friday"));

    // Re-opening would put live controls back on a finished task.
    expect((await getHitlForm("req-ended"))?.status).toBe("answered");
    expect(isAnswered(captured.slackUpdates.at(-1))).toBe(true);
    // Its author is told all the same: the agent never had it.
    expect(captured.slackEphemerals).toHaveLength(1);
    const note = captured.slackEphemerals[0];
    expect(note.get("user")).toBe("U1");
    expect(note.get("text")).toContain("its task has already ended");
    expect(note.get("text")).toContain("ship it on friday");
    expect(note.get("text")).not.toContain("answer again");
  });

  it("is not retried when the agent refuses it", async () => {
    await seedParkedRequest("req-refused");
    const captured = emptyCapture();
    stub(captured, { rejectResume: true });

    await send(pickSubmission("req-refused", "approve"));

    expect(waits).toEqual([]);
    expect(captured.resumeMessages).toHaveLength(1);
    expect((await getHitlForm("req-refused"))?.status).toBe("answered");
    expect(captured.slackReplies).toHaveLength(1);
  });
});

/**
 * The size bound on a typed answer, enforced where it can still be corrected.
 *
 * The agent runtime refuses message text over `MAX_MESSAGE_TEXT_BYTES`. If the
 * gate finds that out during the resume — which runs in `ctx.waitUntil`,
 * after the response has gone — the prompt has already been claimed, so the
 * answer is lost and the question can never be answered again. Core says what
 * fits, and its own specs hold it to the byte; these are what a person sees of it.
 */
describe("an over-long freeform answer", () => {
  it("is refused with the modal left open, and leaves the prompt answerable", async () => {
    await seedParkedRequest("req-long");
    const captured = emptyCapture();
    stub(captured);

    const res = await send(
      freeformSubmission("req-long", "a".repeat(MAX_MESSAGE_TEXT_BYTES + 1))
    );

    // `response_action: "errors"` is what keeps the modal open with the typed
    // text still in it; the block id is what puts the message under the input.
    expect(await res.json()).toEqual({
      response_action: "errors",
      errors: {
        [otherBlockId(0)]: expect.stringContaining("too long")
      }
    });

    // Nothing was consumed: no resume, no answered-state update, and — the one
    // that matters — the prompt is still open for a shorter answer.
    expect(captured.resumeMessages).toEqual([]);
    expect(captured.slackUpdates).toEqual([]);
    expect((await getHitlForm("req-long"))?.status).toBe("awaiting");
    expect((await getAgentTaskByToken("tok-1"))?.status).toBe("awaiting-input");
  });

  it("goes through at exactly the limit, its `<turn>` included", async () => {
    // The off-by-one that would make the check useful-looking and wrong.
    await seedParkedRequest("req-exact");
    const captured = emptyCapture();
    stub(captured);

    const answer = "a".repeat(MAX_MESSAGE_TEXT_BYTES - WRAPPER_BYTES);
    const res = await send(freeformSubmission("req-exact", answer));

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
    expect(captured.resumeMessages).toHaveLength(1);
    const sent = partsText(captured.resumeMessages[0].parts);
    expect(turnBody(sent)).toBe(answer);
    expect(new TextEncoder().encode(sent).byteLength).toBe(
      MAX_MESSAGE_TEXT_BYTES
    );
    expect((await getHitlForm("req-exact"))?.status).toBe("answered");
  });
});

/**
 * The prompt once answered. It re-shows the question with the answer under it,
 * so a long question and a long answer together must still fit one message —
 * and the agent is sent the answer whole, however much of it Slack shows.
 */
describe("the answered state", () => {
  const longQuestion = Array.from(
    { length: 40 },
    (_, i) => `Paragraph ${i + 1}: ${"some context. ".repeat(8)}`
  ).join("\n\n");

  it("shows a long typed answer under a long question, cut to fit", async () => {
    await seedParkedRequest("req-essay", longQuestion);
    const captured = emptyCapture();
    stub(captured);

    const answer = "I never merge work in progress. ".repeat(400);
    await send(freeformSubmission("req-essay", answer));

    expect(turnBody(partsText(captured.resumeMessages[0].parts))).toBe(
      answer.trim()
    );
    expect(captured.slackUpdates).toHaveLength(1);
    const update = captured.slackUpdates[0];
    expect(isAnswered(update)).toBe(true);
    expect(update.get("text")?.length).toBeLessThanOrEqual(3_000);
    const text = blocksText(blocksOf(update));
    expect(text).toContain("Paragraph 40:");
    expect(text).toContain("the agent has the full answer");
  });

  it("falls back to an 'answered by' line when Slack refuses the answered state, logging why", async () => {
    await seedParkedRequest("req-refused-blocks");
    const captured = emptyCapture();
    const why =
      "[ERROR] failed to match all allowed schemas [json-pointer:/blocks/1]";
    let refused = false;
    stub(captured, {
      refuseUpdate: () => (refused ? undefined : ((refused = true), [why]))
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    await send(freeformSubmission("req-refused-blocks", "ship it"));

    expect(captured.slackUpdates).toHaveLength(2);
    const fallback = blocksOf(captured.slackUpdates[1]);
    expect(fallback).not.toContainEqual(
      expect.objectContaining({ type: "actions" })
    );
    expect(blocksText(fallback)).toContain("Answered by <@U1>");
    expect(errors).toHaveBeenCalledWith(
      "[hitl] failed to update answered prompt",
      expect.objectContaining({
        err: "Slack chat.update failed: invalid_blocks",
        slack: [why]
      })
    );
    errors.mockRestore();
  });
});

/**
 * A form of one question: answered in the same modal as a form of forty, from
 * the same one button. The message offers no option and no verdict of its own,
 * so that button is the only way in, and what it opens has to hold the question
 * and the inputs to answer it.
 */
describe("a form of one question", () => {
  const rollout = () =>
    choiceForm("req-one", "Which rollout?", [
      { id: "now", label: "Now" },
      { id: "later", label: "Later" }
    ]);

  /** A click on the prompt's only button, as Slack sends one. */
  function answerAction(request: HitlRequestData) {
    const blocks = requestBlocks(request, "U1");
    const elements = (
      blocks.find((b) => (b as { type?: string }).type === "actions") as {
        elements: { action_id: string; value: string }[];
      }
    ).elements;
    expect(elements).toHaveLength(1);
    return {
      type: "block_actions",
      user: { id: "U1" },
      trigger_id: "trig-1",
      channel: { id: "C1" },
      message: { ts: "1700.9", blocks },
      actions: [{ ...elements[0], type: "button" }]
    };
  }

  it.each([
    ["a pick", rollout, ["q0:choice", "q0:other"], "Which rollout?"],
    [
      "an approval",
      () => approvalForm("req-one"),
      ["q0:approval", "q0:other"],
      "Approve the plan?"
    ]
  ])(
    "opens %s in the modal, from the prompt's Answer button",
    async (_what, build, inputs, asks) => {
      const request = build();
      await seedParkedRequest("req-one", "", request);
      const captured = emptyCapture();
      stub(captured);

      const res = await send(answerAction(request));
      expect(res.status).toBe(200);

      expect(captured.views).toHaveLength(1);
      const view = captured.views![0]!;
      expect(view).toMatchObject({
        callback_id: FORM_CALLBACK_ID,
        private_metadata: JSON.stringify({ r: "req-one", p: 0, v: 2 })
      });
      // The question, and the inputs it is answered with, are in what opened.
      expect(blocksText(view.blocks)).toContain(asks);
      expect(
        (view.blocks as { type: string; block_id?: string }[])
          .filter((b) => b.type === "input")
          .map((b) => b.block_id)
      ).toEqual(inputs);
      // Opening it claims nothing: the prompt is still open for anyone.
      expect((await getHitlForm("req-one"))?.status).toBe("awaiting");
      expect(captured.resumeMessages).toEqual([]);
      expect(captured.slackUpdates).toEqual([]);
    }
  );

  it("sends the pick made in that modal, and leaves the prompt answered", async () => {
    await seedParkedRequest("req-one", "", rollout());
    const captured = emptyCapture();
    stub(captured);

    const res = await send({
      type: "view_submission",
      user: { id: "U1" },
      view: {
        callback_id: FORM_CALLBACK_ID,
        private_metadata: JSON.stringify({ r: "req-one", p: 0 }),
        state: {
          values: {
            "q0:choice": {
              value: { type: "radio_buttons", selected_option: { value: "1" } }
            },
            "q0:other": { value: { type: "plain_text_input", value: null } }
          }
        }
      }
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
    const resume = captured.resumeMessages[0]!;
    expect(resume.parts.map(dataOf).find((d) => d !== undefined)).toMatchObject(
      {
        requestId: "req-one",
        answers: { q1: { optionIds: ["later"] } }
      }
    );
    expect(turnBody(partsText(resume.parts))).toBe("Later");
    expect((await getHitlForm("req-one"))?.status).toBe("answered");
    expect(isAnswered(captured.slackUpdates.at(-1))).toBe(true);
  });

  it("round-trips an oversized request id through the posted button and modal", async () => {
    const requestId = "界".repeat(2_100);
    const request = { ...rollout(), requestId };
    await seedParkedRequest(requestId, "", request);
    const captured = emptyCapture();
    stub(captured);

    await adapter().askHuman(
      { channelId: "C1", replyThreadId: "1700.1" },
      {
        requestId,
        request,
        author: { displayName: "Agent", iconUrl: null },
        startedBy: "U1"
      }
    );
    const blocks = blocksOf(captured.slackReplies[0]);
    expect(messageViolations(blocks)).toEqual([]);
    const [button] = (
      blocks.find(
        (block) => (block as { type?: string }).type === "actions"
      ) as {
        elements: { action_id: string; value: string }[];
      }
    ).elements;
    const action = answerAction(request);
    await send({ ...action, actions: [{ ...button, type: "button" }] });
    const view = captured.views[0]!;
    expect(viewViolations(view)).toEqual([]);

    const submitted = pickSubmission(requestId, "reject");
    await send({
      ...submitted,
      view: { ...submitted.view, private_metadata: view.private_metadata }
    });
    expect(
      captured.resumeMessages[0]?.parts.map(dataOf).find(Boolean)
    ).toMatchObject({
      requestId,
      answers: { q1: { optionIds: ["later"] } }
    });
  });
});

/**
 * A form of several questions: answered in a modal opened from the prompt's
 * one button, and sent as one answer per question.
 */
describe("a form of several questions", () => {
  const form: HitlRequestData = {
    type: HITL_REQUEST_TYPE,
    requestId: "req-form",
    questions: [
      {
        kind: "choice",
        id: "db",
        prompt: "Which database?",
        header: "Database",
        options: [
          { id: "pg", label: "Postgres" },
          { id: "lite", label: "SQLite" }
        ]
      },
      { kind: "text", id: "name", prompt: "Name it?" }
    ]
  };

  function submission(values: Record<string, Record<string, unknown>>) {
    return {
      type: "view_submission",
      user: { id: "U1" },
      view: {
        callback_id: FORM_CALLBACK_ID,
        private_metadata: JSON.stringify({ r: "req-form", p: 0 }),
        state: { values }
      }
    };
  }

  it("opens the form from the prompt's Answer button", async () => {
    await seedParkedRequest("req-form", "", form);
    const captured = emptyCapture();
    stub(captured);
    const [answer] = (
      requestBlocks(form, "U1").find(
        (b) => (b as { type?: string }).type === "actions"
      ) as { elements: { action_id: string; value: string }[] }
    ).elements;

    await send({
      type: "block_actions",
      user: { id: "U1" },
      trigger_id: "trig-1",
      channel: { id: "C1" },
      message: { ts: "1700.9", blocks: requestBlocks(form, "U1") },
      actions: [{ ...answer, type: "button" }]
    });

    expect(captured.views).toHaveLength(1);
    expect(captured.views![0]).toMatchObject({
      callback_id: FORM_CALLBACK_ID,
      private_metadata: JSON.stringify({ r: "req-form", p: 0, v: 2 })
    });
  });

  it("sends one answer per question, keyed by its id", async () => {
    await seedParkedRequest("req-form", "", form);
    const captured = emptyCapture();
    stub(captured);

    const res = await send(
      submission({
        "q0:choice": {
          value: { type: "radio_buttons", selected_option: { value: "0" } }
        },
        "q0:other": { value: { type: "plain_text_input", value: null } },
        "q1:text": { value: { type: "plain_text_input", value: "forms" } }
      })
    );

    expect(res.status).toBe(200);
    const resume = captured.resumeMessages[0]!;
    expect(resume.parts.map(dataOf).find((d) => d !== undefined)).toMatchObject(
      {
        requestId: "req-form",
        answers: { db: { optionIds: ["pg"] }, name: { text: "forms" } }
      }
    );
    expect(turnBody(partsText(resume.parts))).toBe(
      "Database\nPostgres\n\nName it?\nforms"
    );
    expect((await getHitlForm("req-form"))?.status).toBe("answered");
  });

  it("keeps the modal open on a question left unanswered, claiming nothing", async () => {
    await seedParkedRequest("req-form", "", form);
    const captured = emptyCapture();
    stub(captured);

    const res = await send(
      submission({
        "q0:choice": {
          value: { type: "radio_buttons", selected_option: null }
        },
        "q0:other": { value: { type: "plain_text_input", value: "  " } },
        "q1:text": { value: { type: "plain_text_input", value: "forms" } }
      })
    );

    expect(await res.json()).toEqual({
      response_action: "errors",
      errors: { "q0:choice": expect.stringContaining("Pick an option") }
    });
    expect(captured.resumeMessages).toEqual([]);
    expect((await getHitlForm("req-form"))?.status).toBe("awaiting");
  });
});

/** A question that takes several picks: what Slack sends holds them as a list. */
describe("a question that takes several picks", () => {
  const form: HitlRequestData = {
    type: HITL_REQUEST_TYPE,
    requestId: "req-several",
    questions: [
      {
        kind: "choice",
        id: "work",
        prompt: "What should be built?",
        multiple: true,
        options: [
          { id: "manifest", label: "App manifest" },
          { id: "keys", label: "Both keys" },
          { id: "link", label: "Link them" }
        ]
      }
    ]
  };

  /** The form sent with the options at `picks` ticked, and `other` typed. */
  function ticked(picks: readonly string[], other: string | null = null) {
    return submission("req-several", {
      "q0:choice+": {
        value: {
          type: "checkboxes",
          selected_options: picks.map((value) => ({ value }))
        }
      },
      "q0:other": { value: { type: "plain_text_input", value: other } }
    });
  }

  it.each([
    ["every option ticked", ["0", "1", "2"], null],
    ["one option ticked", ["1"], null],
    ["options ticked and words typed", ["0", "2"], "keys later"]
  ])("sends %s", async (_, picks, other) => {
    await seedParkedRequest("req-several", "", form);
    const captured = emptyCapture();
    stub(captured);

    const res = await send(ticked(picks, other));

    expect(await res.text()).toBe("");
    const ids = ["manifest", "keys", "link"];
    expect(
      captured.resumeMessages[0]?.parts.map(dataOf).find(Boolean)
    ).toMatchObject({
      requestId: "req-several",
      answers: {
        work: {
          optionIds: picks.map((p) => ids[Number(p)]),
          ...(other ? { text: other } : {})
        }
      }
    });
    expect((await getHitlForm("req-several"))?.status).toBe("answered");
  });

  it("keeps the modal open with nothing ticked and nothing typed", async () => {
    await seedParkedRequest("req-several", "", form);
    const captured = emptyCapture();
    stub(captured);

    const res = await send(ticked([]));

    expect(await res.json()).toEqual({
      response_action: "errors",
      errors: { "q0:choice+": expect.stringContaining("Pick an option") }
    });
    expect((await getHitlForm("req-several"))?.status).toBe("awaiting");
  });
});

/**
 * A form past what one modal holds, answered page by page: each page is checked
 * and kept as the person goes, Back keeps what a page holds, and the last page
 * sends every answer at once — the one form the agent asked.
 */
describe("a form too long for one modal", () => {
  const form: HitlRequestData = {
    type: HITL_REQUEST_TYPE,
    requestId: "req-paged",
    questions: Array.from({ length: 40 }, (_, i) => ({
      kind: "choice" as const,
      id: `c${i}`,
      prompt: `Question ${i}?`,
      options: [
        { id: "a", label: "A" },
        { id: "b", label: "B" }
      ]
    }))
  };
  const { pages } = planForm(form);

  /** Each question at `positions` picked `pick`, as a modal's state holds it. */
  function picked(positions: readonly number[], pick: string | null = "0") {
    return Object.fromEntries(
      positions.flatMap((i) => [
        [
          `q${i}:choice`,
          {
            value: {
              type: "radio_buttons",
              selected_option: pick === null ? null : { value: pick }
            }
          }
        ],
        [`q${i}:other`, { value: { type: "plain_text_input", value: null } }]
      ])
    );
  }

  function submitPage(
    page: number,
    values: Record<string, unknown>,
    user = "U1"
  ) {
    return {
      type: "view_submission",
      user: { id: user },
      view: {
        id: "V1",
        callback_id: FORM_CALLBACK_ID,
        private_metadata: JSON.stringify({ r: "req-paged", p: page, v: 2 }),
        state: { values }
      }
    };
  }

  function openForm(user = "U1") {
    return {
      type: "block_actions",
      user: { id: user },
      trigger_id: "trig-1",
      channel: { id: "C1" },
      message: { ts: "1700.9", blocks: requestBlocks(form, "U1") },
      actions: [
        {
          action_id: OPEN_ACTION,
          value: JSON.stringify({ r: "req-paged" }),
          type: "button"
        }
      ]
    };
  }

  function back(from: number, values: Record<string, unknown>) {
    return {
      type: "block_actions",
      user: { id: "U1" },
      trigger_id: "trig-2",
      container: { type: "view", view_id: "V1" },
      view: {
        id: "V1",
        hash: "h-1",
        callback_id: FORM_CALLBACK_ID,
        private_metadata: JSON.stringify({ r: "req-paged", p: from, v: 2 }),
        state: { values }
      },
      actions: [
        {
          action_id: BACK_ACTION,
          value: JSON.stringify({ r: "req-paged", p: from - 1 }),
          type: "button"
        }
      ]
    };
  }

  /** What each input of a view holds, by block id. */
  function held(view: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(
      (view.blocks as Record<string, unknown>[])
        .filter((b) => b.type === "input")
        .map((b) => {
          const e = b.element as Record<string, unknown>;
          const one = e.initial_option as { value: string } | undefined;
          return [b.block_id, e.initial_value ?? one?.value];
        })
    );
  }

  it("is paged, Next keeping each page, and the last sending every answer at once", async () => {
    await seedParkedRequest("req-paged", "", form);
    const captured = emptyCapture();
    stub(captured);
    expect(pages.length).toBeGreaterThan(1);

    await send(openForm());
    expect(captured.views![0]).toMatchObject({
      title: { text: `Your answer · 1 of ${pages.length}` }
    });

    for (let p = 0; p < pages.length - 1; p++) {
      const res = await send(submitPage(p, picked(pages[p]!)));
      const body = (await res.json()) as {
        response_action: string;
        view: Record<string, unknown>;
      };
      expect(body.response_action).toBe("update");
      expect(body.view).toMatchObject({
        private_metadata: JSON.stringify({ r: "req-paged", p: p + 1, v: 2 })
      });
      expect(captured.resumeMessages).toEqual([]);
    }

    const last = pages.length - 1;
    const res = await send(submitPage(last, picked(pages[last]!, "1")));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
    const data = captured.resumeMessages[0]!.parts.map(dataOf).find(
      (d) => d !== undefined
    ) as { answers: Record<string, unknown> };
    expect(Object.keys(data.answers)).toEqual(form.questions.map((q) => q.id));
    expect(data.answers.c0).toEqual({ optionIds: ["a"] });
    expect(data.answers[`c${pages[last]![0]}`]).toEqual({ optionIds: ["b"] });
    expect((await getHitlForm("req-paged"))?.status).toBe("answered");
  });

  it("goes Back keeping what the page held, and shows each page again as answered", async () => {
    await seedParkedRequest("req-paged", "", form);
    const captured = emptyCapture();
    stub(captured);

    await send(submitPage(0, picked(pages[0]!, "1")));
    // Page 1 half done: its first question picked, the rest not yet.
    const [first, ...rest] = pages[1]!;
    await send(back(1, { ...picked([first!], "1"), ...picked(rest, null) }));

    expect(captured.viewUpdates).toHaveLength(1);
    const update = captured.viewUpdates![0]!;
    expect(update).toMatchObject({ viewId: "V1", hash: "h-1" });
    expect(held(update.view)[`q${pages[0]![0]}:choice`]).toBe("1");

    // Next again: page 1 comes back holding the pick made before Back.
    const res = await send(submitPage(0, picked(pages[0]!, "1")));
    const { view } = (await res.json()) as { view: Record<string, unknown> };
    expect(held(view)[`q${first}:choice`]).toBe("1");
    expect(held(view)[`q${rest[0]}:choice`]).toBeUndefined();
  });

  it("reopens where the person left it, and keeps each person's answers apart", async () => {
    await seedParkedRequest("req-paged", "", form);
    const captured = emptyCapture();
    stub(captured);

    await send(submitPage(0, picked(pages[0]!)));
    await send(openForm("U1"));
    await send(openForm("U2"));

    expect(
      captured.views!.map((v) => JSON.parse(v.private_metadata as string))
    ).toEqual([
      { r: "req-paged", p: 1, v: 2 },
      { r: "req-paged", p: 0, v: 2 }
    ]);
    expect(
      held(captured.views![1]!)[`q${pages[0]![0]}:choice`]
    ).toBeUndefined();
  });

  it("restores a large saved answer in both Back navigation and a reopened modal", async () => {
    const request: HitlRequestData = {
      ...form,
      questions: Array.from({ length: 8 }, (_, i) => ({
        kind: "text",
        id: `q${i}`,
        prompt: `Question ${i}? ${"長い説明。".repeat(3_800)}`
      }))
    };
    const text = '"'.repeat(47_800);
    await seedParkedRequest(request.requestId, "", request);
    await saveHitlDraft(request.requestId, "U1", {
      page: 1,
      layoutVersion: 2,
      answers: { q0: { text } }
    });
    const captured = emptyCapture();
    stub(captured);
    await send(openForm());
    await send(back(1, {}));
    await send(openForm());

    const backed = captured.viewUpdates![0]!.view;
    const reopened = captured.views[1]!;
    for (const view of [backed, reopened]) {
      expect(viewViolations(view)).toEqual([]);
      expect(held(view)["q0:text"]).toBe(text);
    }
  });

  it("keeps a legacy draft's page and sends typed text too large to prefill", async () => {
    const request: HitlRequestData = {
      type: HITL_REQUEST_TYPE,
      requestId: "legacy-draft",
      questions: [{ id: "q1", kind: "text", prompt: "What should I know?" }]
    };
    const text = '"'.repeat(128_000);
    await seedParkedRequest(request.requestId, "", request);
    await saveHitlDraft(request.requestId, "U1", {
      page: 0,
      answers: { q1: { text } }
    });
    const captured = emptyCapture();
    stub(captured);
    await send({
      ...openForm(),
      actions: [
        {
          action_id: OPEN_ACTION,
          type: "button",
          value: JSON.stringify({ r: request.requestId })
        }
      ]
    });
    const view = captured.views[0]!;
    expect(viewViolations(view)).toEqual([]);
    expect(view.private_metadata).toBe(
      JSON.stringify({ r: request.requestId, p: 0 })
    );

    const submitted = submission(request.requestId, {
      "q0:text:saved": { value: { type: "plain_text_input", value: null } }
    });
    await send(submitted);
    expect(
      captured.resumeMessages[0]?.parts.map(dataOf).find(Boolean)
    ).toMatchObject({
      requestId: request.requestId,
      answers: { q1: { text } }
    });
  });

  it("keeps a page open on a question left unanswered, and moves on from nothing", async () => {
    await seedParkedRequest("req-paged", "", form);
    const captured = emptyCapture();
    stub(captured);

    const [first, ...rest] = pages[0]!;
    const res = await send(
      submitPage(0, { ...picked([first!], null), ...picked(rest) })
    );
    expect(await res.json()).toEqual({
      response_action: "errors",
      errors: {
        [`q${first}:choice`]: expect.stringContaining("Pick an option")
      }
    });
    expect((await getHitlForm("req-paged"))?.draftsJson).toBeNull();
  });

  it("closes a page submitted after someone else answered, and says so", async () => {
    await seedParkedRequest("req-paged", "", form);
    const captured = emptyCapture();
    stub(captured);
    await cancelHitlFormsByToken("tok-1");

    const res = await send(submitPage(0, picked(pages[0]!)));
    expect(await res.text()).toBe("");
    expect(captured.slackEphemerals).toHaveLength(1);
    expect(captured.resumeMessages).toEqual([]);
  });
});
