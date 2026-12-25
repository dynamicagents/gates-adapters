import type { SlackViewStateValue } from "@chat-adapter/slack/webhook";
import {
  HITL_APPROVE_OPTION_ID,
  HITL_REJECT_OPTION_ID,
  type HitlAnswer
} from "@dynamicagents/g2a-protocol";
import type { HitlRequest } from "@dynamicagents/gates-core/hitl";
import { isRecord } from "../util/json.js";
import type { RequestReference } from "./reference.js";
import {
  BACK_ACTION,
  OPEN_ACTION,
  type ControlValue,
  type ViewMeta
} from "./render.js";

/**
 * Reading a person's answers back out of Slack: a click on one of the prompt's
 * controls, or a submitted modal. The ids these read are the ones
 * `./render.ts` writes.
 */

type ControlRequest =
  | { requestId: string; platformRef?: never }
  | { platformRef: string; requestId?: never };

type ControlAction =
  /** Open the form's modal. */
  | { kind: "open" }
  /** Go back to `page` of a paged form, from the modal showing a later one. */
  | { kind: "back"; page: number };

/** What a click on one of the prompt's controls asks for. */
export type Control = ControlAction & ControlRequest;

function controlValue(value: string | undefined): ControlValue | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!isRecord(parsed)) return null;
    const page = typeof parsed.p === "number" ? { p: parsed.p } : {};
    const version: { v?: 2 } = parsed.v === 2 ? { v: parsed.v } : {};
    if (typeof parsed.r === "string" && parsed.r && !("k" in parsed)) {
      return { r: parsed.r, ...page, ...version };
    }
    if (typeof parsed.k === "string" && parsed.k && !("r" in parsed)) {
      return { k: parsed.k, ...page, ...version };
    }
    return null;
  } catch {
    return null;
  }
}

/** The control a block action clicked, or `null` for anything not a HITL control. */
export function readControl(action: {
  actionId: string;
  value?: string;
}): Control | null {
  const value = controlValue(action.value);
  if (!value) return null;
  const request = requestOf(value);
  if (action.actionId === BACK_ACTION) {
    return typeof value.p === "number"
      ? { kind: "back", ...request, page: value.p }
      : null;
  }
  if (action.actionId === OPEN_ACTION) {
    return { kind: "open", ...request };
  }
  return null;
}

/** What a modal's `private_metadata` says it shows, or `null` for none of ours. */
export function readViewMeta(metadata: string | undefined): ViewMeta | null {
  const value = controlValue(metadata);
  return value && typeof value.p === "number" ? { ...value, p: value.p } : null;
}

export function requestOf(reference: RequestReference): ControlRequest {
  return "r" in reference
    ? { requestId: reference.r }
    : { platformRef: reference.k };
}

/** One question's state in a submitted modal: what was picked, and what was typed. */
interface Entry {
  /** The main input's block id, when the modal had one — where its error goes. */
  blockId?: string;
  kind?: string;
  picks: string[];
  text?: string;
  textBlockId?: string;
}

/** Slack could not display these initial values, so use the stored draft on blank. */
export function restoreSavedInputs(
  request: HitlRequest,
  values: readonly SlackViewStateValue[],
  saved: Record<string, HitlAnswer>
): SlackViewStateValue[] {
  return values.map((value) => {
    const match = /^q(\d+):([a-z]+\+?):saved$/.exec(value.blockId);
    if (!match) return value;
    const question = request.questions[Number(match[1])];
    if (!question || !Object.hasOwn(saved, question.id)) return value;
    const answer = saved[question.id]!;
    const role = match[2];
    if (role === "text" || role === "other") {
      return { ...value, value: value.value ?? answer.text };
    }
    if (
      !answer.optionIds ||
      value.selectedOptionValue ||
      value.selectedOptionValues?.length
    ) {
      return value;
    }
    const selected = new Set(answer.optionIds);
    const selectedOptionValues =
      question.kind === "choice"
        ? question.options.flatMap((option, index) =>
            selected.has(option.id) ? [String(index)] : []
          )
        : answer.optionIds;
    return { ...value, selectedOptionValues };
  });
}

/** Each question's state in a submitted modal, by the question's position. */
function entries(values: readonly SlackViewStateValue[]): Map<number, Entry> {
  const out = new Map<number, Entry>();
  for (const value of values) {
    const match = /^q(\d+):([a-z]+\+?)(?::saved)?$/.exec(value.blockId);
    if (!match) continue;
    const index = Number(match[1]);
    const entry = out.get(index) ?? { picks: [] };
    const role = match[2];
    const typed = value.value?.trim();
    if (role === "other" || role === "text") {
      if (typed) entry.text = typed;
      entry.textBlockId = value.blockId;
      if (role === "text") {
        entry.blockId = value.blockId;
        entry.kind = "text";
      }
    } else {
      entry.blockId = value.blockId;
      entry.kind = role.replace(/\+$/, "");
      entry.picks =
        value.selectedOptionValues ??
        (value.selectedOptionValue ? [value.selectedOptionValue] : []);
    }
    out.set(index, entry);
  }
  return out;
}

/**
 * What each question a submitted page leaves unanswered is told, by the block it
 * goes under, or `undefined` when none is. Every question needs an answer: a
 * pick, or words. Slack enforces a required input only by its being empty, so
 * words that are only whitespace are caught here.
 */
export function blankErrors(
  values: readonly SlackViewStateValue[]
): Record<string, string> | undefined {
  const errors: [string, string][] = [];
  for (const entry of entries(values).values()) {
    const where = entry.blockId ?? entry.textBlockId;
    if (!where || entry.picks.length > 0 || entry.text) continue;
    errors.push([
      where,
      entry.kind === "choice"
        ? "Pick an option, or write yours in Other below."
        : entry.kind === "approval"
          ? "Approve, reject, or leave a comment below."
          : "Write an answer."
    ]);
  }
  return errors.length > 0 ? Object.fromEntries(errors) : undefined;
}

/**
 * The error of a page whose answers are too long to send, under the last words
 * typed on it, or under its first input when nothing was typed.
 */
export function tooLongError(
  values: readonly SlackViewStateValue[]
): Record<string, string> {
  const page = [...entries(values).values()];
  const where =
    page.filter(({ text }) => text).at(-1)?.textBlockId ??
    page[0]?.blockId ??
    page[0]?.textBlockId;
  return where
    ? { [where]: "These answers are too long to send — please shorten them." }
    : {};
}

/** One question's answer from what its inputs hold, or `undefined` for none. */
function entryAnswer(
  question: HitlRequest["questions"][number],
  entry: Entry
): HitlAnswer | undefined {
  const optionIds =
    question.kind === "choice"
      ? entry.picks.flatMap((p) => {
          const option = question.options[Number(p)];
          return option ? [option.id] : [];
        })
      : question.kind === "approval"
        ? entry.picks.filter(
            (p) => p === HITL_APPROVE_OPTION_ID || p === HITL_REJECT_OPTION_ID
          )
        : [];
  const [first, ...more] = optionIds;
  if (first !== undefined) {
    return {
      optionIds: [first, ...more],
      ...(entry.text ? { text: entry.text } : {})
    };
  }
  return entry.text ? { text: entry.text } : undefined;
}

/**
 * What a modal's inputs hold so far, keyed by question id: each question given
 * a pick or words. Collected as entries, not assigned: an agent picks its
 * question ids, and assigning `__proto__` would set the object's prototype
 * rather than a key.
 */
export function enteredAnswers(
  request: HitlRequest,
  values: readonly SlackViewStateValue[]
): Record<string, HitlAnswer> {
  const answers: [string, HitlAnswer][] = [];
  for (const [index, entry] of entries(values)) {
    const question = request.questions[index];
    const answer = question && entryAnswer(question, entry);
    if (question && answer) answers.push([question.id, answer]);
  }
  return Object.fromEntries(answers);
}

/**
 * The answers a submitted modal amounts to, keyed by question id — or `null`
 * when one it asked is unanswered, which {@link blankErrors} has already
 * refused on the request path.
 */
export function formAnswers(
  request: HitlRequest,
  values: readonly SlackViewStateValue[]
): Record<string, HitlAnswer> | null {
  const byIndex = entries(values);
  if (byIndex.size === 0) return null;
  for (const [index, entry] of byIndex) {
    const question = request.questions[index];
    if (!question || !entryAnswer(question, entry)) return null;
  }
  return enteredAnswers(request, values);
}
