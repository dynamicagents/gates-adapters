import {
  verifySlackRequest,
  parseSlackWebhookBody,
  SlackWebhookVerificationError
} from "@chat-adapter/slack/webhook";
import type {
  SlackBlockActionsPayload,
  SlackViewSubmissionPayload
} from "@chat-adapter/slack/webhook";
import { slackEnv } from "./env.js";
import { guardTeamId } from "./slack-webhook-handler.js";
import type { HitlAnswer } from "@dynamicagents/g2a-protocol";
import {
  getChannelName,
  getHitlForm,
  hitlDraftOf,
  saveHitlDraft,
  type HitlFormRow
} from "@dynamicagents/gates-core/storage";
import {
  answerHumanPrompt,
  answersText,
  type HitlRequest
} from "@dynamicagents/gates-core/hitl";
import type {
  HitlSubmission,
  TurnContext
} from "@dynamicagents/gates-core/dispatch";
import { formPages, formView, FORM_CALLBACK_ID } from "./hitl/render.js";
import {
  enteredAnswers,
  formAnswers,
  formErrors,
  readControl,
  readViewMeta
} from "./hitl/answer.js";
import {
  postEphemeral,
  openView,
  updateView,
  slackErrorFields
} from "./wrappers/slack.js";
import { isRecord } from "./util/json.js";
import { getSlackUserName } from "./db/models/users.js";

const OK = () => new Response("ok", { status: 200 });

/** Ephemeral notice text when a click lands on a prompt that is no longer open. */
function alreadyResolvedText(row: HitlFormRow): string {
  switch (row.status) {
    case "answered":
      return row.answeredBy
        ? `That was already answered by <@${row.answeredBy}>.`
        : "That was already answered.";
    case "expired":
      return "That prompt has expired.";
    case "canceled":
      return "That prompt is closed — its task has already ended.";
    default:
      return "That prompt is no longer open.";
  }
}

/** Longest answer label quoted back to its author; a typed answer can be long. */
const MAX_NOTE_LABEL_CHARS = 200;

/** Longest typed answers handed back to their author for pasting in again. */
const MAX_RETURNED_ANSWER_CHARS = 30_000;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * The `<turn>` an answer is sent in: whoever answered, where the question was
 * asked, and now. Resolved the way a message's author and channel are, each named
 * by its id when no name is saved for it.
 */
async function answerTurnContext(
  channelId: string,
  answeredBy: string
): Promise<TurnContext> {
  const [displayName, channelName] = await Promise.all([
    getSlackUserName(answeredBy),
    getChannelName(channelId)
  ]);
  return {
    author: { id: answeredBy, displayName },
    channel: channelName ?? channelId,
    at: new Date().toISOString()
  };
}

/**
 * Record a person's answers and resume the task. The first answer wins, through
 * core's atomic claim, and whoever lost is told so privately. The prompt keeps
 * its Answer button until core knows how the answer ended and asks the adapter to
 * show it (`updateHumanPrompt`).
 */
async function answerHitl(
  requestId: string,
  input: HitlSubmission
): Promise<void> {
  const outcome = await answerHumanPrompt(requestId, input);
  if (outcome.kind === "not-open" && outcome.form) {
    await tellClosed(outcome.form, input.answeredBy);
  }
  if (outcome.kind === "reopened") await offerAnswerAgain(outcome.form, input);
}

/**
 * Tell whoever answered that the prompt is open again, privately, with their
 * typed text so it is not lost.
 */
async function offerAnswerAgain(
  row: HitlFormRow,
  input: HitlSubmission
): Promise<void> {
  const failed = `didn't reach *${row.agentName}*, so the question is open again — please answer again.`;
  const typed = Object.values(input.answers).some((a) => a.text);
  const answer = answersText(row.requestJson, input.answers);
  try {
    await postEphemeral({
      channelId: row.channelId,
      userId: input.answeredBy,
      threadTs: row.replyThreadId,
      text: typed
        ? `⚠️ Your answer ${failed} What you wrote:\n${clip(answer, MAX_RETURNED_ANSWER_CHARS)}`
        : `⚠️ Your answer (*${clip(answer, MAX_NOTE_LABEL_CHARS)}*) ${failed}`
    });
  } catch (err) {
    console.error("[hitl] failed to tell the answerer to answer again", {
      requestId: row.requestId,
      err: err instanceof Error ? err.message : String(err)
    });
  }
}

/** A note to whoever clicked a prompt that is no longer open. */
async function tellClosed(row: HitlFormRow, userId: string): Promise<void> {
  await postEphemeral({
    channelId: row.channelId,
    userId,
    threadTs: row.replyThreadId,
    text: alreadyResolvedText(row)
  });
}

/** Handle a click on a prompt's controls: opening the form's modal, or Back. */
async function handleBlockActions(
  payload: SlackBlockActionsPayload
): Promise<void> {
  for (const action of payload.actions) {
    const control = readControl(action);
    if (!control) continue;
    const row = await getHitlForm(control.requestId);
    if (!row) continue;

    if (row.status !== "awaiting") {
      await tellClosed(row, payload.userId);
      continue;
    }

    if (control.kind === "back") {
      await goBack(row, payload, control.page);
      continue;
    }

    if (!payload.triggerId) continue;
    // The Answer button opens where this person left a paged form, with what
    // they had entered.
    const draft = hitlDraftOf(row, payload.userId);
    try {
      await openView(
        payload.triggerId,
        formView(row.requestJson, draft?.page, draft?.answers)
      );
    } catch (err) {
      console.error("[hitl] failed to open the form", {
        requestId: control.requestId,
        ...slackErrorFields(err)
      });
    }
  }
}

/** The ids of the questions at `positions`. */
function idsAt(request: HitlRequest, positions: readonly number[]): string[] {
  return positions.flatMap((i) => {
    const question = request.questions[i];
    return question ? [question.id] : [];
  });
}

/** `answers` with only the questions `ids` names, or all but them. */
function answersFor(
  answers: Record<string, HitlAnswer>,
  ids: readonly string[],
  keep: boolean
): Record<string, HitlAnswer> {
  const named = new Set(ids);
  return Object.fromEntries(
    Object.entries(answers).filter(([id]) => named.has(id) === keep)
  );
}

/**
 * Back, from a later page of a paged form: what the page being left holds is
 * kept, finished or not, and the earlier page shown holding what was entered.
 */
async function goBack(
  row: HitlFormRow,
  payload: SlackBlockActionsPayload,
  page: number
): Promise<void> {
  const view = payload.raw.view;
  if (!isRecord(view) || typeof view.id !== "string") return;
  const request = row.requestJson;
  const leaving = readViewMeta(
    typeof view.private_metadata === "string"
      ? view.private_metadata
      : undefined
  );
  const onPage = idsAt(request, formPages(request)[leaving?.p ?? -1] ?? []);
  const answers = {
    ...answersFor(
      hitlDraftOf(row, payload.userId)?.answers ?? {},
      onPage,
      false
    ),
    ...enteredAnswers(request, payload.values ?? [])
  };
  await saveHitlDraft(row.requestId, payload.userId, { page, answers });
  try {
    await updateView(
      view.id,
      formView(request, page, answers),
      typeof view.hash === "string" ? view.hash : undefined
    );
  } catch (err) {
    console.error("[hitl] failed to go back a page", {
      requestId: row.requestId,
      ...slackErrorFields(err)
    });
  }
}

/**
 * A submitted modal: a page of the form. Answered on the request path, while
 * Slack is still listening — refused here, a mistake keeps the modal open with
 * what was typed still in it, where refused by the agent after the claim the
 * question would be spent on an answer nobody holds.
 *
 * A page before a paged form's last is kept and the next one shown. The last
 * sends every page's answers at once, as the agent asked them: one form.
 */
async function submitForm(
  payload: SlackViewSubmissionPayload,
  ctx: ExecutionContext
): Promise<Response> {
  // An empty 200 tells Slack to close the modal.
  const close = () => new Response(null, { status: 200 });
  const meta = readViewMeta(payload.privateMetadata);
  const row = meta ? await getHitlForm(meta.r) : null;
  if (!meta || !row) return close();
  const userId = payload.userId;
  if (row.status !== "awaiting") {
    ctx.waitUntil(tellClosed(row, userId));
    return close();
  }
  const request = row.requestJson;
  const values = payload.values ?? [];
  // What the answers will be sent in: checked at this size, and sent in it.
  const turn = await answerTurnContext(row.channelId, userId);
  const send = (answers: Record<string, HitlAnswer>) => {
    ctx.waitUntil(
      answerHitl(row.requestId, { answers, answeredBy: userId, turn })
    );
    return close();
  };

  const pages = formPages(request);
  const page = pages[meta.p];
  if (!page) return close();
  const onPage = idsAt(request, page);
  const kept = hitlDraftOf(row, userId)?.answers ?? {};
  const errors = formErrors(
    request,
    values,
    turn,
    answersFor(kept, idsAt(request, pages.slice(0, meta.p).flat()), true)
  );
  if (errors) return Response.json({ response_action: "errors", errors });
  const entered = formAnswers(request, values);
  if (!entered) {
    // `formErrors` let it through, so the modal and the stored form disagree,
    // which a person cannot fix.
    console.error("[hitl] a submitted form answers nothing it asked", {
      requestId: row.requestId
    });
    return close();
  }
  const answers = { ...answersFor(kept, onPage, false), ...entered };
  const unanswered = (p: number[]) =>
    idsAt(request, p).some((id) => !Object.hasOwn(answers, id));
  // On the last page, back to the first page left unanswered, should one be.
  const next =
    meta.p + 1 < pages.length ? meta.p + 1 : pages.findIndex(unanswered);
  if (next === -1) {
    return send(
      Object.fromEntries(request.questions.map((q) => [q.id, answers[q.id]!]))
    );
  }
  if (!(await saveHitlDraft(row.requestId, userId, { page: next, answers }))) {
    ctx.waitUntil(
      getHitlForm(row.requestId).then((now) => now && tellClosed(now, userId))
    );
    return close();
  }
  return Response.json({
    response_action: "update",
    view: formView(request, next, answers)
  });
}

/**
 * Slack Interactivity ingress (Request URL → `/slack/interactivity`). Verifies
 * the signature and team anchor exactly like the events handler, then routes
 * HITL interactions. All work runs off-path in `ctx.waitUntil` so Slack gets its
 * ack inside the 3s budget; a `view_submission` is answered on the path — an
 * empty 200 to close the modal, its errors, or a paged form's next page. Non-HITL
 * interactive payloads are acked and ignored.
 */
export async function handleSlackInteractivity(
  request: Request,
  ctx: ExecutionContext
): Promise<Response> {
  let rawBody: string;
  try {
    rawBody = await verifySlackRequest(request, {
      signingSecret: slackEnv().SLACK_SIGNING_SECRET
    });
  } catch (err) {
    if (err instanceof SlackWebhookVerificationError) {
      return new Response("Invalid signature", { status: 401 });
    }
    throw err;
  }

  const payload = parseSlackWebhookBody(rawBody, { headers: request.headers });

  if (payload.kind === "block_actions") {
    const guard = await guardTeamId(payload.teamId);
    if (guard) return guard;
    ctx.waitUntil(handleBlockActions(payload));
    return OK();
  }

  if (
    payload.kind === "view_submission" &&
    payload.callbackId === FORM_CALLBACK_ID
  ) {
    const guard = await guardTeamId(payload.teamId);
    if (guard) return guard;
    return submitForm(payload, ctx);
  }

  // block_suggestion, view_closed, slash_command, etc. — acked and ignored.
  return OK();
}
