import type { WorkflowStep } from "cloudflare:workers";
import type {
  ClassifiedMessageParams,
  MessageWorkflowParams
} from "../types.js";
import { getSlackUserName } from "../db/models/users.js";
import { slackEnv } from "../env.js";
import {
  BuiltinUnavailableError,
  contextIdFor,
  dispatchToAgent,
  joinAgentTask,
  type DispatchAgentRef,
  type DispatchMetadata,
  type DispatchPayload,
  type DispatchResult,
  type JoinOutcome
} from "@dynamicagents/gates-core/dispatch";
import { InvalidEndpointError } from "@dynamicagents/gates-core/a2a";
import {
  getAgent,
  getAgentTaskByToken,
  getOpenAgentTaskInThread,
  STARTED_BY_PROCESS,
  type AgentTaskRow,
  type ContextScope
} from "@dynamicagents/gates-core/storage";
import { channel, gateOptions } from "@dynamicagents/gates-core/worker";
import { renderEditDiff } from "../util/text-diff.js";
import { addReaction, postReply } from "../wrappers/slack.js";
import { reactionInstanceId, STOP_REACTION } from "./reaction-helpers.js";

// Shown when a dispatch's retries are fully exhausted (persistently unreachable
// endpoint, TLS/DNS failure, persistent 5xx, accept timeout). Not transient by
// the time we get here, so the user should know rather than see silence.
export const AGENT_UNREACHABLE_BASE_TEXT =
  "This agent couldn't be reached after several attempts. It may be down or misconfigured, please contact the agent developer.";
const MAX_UNREACHABLE_ERROR_TEXT_LENGTH = 240;

function unreachableErrorText(error: string): string {
  const normalized = error.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  return normalized.length <= MAX_UNREACHABLE_ERROR_TEXT_LENGTH
    ? normalized
    : `${normalized.slice(0, MAX_UNREACHABLE_ERROR_TEXT_LENGTH - 3)}...`;
}

function agentUnreachableText(agentName: string, error: string): string {
  const base = agentName
    ? `${AGENT_UNREACHABLE_BASE_TEXT} (Agent: *${agentName}*.)`
    : AGENT_UNREACHABLE_BASE_TEXT;
  const reason = unreachableErrorText(error);
  return reason ? `${base} Last error: ${reason}` : base;
}

// One agent's resolved dispatch target (must be Rpc.Serializable).
export interface AgentPlan {
  agent: DispatchAgentRef;
  /**
   * The agent's `context_scope` as the handler read it, which decides the
   * `contextId` a task this message starts is given ({@link taskContextId}).
   * Not on {@link DispatchAgentRef}: nothing else that calls an agent builds a
   * context. Absent from a plan an instance cached before the field existed,
   * so a replay after the deploy still records its tasks.
   */
  contextScope?: ContextScope;
  text: string;
  /** Channel display name, resolved once in resolveMessage for the fan-out. */
  channelName: string | null;
  // No display name / icon here: the workflow only dispatches, it never posts an
  // agent's reply. Rendering identity is resolved at the delivery boundary
  // (`agentRenderIdentity`) from the agent row current when the reply lands.
  /**
   * Who wrote the message, for the `<turn>` wrapper. A frozen shape: it is
   * cached in the `resolve` step's output, so neither property is renamed.
   */
  user: { slackUserId: string; displayName: string | null };
}

// ---------------------------------------------------------------------------
// Pure steps — called by MessageWorkflow and exported for tests.
// ---------------------------------------------------------------------------

/**
 * Return the thread_ts to reply into, or null to post at channel level.
 * A real thread reply has a thread_ts that differs from the message's own ts.
 *
 * Takes the classifier params rather than the workflow's, so the webhook handler
 * can place a notice about an event in the same thread the event's replies land in
 * — before any target has been resolved for it.
 */
export function replyThreadTs(p: ClassifiedMessageParams): string | null {
  return p.threadTs && p.threadTs !== p.ts ? p.threadTs : null;
}

/**
 * Render the body fanned out to agents. Plain turns carry the user text; edits
 * and deletes become a feed turn describing the change so agents stay aware of
 * the evolving channel reality (A2A has no edit/delete primitive).
 *
 * Edits send only a compact diff (the agent already holds the prior message in
 * session), not both full bodies — see {@link renderEditDiff}.
 */
export function feedText(p: MessageWorkflowParams): string {
  if (p.editKind === "deleted") {
    return `[deleted a message (ts ${p.ts})] ${p.prevText ?? ""}`.trim();
  }
  if (p.editKind === "edited") {
    const diff = renderEditDiff(p.prevText ?? "", p.text);
    return `[edited a message (ts ${p.ts})] changed:\n${diff}`;
  }
  return p.text;
}

/**
 * Who to mention if a task from this turn later stops to ask a person something
 * — an approval to decide or words to answer — recorded on the task row at
 * dispatch (`AgentTaskRow.startedBy`).
 *
 * A plain turn was sent by somebody, so the work is theirs and so is the
 * question, and `p.userId` is that person: the classifier ignores a message
 * event without a user id, so it is always a real id from the signature-verified
 * envelope.
 *
 * A feed turn is nobody's: {@link feedText}'s edit and delete both carry the
 * *authored* message's user rather than the actor's (see `messageEditFromEvent`),
 * so on a delete it is whoever wrote the message, not whoever removed it.
 * Mentioning them would wake someone who did nothing, so such a turn records
 * {@link STARTED_BY_PROCESS} — the gate fed the turn in, and no sentinel is
 * ever rendered as a mention.
 */
export function startedBy(p: MessageWorkflowParams): string {
  return p.editKind ? STARTED_BY_PROCESS : p.userId;
}

/** Build dispatch plans from the targets resolved in the handler + their author. */
export async function resolveMessage(
  p: MessageWorkflowParams
): Promise<AgentPlan[]> {
  const targets = p.targets;
  if (targets.length === 0) return [];

  // `userId` is guaranteed by the classifier (message events without a sender
  // are ignored). A user the directory has no name for yet is named by id.
  const user = {
    slackUserId: p.userId,
    displayName: await getSlackUserName(p.userId)
  };
  return targets.map((t) => ({
    agent: {
      name: t.agent.name,
      kind: t.agent.kind,
      a2aEndpoint: t.agent.a2aEndpoint,
      tenantId: t.agent.tenantId
    },
    contextScope: t.agent.contextScope,
    text: feedText(p),
    channelName: t.channelName,
    user
  }));
}

/**
 * Dispatch one resolved plan to its agent over A2A. Every agent — remote or
 * built-in — accepts a Task (`{ kind: "accepted" }`) and delivers status
 * snapshots later through the authenticated callback.
 *
 * Retry policy. Three kinds of verdict are deterministic and must NOT be
 * retried: a rejected endpoint (`InvalidEndpointError`, caught here), a
 * built-in row on a gate that hosts none (`BuiltinUnavailableError`, caught
 * here), and a permanent A2A
 * protocol refusal, which `sendA2A*` already folds into a returned `error_reply`
 * rather than a throw — re-sending an identical request earns an identical
 * refusal, so retrying only delays a specific message behind a generic
 * "unreachable" one. Everything else (network blip, accept timeout, an agent's
 * own `INTERNAL_ERROR`) is thrown so the `dispatch` step retries — which is safe
 * because the dispatch id is deterministic (`buildDispatchId`), so a re-send
 * carries the same A2A `messageId` and push `token`; a conformant remote dedupes
 * on the `messageId` instead of appending the turn twice, giving at-least-once
 * delivery with exactly-once effect.
 */
export async function dispatchMessage(
  p: MessageWorkflowParams,
  plan: AgentPlan,
  token: string
): Promise<DispatchResult> {
  try {
    // The `contextId` goes out as `record-tasks` stored it on the task's row,
    // so the row and the agent agree on it by construction.
    const row = await getAgentTaskByToken(token);
    if (!row) {
      // `record-tasks` records none for a built-in nothing serves here.
      // Building its context again raises that error where it is handled as
      // this one agent's; anything else is a row that should exist.
      await taskContextId(p, plan);
      throw new Error(`BUG: no task row recorded for ${token}`);
    }
    return await dispatchToAgent(
      plan.agent,
      payloadFor(p, plan),
      row.contextId
    );
  } catch (err) {
    if (err instanceof InvalidEndpointError) {
      // Policy rejection — not transient, so don't let the step retry.
      console.warn("[message] agent endpoint rejected", {
        agent: plan.agent.name,
        err: err.message
      });
      return {
        kind: "error_reply",
        text: `The agent *${plan.agent.name}* could not be reached because its endpoint was rejected by the security policy: ${err.message}. Please contact the agent developer to resolve this.`
      };
    }
    if (err instanceof BuiltinUnavailableError) {
      // A deployment error, not a transient one: a retry cannot find built-ins
      // the channel does not declare.
      console.error("[message] built-in agent unavailable", {
        agent: plan.agent.name,
        err: err.message
      });
      return {
        kind: "error_reply",
        text: `The agent *${plan.agent.name}* could not be reached because this gate does not host it. Please contact the gate administrator.`
      };
    }
    throw err; // transient — retry is safe (deterministic dispatch id dedupes)
  }
}

/**
 * The thread a message belongs to: its thread, or its own `ts` when it is
 * top-level. A later message in the thread joins an open task by it, and a
 * `thread`-scoped agent's context is keyed on it.
 */
export function threadKeyOf(
  p: Pick<MessageWorkflowParams, "threadTs" | "ts">
): string {
  return p.threadTs || p.ts;
}

/**
 * How long a message waits for a task in its thread to finish being accepted:
 * past one dispatch attempt's accept timeout (`ACCEPT_TIMEOUT_MS` in
 * `@dynamicagents/gates-core/a2a`), with room to spare.
 */
const ACCEPT_WAIT_MS = 45_000;
const ACCEPT_POLL_MS = 500;

/**
 * The `contextId` a task this message starts for `plan`'s agent is given, from
 * the agent's scope. `record-tasks` stores it on the task's row, and from then
 * on the row is what decides it (see `AgentTaskRow.contextId`).
 */
export async function taskContextId(
  p: MessageWorkflowParams,
  plan: AgentPlan
): Promise<string> {
  // A plan cached by an instance that resolved before `contextScope` existed
  // has none; read the agent's scope now rather than fail the fan-out.
  const scope =
    plan.contextScope ??
    (await getAgent(plan.agent.name))?.contextScope ??
    gateOptions().defaultContextScope;
  return contextIdFor(plan.agent, scope, payloadFor(p, plan).ref);
}

/**
 * The open task each plan's agent already has in this message's thread, or
 * `null` where it has none: the message joins those, and starts a task only
 * for the rest. A task still waiting on its accept (no task id yet) is waited
 * for, bounded, so two quick messages do not start two tasks; one that never
 * gets its id in time is passed over.
 */
export async function openTasksFor(
  p: MessageWorkflowParams,
  plans: AgentPlan[]
): Promise<
  (Pick<AgentTaskRow, "token" | "taskId" | "eventId" | "contextId"> | null)[]
> {
  const threadKey = threadKeyOf(p);
  return Promise.all(
    plans.map(async (plan) => {
      const deadline = Date.now() + ACCEPT_WAIT_MS;
      for (;;) {
        const row = await getOpenAgentTaskInThread(
          plan.agent.name,
          p.channelId,
          threadKey
        );
        if (!row) return null;
        if (row.taskId) {
          return {
            token: row.token,
            taskId: row.taskId,
            eventId: row.eventId,
            contextId: row.contextId
          };
        }
        if (Date.now() >= deadline) return null;
        await scheduler.wait(ACCEPT_POLL_MS);
      }
    })
  );
}

/**
 * Send a message onto an agent's open task. An endpoint the policy now
 * rejects, like any refusal, starts a task instead, where the rejection is
 * said in the thread.
 */
export async function joinMessage(
  p: MessageWorkflowParams,
  plan: AgentPlan,
  // `contextId` is absent from a row an instance cached before it was read.
  row: Pick<AgentTaskRow, "token" | "taskId"> &
    Partial<Pick<AgentTaskRow, "contextId">>
): Promise<JoinOutcome> {
  // A row cached by an instance that routed before `contextId` was read has
  // none; the task's own row has it.
  const contextId =
    row.contextId ?? (await getAgentTaskByToken(row.token))?.contextId;
  if (!contextId) return "refused";
  try {
    return await joinAgentTask(
      plan.agent,
      { ...row, contextId },
      payloadFor(p, plan)
    );
  } catch (err) {
    if (err instanceof InvalidEndpointError) return "refused";
    throw err;
  }
}

/**
 * Put the 🛑 on the trigger message and start its ReactionWorkflow, for a
 * message that starts a task after the handler gave it neither: its join was
 * refused, or the task it would have joined closed in between. Both are
 * idempotent, so a delivery that races the handler's repeats nothing. The 🛑
 * is best-effort, as the handler's is; a workflow that would not start throws,
 * so the step tries again: without it the task has no deadline.
 */
export async function ensureStopReaction(
  p: MessageWorkflowParams
): Promise<void> {
  try {
    await addReaction(p.channelId, p.ts, STOP_REACTION);
  } catch (err) {
    console.warn("[message] could not add the stop reaction", {
      eventId: p.eventId,
      err: String(err)
    });
  }
  try {
    await slackEnv().REACTION_WORKFLOW.create({
      id: reactionInstanceId(p.eventId),
      params: { eventId: p.eventId, channelId: p.channelId, ts: p.ts }
    });
  } catch (err) {
    if (!/already exists/i.test(String(err))) throw err;
  }
}

/** What one plan's dispatch or join sends: the turn, where it goes, for whom. */
function payloadFor(
  p: MessageWorkflowParams,
  plan: AgentPlan
): DispatchPayload {
  // *Which* agent this is comes from `tenantId`, the same field the dispatcher
  // routes on; `kind` only says whether it is one of this Worker's own tenants,
  // and the tenants it may name are the built-ins the installed channel declares.
  let metadata: DispatchMetadata;
  const local = plan.agent.kind === "local";
  const builtins = channel().builtins?.agents ?? [];
  if (local && builtins.some(({ name }) => name === plan.agent.tenantId)) {
    metadata = { agentKind: "local", tenant: plan.agent.tenantId };
  } else {
    metadata = { agentKind: "remote", tenant: plan.agent.tenantId };
  }

  return {
    eventId: p.eventId,
    text: plan.text,
    ref: {
      channelId: p.channelId,
      threadKey: threadKeyOf(p),
      messageId: p.ts
    },
    channelName: plan.channelName,
    author: {
      id: plan.user.slackUserId,
      displayName: plan.user.displayName
    },
    metadata
  };
}

/**
 * Notice posted when a stop wasn't honored — for both `unsupported` and `error`.
 * The cause differs but the user-visible consequence is identical, and the
 * gate shouldn't leak transport detail into the thread.
 *
 * Says the reply is discarded rather than promising it will arrive: the row is
 * terminal from the moment the stop was issued, so a reply the agent still
 * produces never reaches this thread.
 */
export function cancelNotHonoredText(agentName: string): string {
  return `*Agent ${agentName}* couldn't be stopped mid-run. It may keep running, but its reply will be discarded.`;
}

/**
 * Result of running one agent's dispatch + reply within the fan-out. The task
 * catches every *expected* failure and reports it here (rather than rejecting)
 * so the workflow can react precisely instead of collapsing everything into a
 * single "dispatch failed" notice.
 *
 * - `accepted`      — the agent took the turn and will deliver its reply later;
 *                     the 🛑 must linger until its callback (or backstop) clears it.
 * - `done`          — handled fully now (sync reply posted, silence, or a policy
 *                     error notice posted); nothing is still working.
 * - `unreachable`   — the `dispatch` step itself exhausted retries; the user
 *                     should see `agentUnreachableText(...)`.
 * - `internal_error`— the agent responded but a later step (usually the Slack
 *                     post) exhausted retries; distinct from unreachable.
 */
export type TaskOutcome =
  | { kind: "accepted" }
  | { kind: "done" }
  | { kind: "unreachable"; error: string }
  | { kind: "internal_error"; error: string };

/**
 * Post the "agent unreachable" notice and dispatch-failed error handling the
 * workflow runs when a task returns `{ kind: "unreachable" }`.
 */
export async function handleUnreachable(
  step: WorkflowStep,
  p: MessageWorkflowParams,
  threadTs: string | null,
  agentName: string,
  error: string
): Promise<void> {
  console.error("[message] agent dispatch failed", {
    agent: agentName,
    error
  });
  try {
    await step.do(`dispatch-failed:${agentName}`, () =>
      postReply(
        p.channelId,
        threadTs,
        agentUnreachableText(agentName, error),
        null,
        null
      )
    );
  } catch (postErr) {
    console.error("[message] failed to post unreachable notice", {
      agent: agentName,
      error: postErr instanceof Error ? postErr.message : String(postErr)
    });
  }
}
