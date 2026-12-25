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
import { isOtherTeam } from "./classify.js";
import type { HitlAnswer } from "@dynamicagents/g2a-protocol";
import {
  answerHumanPrompt,
  answersFit,
  answersText,
  getHitlForm,
  getHitlFormByPlatformRef,
  hitlDraftOf,
  type HitlFormRow,
  type HitlRequest,
  type HitlSubmission,
  saveHitlDraft
} from "@dynamicagents/gates-core/hitl";
import { formPages, formView, FORM_CALLBACK_ID } from "./hitl/render.js";
import {
  blankErrors,
  enteredAnswers,
  formAnswers,
  readControl,
  readViewMeta,
  requestOf,
  restoreSavedInputs,
  tooLongError
} from "./hitl/answer.js";
import {
  postEphemeral,
  openView,
  updateView,
  slackErrorFields
} from "./wrappers/slack.js";
import { isRecord } from "./util/json.js";
import { authorOf } from "./turn.js";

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
    await tellClosed(outcome.form, input.author.id);
  }
  // `unsendable` was found on the request path, where it can still be put right.
  if (outcome.kind === "reopened" || outcome.kind === "unsendable") {
    await returnAnswer(
      outcome.form,
      input,
      "so the question is open again — please answer again."
    );
  }
  // The task ended while the answer was on its way, so nobody can answer again.
  if (outcome.kind === "answered" && outcome.resume === "undelivered") {
    await returnAnswer(outcome.form, input, "and its task has already ended.");
  }
}

/**
 * Give an answer that never reached its agent back to whoever wrote it, privately,
 * with their typed text so it is not lost. `outcome` says what that leaves them.
 */
async function returnAnswer(
  row: HitlFormRow,
  input: HitlSubmission,
  outcome: string
): Promise<void> {
  const failed = `didn't reach *${row.agentName}*, ${outcome}`;
  const typed = Object.values(input.answers).some((a) => a.text);
  const answer = answersText(row.requestJson, input.answers);
  try {
    await postEphemeral({
      channelId: row.channelId,
      userId: input.author.id,
      threadTs: row.replyThreadId,
      text: typed
        ? `⚠️ Your answer ${failed} What you wrote:\n${clip(answer, MAX_RETURNED_ANSWER_CHARS)}`
        : `⚠️ Your answer (*${clip(answer, MAX_NOTE_LABEL_CHARS)}*) ${failed}`
    });
  } catch (err) {
    console.error("[hitl] failed to give an answer back", {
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
    const row = await findPrompt(control);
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
    const layoutVersion = draft && draft.layoutVersion !== 2 ? 1 : 2;
    try {
      await openView(
        payload.triggerId,
        formView(row.requestJson, draft?.page, draft?.answers, layoutVersion)
      );
    } catch (err) {
      console.error("[hitl] failed to open the form", {
        requestId: row.requestId,
        ...slackErrorFields(err)
      });
    }
  }
}

function findPrompt(
  control: ReturnType<typeof requestOf>
): Promise<HitlFormRow | null> {
  return control.requestId !== undefined
    ? getHitlForm(control.requestId)
    : getHitlFormByPlatformRef(control.platformRef);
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
  const layoutVersion = leaving?.v ?? 1;
  const onPage = idsAt(
    request,
    formPages(request, layoutVersion)[leaving?.p ?? -1] ?? []
  );
  const kept = hitlDraftOf(row, payload.userId)?.answers ?? {};
  const answers = {
    ...answersFor(kept, onPage, false),
    ...enteredAnswers(
      request,
      restoreSavedInputs(request, payload.values ?? [], kept)
    )
  };
  await saveHitlDraft(row.requestId, payload.userId, {
    page,
    answers,
    layoutVersion
  });
  try {
    await updateView(
      view.id,
      formView(request, page, answers, layoutVersion),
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
  const row = meta ? await findPrompt(requestOf(meta)) : null;
  if (!meta || !row) return close();
  const userId = payload.userId;
  if (row.status !== "awaiting") {
    ctx.waitUntil(tellClosed(row, userId));
    return close();
  }
  const request = row.requestJson;
  const kept = hitlDraftOf(row, userId)?.answers ?? {};
  const values = restoreSavedInputs(request, payload.values ?? [], kept);
  const refuse = (errors: Record<string, string>) =>
    Response.json({ response_action: "errors", errors });

  const layoutVersion = meta.v ?? 1;
  const pages = formPages(request, layoutVersion);
  const page = pages[meta.p];
  if (!page) return close();
  const onPage = idsAt(request, page);
  const blank = blankErrors(values);
  if (blank) return refuse(blank);
  const entered = formAnswers(request, values);
  if (!entered) {
    // `blankErrors` let it through, so the modal and the stored form disagree,
    // which a person cannot fix.
    console.error("[hitl] a submitted form answers nothing it asked", {
      requestId: row.requestId
    });
    return close();
  }
  // Each page is held to what it brings the total to, so the pages after it, kept
  // from before it was gone back to, are left out until they are sent again.
  const earlier = idsAt(request, pages.slice(0, meta.p).flat());
  const soFar = { ...answersFor(kept, earlier, true), ...entered };
  const author = await authorOf(userId);
  if (!(await answersFit(row, { author, answers: soFar }))) {
    return refuse(tooLongError(values));
  }
  const answers = { ...answersFor(kept, onPage, false), ...entered };
  const unanswered = (p: number[]) =>
    idsAt(request, p).some((id) => !Object.hasOwn(answers, id));
  // On the last page, back to the first page left unanswered, should one be.
  const next =
    meta.p + 1 < pages.length ? meta.p + 1 : pages.findIndex(unanswered);
  if (next === -1) {
    const all = Object.fromEntries(
      request.questions.map((q) => [q.id, answers[q.id]!])
    );
    ctx.waitUntil(answerHitl(row.requestId, { author, answers: all }));
    return close();
  }
  if (
    !(await saveHitlDraft(row.requestId, userId, {
      page: next,
      answers,
      layoutVersion
    }))
  ) {
    ctx.waitUntil(
      getHitlForm(row.requestId).then((now) => now && tellClosed(now, userId))
    );
    return close();
  }
  return Response.json({
    response_action: "update",
    view: formView(request, next, answers, layoutVersion)
  });
}

/**
 * Slack Interactivity ingress (Request URL → `/slack/interactivity`). Verifies
 * the signature and the workspace exactly like the events handler, then routes
 * HITL interactions. All work runs off-path in `ctx.waitUntil` so Slack gets its
 * ack inside the 3s budget; a `view_submission` is answered on the path — an
 * empty 200 to close the modal, its errors, or a paged form's next page. Non-HITL
 * interactive payloads are acked and ignored.
 */
export async function handleSlackInteractivity(
  request: Request,
  ctx: ExecutionContext,
  teamId: string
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

  if ("teamId" in payload && isOtherTeam(payload.teamId, teamId)) {
    return new Response("Forbidden", { status: 403 });
  }

  if (payload.kind === "block_actions") {
    ctx.waitUntil(handleBlockActions(payload));
    return OK();
  }

  if (
    payload.kind === "view_submission" &&
    payload.callbackId === FORM_CALLBACK_ID
  ) {
    return submitForm(payload, ctx);
  }

  // block_suggestion, view_closed, slash_command, etc. — acked and ignored.
  return OK();
}
