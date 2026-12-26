import {
  HITL_APPROVE_OPTION_ID,
  HITL_REJECT_OPTION_ID,
  type HitlAnswer,
  type HitlOption,
  type HitlQuestion
} from "@dynamicagents/g2a-protocol";
import {
  answeredQuestions,
  type HitlRequest
} from "@dynamicagents/gates-core/hitl";
import { slackifyMarkdown } from "slackify-markdown";
import { sanitizeSlackText } from "../util/slack-text.js";
import { requestReference, type RequestReference } from "./reference.js";

/**
 * How a human-in-the-loop form looks in Slack: the questions, their options,
 * and the states the prompt moves through once answered or closed.
 *
 * Every string the agent or a person wrote fits Slack whole or is cut where the
 * reader can see it — never silently. A question cut at a block limit is a
 * question nobody was asked: one prompt lost every numbered question it held
 * that way, because they all started past the 3,000th character.
 *
 * Each thing is said once, where it is answered. Every form — one question or
 * forty, a pick, an approval or words — is answered in a modal with an input per
 * question, opened from one "Answer" button and paged when one modal cannot hold
 * them all (see {@link planForm}). The message holds only what the agent said
 * around the questions, or their headings where it said nothing (see
 * {@link glance}); the modal holds the questions themselves, with their options,
 * their links and their controls.
 *
 * A control holds at most 75 characters, so where an option has more to it than
 * one shows, its options are listed in full above the controls, which then carry
 * only their numbers.
 *
 * A form mentions whoever started the task, so it reaches the person who asked
 * for the work instead of waiting in a thread nobody is watching — naming the
 * decision where it asks for an approval, and asking for an answer where it asks
 * anything else (see {@link starterPing}). Anyone in the thread may still answer
 * it.
 */

/** Slack's cap on one section's text. */
const SECTION_TEXT = 3_000;

/**
 * The text one message's blocks may hold in all. Slack documents 50 blocks of
 * up to 3,000 each, yet refuses a message whose blocks hold about 13,000
 * (`msg_blocks_too_long`); this stays under that.
 */
const MESSAGE_TEXT = 12_000;

/** Slack's cap on a button's, or a radio or select option's, text. */
const CONTROL_TEXT = 75;

/**
 * Slack's caps on a radio group's or checkbox group's options, and on a select's:
 * in its list, or in each group its list is divided into.
 */
const GROUP_OPTIONS = 10;
const SELECT_OPTIONS = 100;

/** Slack's cap on a modal's blocks. */
const VIEW_BLOCKS = 100;

/** Slack's cap on a modal, 250 KB as JSON, less room for all but its blocks. */
const VIEW_BYTES = 240_000;

/** Leave room on stable pages for text and selections restored from a draft. */
const DRAFT_BYTES = 100_000;

/**
 * What one question may take of a modal, and the agent's words above the first:
 * their text, and the options a select offers. A page always holds one question,
 * so these keep the two under both of Slack's caps, whatever the script.
 */
const FORM_TEXT = 20_000;
const FORM_OPTIONS = 400;

/** The notification fallback sent as `text` beside the blocks. */
const FALLBACK_TEXT = 3_000;

const FENCE = "```";

/**
 * A Slack user id, and the one thing allowed inside a `<@…>` this file writes:
 * `U…` for a person, `W…` for an Enterprise Grid one, uppercase alphanumerics
 * after that. The shape is checked rather than the source trusted, because the id
 * is interpolated into a mention token where a `>` would close it early and leave
 * the rest as text — the same reason `saveHitlDraft` checks before interpolating
 * into a JSON path. Being this shape is also what separates a real starter from
 * the lowercase sentinel of a task nobody started, which must never be mentioned.
 */
const SLACK_USER_ID = /^[UW][A-Z0-9]+$/;

/** The `callback_id` of the modal a form is answered in. */
export const FORM_CALLBACK_ID = "hitl-form";

/** Action id of the prompt's Answer button. */
export const OPEN_ACTION = "hitl-open";

/** Action id of the Back button on a paged form's later pages. */
export const BACK_ACTION = "hitl-back";

/**
 * What a control's `value` carries: the request, and for Back the page it goes
 * to. A control is found by its value rather than its action id, which Slack caps
 * at 255 characters — less than an agent's request id may be.
 */
export type ControlValue = RequestReference & { p?: number; v?: 2 };

/**
 * What a modal's `private_metadata` carries: the request, and the page of the
 * form it shows.
 */
export type ViewMeta = RequestReference & { p: number; v?: 2 };

/**
 * The `block_id` of a question's input in the modal: its position, its kind,
 * and `+` when it takes several picks — everything checking a submission needs,
 * which has to happen before Slack's 3s run out, with no read in between.
 */
export function inputBlockId(index: number, question: HitlQuestion): string {
  const many = question.kind === "choice" && question.multiple === true;
  return `q${index}:${question.kind}${many ? "+" : ""}`;
}

/** The `block_id` of the words typed beside, or instead of, a question's picks. */
export function otherBlockId(index: number): string {
  return `q${index}:other`;
}

export interface SectionBlock {
  type: "section";
  text: { type: "mrkdwn"; text: string };
}

interface InputBlock {
  type: "input";
  block_id: string;
  label: ReturnType<typeof plain>;
  optional: boolean;
  hint?: ReturnType<typeof plain>;
  element: Record<string, unknown>;
}

type ViewBlock =
  | SectionBlock
  | InputBlock
  | { type: "actions"; block_id: string; elements: unknown[] };

function section(text: string): SectionBlock {
  return { type: "section", text: { type: "mrkdwn", text } };
}

function context(text: string): unknown {
  return { type: "context", elements: [{ type: "mrkdwn", text }] };
}

function plain(text: string): { type: "plain_text"; text: string } {
  return { type: "plain_text", text };
}

/** Agent Markdown as Slack mrkdwn, with channel-wide mentions defused. */
function toMrkdwn(markdown: string): string {
  let mrkdwn: string;
  try {
    mrkdwn = slackifyMarkdown(markdown).trim();
  } catch {
    mrkdwn = markdown;
  }
  // slackifyMarkdown passes `<!…>` through as raw HTML; see sanitizeSlackText.
  return sanitizeSlackText(mrkdwn);
}

/** Text shown as written: mrkdwn's three control characters escaped. */
function escapeMrkdwn(text: string): string {
  return sanitizeSlackText(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function isOpenFence(text: string): boolean {
  return (text.split(FENCE).length - 1) % 2 === 1;
}

/**
 * `text` cut to at most `max` with a mark, outside any link or mention it would
 * land in, and any code block it leaves open closed. Too little room for any of
 * the text leaves the mark alone, or nothing.
 */
export function clipMrkdwn(text: string, max: number): string {
  if (text.length <= max) return text;
  const at = max - `\n${FENCE}`.length - 1;
  if (at < 1) return max >= 1 ? "…" : "";
  const safe = outsideMarkup(text, at);
  const cut = `${text.slice(0, safe > 0 ? safe : at)}…`;
  return isOpenFence(cut) ? `${cut}\n${FENCE}` : cut;
}

/**
 * Where a cut at `at` may fall instead, so it breaks no markup: before a
 * `<…>` token it would land in — a link or a mention; Slack escapes a literal
 * `<` as `&lt;`, so an unescaped one opens a token — and before a ``` it would
 * land one or two characters into. `0` when the token starts the text, which
 * then cannot stay whole in any piece.
 */
function outsideMarkup(text: string, at: number): number {
  let cut = at;
  const open = text.lastIndexOf("<", cut - 1);
  if (open !== -1 && text.lastIndexOf(">", cut - 1) < open) cut = open;
  for (const k of [cut - 2, cut - 1]) {
    if (k >= 0 && text.startsWith(FENCE, k)) return k;
  }
  return cut;
}

/**
 * Split mrkdwn into pieces of at most `max` characters, at a paragraph break,
 * then a line break, then a space — never inside a link, a mention or a code
 * fence. A code block split across pieces is closed at the end of one and
 * reopened at the start of the next, so neither piece renders the rest of the
 * message as code.
 *
 * A link or mention longer than a whole piece cannot stay whole in any, so it
 * is cut like prose: the link stops working, and its text still reads.
 */
export function splitMrkdwn(text: string, max = SECTION_TEXT): string[] {
  const pieces: string[] = [];
  // Room to close a code block left open, and to reopen it in the next piece.
  const reserve = `\n${FENCE}`.length + `${FENCE}\n`.length;
  let rest = text;
  let reopen = false;
  while (rest.length > 0) {
    // The block the last piece closed ends right here: reopening it would
    // leave an empty one.
    if (reopen && rest.startsWith(FENCE)) {
      rest = rest.slice(FENCE.length).replace(/^\n/, "");
      reopen = false;
      continue;
    }
    const prefix = reopen ? `${FENCE}\n` : "";
    let piece: string;
    if (prefix.length + rest.length <= max - reserve) {
      piece = prefix + rest;
      rest = "";
    } else {
      const room = max - reserve - prefix.length;
      const floor = Math.floor(room / 2);
      let cut = rest.lastIndexOf("\n\n", room);
      let skip = 2;
      if (cut < floor) {
        cut = rest.lastIndexOf("\n", room);
        skip = 1;
      }
      if (cut < floor) {
        cut = rest.lastIndexOf(" ", room);
        skip = 1;
      }
      if (cut < floor) {
        cut = room;
        skip = 0;
      }
      const safe = outsideMarkup(rest, cut);
      if (safe > 0 && safe !== cut) {
        cut = safe;
        skip = 0;
      }
      piece = prefix + rest.slice(0, cut);
      rest = rest.slice(cut + skip);
    }
    reopen = isOpenFence(piece);
    pieces.push(reopen ? `${piece}\n${FENCE}` : piece);
  }
  return pieces;
}

/**
 * mrkdwn holding at most `budget` characters. Past it the text is cut and
 * `cutNote` says so, in the text itself.
 */
function fitMrkdwn(mrkdwn: string, budget: number, cutNote: string): string {
  if (mrkdwn.length <= budget) return mrkdwn;
  const note = `\n\n_${cutNote}_`;
  return `${clipMrkdwn(mrkdwn, Math.max(0, budget - note.length))}${note}`;
}

/** {@link fitMrkdwn}, as sections. */
function sections(
  mrkdwn: string,
  budget: number,
  cutNote: string
): SectionBlock[] {
  return splitMrkdwn(fitMrkdwn(mrkdwn, budget, cutNote)).map(section);
}

const CUT_PROMPT = "Cut here to fit Slack; the rest opens with the questions.";
const CUT_FORM = "Cut here to fit Slack; ask the agent for the rest.";

/** The longest a question's words run where the message names it in a line. */
const GLANCE = 150;
const CUT_ANSWER = "Cut here to fit Slack; the agent has the full answer.";

/** An option's sample: as a code block, the nearest Slack has to a preview. */
function exampleMrkdwn(example: string): string {
  return example.includes(FENCE)
    ? toMrkdwn(example)
    : `${FENCE}\n${escapeMrkdwn(example)}\n${FENCE}`;
}

/** An option's description, and its example as a code block. */
function optionDetail(o: HitlOption): string {
  return [
    o.description ? toMrkdwn(o.description) : "",
    o.example ? exampleMrkdwn(o.example) : ""
  ]
    .filter(Boolean)
    .join("\n");
}

function optionList(options: readonly HitlOption[]): string {
  return options
    .map((o, j) => {
      const head = `*${j + 1}.* ${toMrkdwn(o.label)}`;
      const shown = optionDetail(o);
      return shown ? `${head}\n${shown}` : head;
    })
    .join("\n\n");
}

/**
 * A link a person can open, only an https one, reading as what it asks of
 * them rather than as itself: an agent's link carries a token too long to read.
 * An approval is asked of a document.
 */
function artifactLink(url: string): string {
  return /^https:\/\/[^\s<>|]+$/.test(url)
    ? `:page_facing_up: <${url}|Review Document>`
    : escapeMrkdwn(url);
}

/**
 * Whether a question's options are listed in full above its controls: when a
 * control cannot carry one whole — a longer label, a description, an example.
 * Otherwise the controls carry the labels alone.
 */
function listsOptions(question: HitlQuestion): boolean {
  return (
    question.kind === "choice" &&
    question.options.some(
      (o) =>
        o.label.length > CONTROL_TEXT ||
        Boolean(o.description) ||
        Boolean(o.example)
    )
  );
}

/**
 * A question as it reads: its header over its words. Not numbered — the
 * numbers are its options'. Its text is held to `budget`, and what an approval is
 * about is linked under it all the same.
 */
function questionMrkdwn(
  question: HitlQuestion,
  withOptions: boolean,
  budget = Infinity
): string {
  const prompt = toMrkdwn(question.prompt);
  const head = question.header
    ? `*${toMrkdwn(question.header)}*\n${prompt}`
    : prompt;
  const text =
    question.kind === "choice" && withOptions
      ? `${head}\n\n${optionList(question.options)}`
      : head;
  const shown = fitMrkdwn(text, budget, CUT_FORM);
  return question.kind === "approval"
    ? `${shown}\n\n${artifactLink(question.artifact.url)}`
    : shown;
}

/**
 * The questions named in a line each, for a form whose agent said nothing
 * around them: the message then still says what is being asked. One question is
 * not a list, so it is named without a bullet to mark one.
 */
function glance(request: HitlRequest): string {
  const named = request.questions.map((q) =>
    q.header
      ? `*${toMrkdwn(q.header)}*`
      : clipMrkdwn(toMrkdwn(q.prompt.split("\n")[0] ?? ""), GLANCE)
  );
  return named.length === 1
    ? named.join("")
    : named.map((line) => `• ${line}`).join("\n");
}

/** Whether the agent's words run past the message, so the modal opens with them. */
function promptCut(request: HitlRequest): boolean {
  return (
    request.prompt !== undefined &&
    toMrkdwn(request.prompt).length > MESSAGE_TEXT
  );
}

/**
 * What the message says above its one control: the agent's words, or the
 * questions named in a line each where it wrote none. Never the questions
 * themselves, their options or their links — those are the modal's, which is
 * where they are answered, and a reader asked them twice reads them twice.
 */
function messageText(request: HitlRequest): string {
  return request.prompt ? toMrkdwn(request.prompt) : glance(request);
}

function button(
  text: string,
  actionId: string,
  value: ControlValue,
  style?: "primary" | "danger"
): unknown {
  return {
    type: "button",
    action_id: actionId,
    text: plain(clip(text, CONTROL_TEXT)),
    value: JSON.stringify(value),
    ...(style ? { style } : {})
  };
}

/**
 * The prompt's one control, whatever the form holds: one question or forty, a
 * pick, an approval or words are all answered in the modal it opens. A button
 * per option would save a click, but a button carries an option's label alone,
 * never its description, its sample, or the artifact an approval is about.
 */
function controlBlocks(request: HitlRequest): unknown[] {
  return [
    {
      type: "actions",
      block_id: "hitl-controls",
      elements: [
        button(
          "Answer",
          OPEN_ACTION,
          requestReference(request.requestId),
          "primary"
        )
      ]
    }
  ];
}

/**
 * What the form needs of the person it names, as the sentence that follows the
 * mention in {@link starterPing} — or nothing, when the form holds no question
 * anybody has to answer.
 *
 * An approval anywhere in the form decides the wording: it is the one thing the
 * agent cannot settle on its own, and saying so is what tells the reader a
 * decision is wanted of them and not an answer. Anything else is an ask — a
 * pick, or words — which asks for the answer and claims no decision. An ask
 * stalls the task just as hard: the agent is idle until somebody answers, so it
 * is worth the same notification.
 *
 * The kinds are named here rather than taken as "any question at all", so a kind
 * added to the protocol later has to be listed before it wakes anybody. Whether
 * a new shape is worth a notification is a decision, not a default.
 */
function pingNeed(request: HitlRequest): string | undefined {
  const kinds = request.questions.map((q) => q.kind);
  if (kinds.includes("approval")) return "this needs your approval.";
  if (kinds.some((k) => k === "choice" || k === "text")) {
    return "this needs your answer.";
  }
  return undefined;
}

/**
 * The line that puts an open prompt in front of the person who started the task:
 * a mention of them, which is what Slack notifies on, and what the form needs of
 * them (see {@link pingNeed}).
 *
 * Only the open prompt carries it. {@link resolvedBlocks} and
 * {@link answeredBlocks} take no starter, so a prompt that is over — expired,
 * closed, or answered — never notifies anybody a second time about a question
 * there is nothing left to do about.
 *
 * `startedBy` is the Slack user id of whoever sent the message that woke the
 * agent, carried on the task row (`AgentTaskRow.startedBy`) since dispatch. It
 * is deliberately not read from the form: every string in there is the agent's,
 * so a form that named its own mention would let the agent decide who this line
 * wakes. (An agent can still mention people in its own prose — `<@U…>` survives
 * `sanitizeSlackText` by design — but then it is the agent's words saying so,
 * not the gate's.)
 *
 * A task nobody started says so with `STARTED_BY_PROCESS`, which fails
 * {@link SLACK_USER_ID}, so its prompt carries no mention.
 */
function starterPing(
  request: HitlRequest,
  startedBy: string
): string | undefined {
  const need = pingNeed(request);
  return need && SLACK_USER_ID.test(startedBy)
    ? `<@${startedBy}> — ${need}`
    : undefined;
}

/**
 * The open prompt: who it is for and what it needs of them, what
 * {@link messageText} says, then the controls.
 *
 * The mention is a block of its own rather than part of the message's text, so
 * the agent's words keep the whole {@link MESSAGE_TEXT} budget they had and a
 * form that only just fit is not cut to make room for it.
 */
export function requestBlocks(
  request: HitlRequest,
  startedBy: string
): unknown[] {
  const ping = starterPing(request, startedBy);
  return [
    ...(ping ? [section(ping)] : []),
    ...sections(messageText(request), MESSAGE_TEXT, CUT_PROMPT),
    ...controlBlocks(request)
  ];
}

/** A prompt closed without an answer — expired, or its task over — under `note`. */
export function resolvedBlocks(request: HitlRequest, note: string): unknown[] {
  return [
    ...sections(messageText(request), MESSAGE_TEXT, CUT_PROMPT),
    context(note)
  ];
}

/**
 * The answered prompt: each question as it was asked, its answer under it, in
 * what room the message has — the preamble giving way first. A long typed
 * answer is cut here only — the agent was sent all of it.
 */
export function answeredBlocks(input: {
  request: HitlRequest;
  answers: Record<string, HitlAnswer>;
  answeredBy: string;
}): unknown[] {
  const { request } = input;
  const byId = new Map(
    answeredQuestions(request, input.answers).map((a) => [a.question.id, a])
  );
  const body = request.questions.map((q) => {
    const answer = byId.get(q.id);
    const picked = (answer?.picked ?? []).map((p) => `*${toMrkdwn(p)}*`);
    const words = [picked.join(", "), answer?.text && escapeMrkdwn(answer.text)]
      .filter(Boolean)
      .join("\n");
    return `${questionMrkdwn(q, false)}\n:white_check_mark: ${words}`;
  });
  // The answers before the preamble: it is shortened into what they leave.
  const answered = body.join("\n\n");
  const preamble = request.prompt
    ? clipMrkdwn(
        toMrkdwn(request.prompt),
        Math.max(1, MESSAGE_TEXT - answered.length - "\n\n".length)
      )
    : "";
  const text = [preamble, answered].filter(Boolean).join("\n\n");
  return [
    ...sections(text, MESSAGE_TEXT, CUT_ANSWER),
    context(`Answered by <@${input.answeredBy}>`)
  ];
}

/** What the prompt says when even {@link answeredBlocks} could not be shown. */
export function answeredFallbackBlocks(answeredBy: string): unknown[] {
  return [section(`:white_check_mark: Answered by <@${answeredBy}>.`)];
}

/**
 * An option as its control shows it: the label, numbered when the options are
 * listed above — whose descriptions are there, not repeated under each control.
 */
function choiceOption(
  option: HitlOption,
  index: number,
  numbered: boolean
): unknown {
  return {
    text: plain(
      clip(
        numbered ? `${index + 1}. ${option.label}` : option.label,
        CONTROL_TEXT
      )
    ),
    value: String(index)
  };
}

/** A select's options, in groups when they are more than one list may hold. */
function selectOptions(
  options: unknown[]
): { options: unknown[] } | { option_groups: unknown[] } {
  if (options.length <= SELECT_OPTIONS) return { options };
  const groups: unknown[] = [];
  for (let at = 0; at < options.length; at += SELECT_OPTIONS) {
    const group = options.slice(at, at + SELECT_OPTIONS);
    groups.push({
      label: plain(`${at + 1}–${at + group.length}`),
      options: group
    });
  }
  return { option_groups: groups };
}

/** Words already entered, put back in an input. */
function initialText(text: string | undefined): { initial_value?: string } {
  return text ? { initial_value: text } : {};
}

/**
 * The element a question is answered with — a group for a few options, a select
 * for more — holding `answer` when the person has already given one.
 */
function inputElement(
  question: HitlQuestion,
  answer?: HitlAnswer
): Record<string, unknown> {
  const picked = (value: string) => answer?.optionIds?.includes(value) ?? false;
  switch (question.kind) {
    case "text":
      return {
        type: "plain_text_input",
        action_id: "value",
        multiline: true,
        // No `max_length`: answers past 3,000 characters reach the agent
        // without one, and setting it would cap them there.
        ...initialText(answer?.text)
      };
    case "approval": {
      const options = [
        { text: plain("Approve"), value: HITL_APPROVE_OPTION_ID },
        { text: plain("Reject"), value: HITL_REJECT_OPTION_ID }
      ];
      const initial = options.find((o) => picked(o.value));
      return {
        type: "radio_buttons",
        action_id: "value",
        options,
        ...(initial ? { initial_option: initial } : {})
      };
    }
    case "choice": {
      const few = question.options.length <= GROUP_OPTIONS;
      const numbered = listsOptions(question);
      const options = question.options
        .slice(0, FORM_OPTIONS)
        .map((o, j) => choiceOption(o, j, numbered));
      const offered = selectOptions(options);
      const initial = options.filter((_, j) => picked(question.options[j]!.id));
      if (question.multiple) {
        return {
          type: few ? "checkboxes" : "multi_static_select",
          action_id: "value",
          ...offered,
          ...(initial.length > 0 ? { initial_options: initial } : {})
        };
      }
      return {
        type: few ? "radio_buttons" : "static_select",
        action_id: "value",
        ...offered,
        ...(initial[0] ? { initial_option: initial[0] } : {})
      };
    }
  }
}

function textInput(
  blockId: string,
  label: string,
  optional: boolean,
  initial?: string
): InputBlock {
  return {
    type: "input",
    block_id: blockId,
    label: plain(label),
    optional,
    element: {
      type: "plain_text_input",
      action_id: "value",
      multiline: true,
      ...initialText(initial)
    }
  };
}

/** The agent's words above the first question, where the message had to cut them. */
function preambleBlocks(request: HitlRequest): SectionBlock[] {
  return request.prompt && promptCut(request)
    ? sections(toMrkdwn(request.prompt), FORM_TEXT, CUT_FORM)
    : [];
}

/** What an input is labelled: what to do with it — the question is right above. */
function inputLabel(question: HitlQuestion): string {
  switch (question.kind) {
    case "choice":
      return question.multiple ? "Pick any" : "Pick one";
    case "approval":
      return "Approve or reject";
    case "text":
      return "Your answer";
  }
}

/** What to do about the options a select has no room for, when there are any. */
function optionsHint(question: HitlQuestion): {
  hint?: ReturnType<typeof plain>;
} {
  if (question.kind !== "choice") return {};
  const { length } = question.options;
  return length > FORM_OPTIONS
    ? {
        hint: plain(
          `Slack has room for the first ${FORM_OPTIONS} of ${length} options. ` +
            "To pick another, type it under Other."
        )
      }
    : {};
}

/**
 * One question in the modal, with its inputs holding `answer` if given: whole, but
 * for one longer than a modal can hold (see {@link FORM_TEXT}).
 */
function questionBlocks(
  question: HitlQuestion,
  index: number,
  answer?: HitlAnswer
): ViewBlock[] {
  const blocks: ViewBlock[] = [
    ...splitMrkdwn(
      questionMrkdwn(question, listsOptions(question), FORM_TEXT)
    ).map(section),
    {
      type: "input",
      block_id: inputBlockId(index, question),
      label: plain(inputLabel(question)),
      // A pick may be left for an answer typed in Other instead; a text
      // question has only its words, which Slack then requires.
      optional: question.kind !== "text",
      ...optionsHint(question),
      element: inputElement(question, answer)
    }
  ];
  // Words typed here are the answer an option did not offer, so this is the
  // option an agent never lists: see `ask_user`'s options in core.
  if (question.kind === "choice") {
    blocks.push(textInput(otherBlockId(index), "Other", true, answer?.text));
  }
  if (question.kind === "approval") {
    blocks.push(textInput(otherBlockId(index), "Comment", true, answer?.text));
  }
  return blocks;
}

/** What blocks take of a modal's two caps. */
interface Size {
  blocks: number;
  bytes: number;
}

const encoder = new TextEncoder();

function sizeOf(blocks: unknown[]): Size {
  return {
    blocks: blocks.length,
    bytes: encoder.encode(JSON.stringify(blocks)).byteLength
  };
}

/** Keep oversized values in the stored draft so they can still be sent. */
function fitSavedAnswers(blocks: ViewBlock[]): ViewBlock[] {
  if (sizeOf(blocks).bytes <= VIEW_BYTES) return blocks;

  const fitted = blocks.map((block): ViewBlock => {
    if (block.type !== "input") return block;
    const {
      initial_value: text,
      initial_option: pick,
      initial_options: picks,
      ...element
    } = block.element;
    if (text === undefined && pick === undefined && picks === undefined) {
      return block;
    }
    const keep = "Leave this field blank to keep its saved answer.";
    return {
      ...block,
      block_id: `${block.block_id}:saved`,
      optional: true,
      hint: plain([block.hint?.text, keep].filter(Boolean).join(" ")),
      element
    };
  });

  let bytes = sizeOf(fitted).bytes;
  for (const [index, original] of blocks.entries()) {
    const fallback = fitted[index]!;
    if (fallback === original) continue;
    const restoredBytes =
      bytes + sizeOf([original]).bytes - sizeOf([fallback]).bytes;
    if (restoredBytes <= VIEW_BYTES) {
      fitted[index] = original;
      bytes = restoredBytes;
    }
  }
  return fitted;
}

function sum(a: Size, b: Size): Size {
  return { blocks: a.blocks + b.blocks, bytes: a.bytes + b.bytes };
}

interface FormLayout {
  pages: number[][];
  version: 1 | 2;
  preamble: ViewBlock[];
}

/**
 * The form's pages, as the positions of the questions on each. One page when the
 * whole form fits a modal. Past that, each page holds as many questions as fit,
 * whole and in order — the agent's words on the first, when the message could
 * not hold them all, and room for Back on every one — and the gate keeps each
 * person's answers between pages until they send them all at once (see
 * `saveHitlDraft` in `@dynamicagents/gates-core/hitl`).
 */
export function planForm(request: HitlRequest, version: 1 | 2 = 2): FormLayout {
  const sizes = request.questions.map((q, i) => sizeOf(questionBlocks(q, i)));
  const preamble = preambleBlocks(request);
  const preambleSize = sizeOf(preamble);
  const budget = version === 2 ? VIEW_BYTES - DRAFT_BYTES : VIEW_BYTES;
  const fits = (size: Size, blocks: number) =>
    size.blocks <= blocks && size.bytes <= budget;
  if (fits(sizes.reduce(sum, preambleSize), VIEW_BLOCKS)) {
    return { pages: [request.questions.map((_, i) => i)], version, preamble };
  }
  const room = VIEW_BLOCKS - 1;
  const pages: number[][] = [[]];
  let used = preambleSize;
  sizes.forEach((size, i) => {
    const page = pages[pages.length - 1]!;
    if (page.length > 0 && !fits(sum(used, size), room)) {
      pages.push([i]);
      used = size;
    } else {
      page.push(i);
      used = sum(used, size);
    }
  });
  return { pages, version, preamble };
}

function backBlock(requestId: string, page: number): ViewBlock {
  return {
    type: "actions",
    block_id: "hitl-back",
    elements: [
      button("← Back", BACK_ACTION, { ...requestReference(requestId), p: page })
    ]
  };
}

/**
 * A page of the modal a form is answered in: each of its questions whole, with
 * an input of its own holding what `answers` has for it. A form of one page is
 * sent from it; a longer one goes Next page by page, and is sent from its last.
 */
export function formView(
  request: HitlRequest,
  page = 0,
  answers: Record<string, HitlAnswer> = {},
  layoutVersion: 1 | 2 = 2
): Record<string, unknown> {
  return formViewForLayout(
    request,
    planForm(request, layoutVersion),
    page,
    answers
  );
}

/** Render using the layout that chose the destination page. */
export function formViewForLayout(
  request: HitlRequest,
  { pages, version, preamble }: FormLayout,
  page: number,
  answers: Record<string, HitlAnswer>
): Record<string, unknown> {
  const at = Math.min(Math.max(page, 0), pages.length - 1);
  const meta: ViewMeta = {
    ...requestReference(request.requestId),
    p: at,
    ...(version === 2 ? { v: version } : {})
  };
  const blocks = fitSavedAnswers([
    // The message holds the agent's words — unless they ran past it.
    ...(at === 0 ? preamble : []),
    ...pages[at]!.flatMap((i) => {
      const question = request.questions[i]!;
      const answer = Object.hasOwn(answers, question.id)
        ? answers[question.id]
        : undefined;
      return questionBlocks(question, i, answer);
    }),
    ...(at > 0 ? [backBlock(request.requestId, at - 1)] : [])
  ]);
  return {
    type: "modal",
    callback_id: FORM_CALLBACK_ID,
    private_metadata: JSON.stringify(meta),
    title: plain(
      pages.length > 1
        ? `Your answer · ${at + 1} of ${pages.length}`
        : "Your answer"
    ),
    submit: plain(at === pages.length - 1 ? "Send" : "Next"),
    close: plain("Cancel"),
    blocks
  };
}

/** `text` for a Block Kit message: the notification fallback, cut to stay accepted. */
export function fallbackText(text: string): string {
  return clip(text, FALLBACK_TEXT);
}

/**
 * The form in a line or two, for a notification. The starter's mention leads it,
 * because this text is the fallback Slack falls back *to* — on a surface that
 * does not render the blocks, it is all there is — and leading it is what keeps
 * the mention out of the cut when a long form runs past {@link FALLBACK_TEXT}.
 */
export function requestFallbackText(
  request: HitlRequest,
  startedBy: string
): string {
  return fallbackText(
    [
      starterPing(request, startedBy),
      request.prompt,
      ...request.questions.map((q) => q.prompt)
    ]
      .filter(Boolean)
      .join("\n\n")
  );
}
