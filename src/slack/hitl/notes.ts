/**
 * What a prompt says once it stops taking answers, for each reason core gives
 * (`HitlPromptState`) other than `answered`, which shows the answer instead.
 */

/** The note on a prompt closed because its task ended on the agent's own terms. */
export const TASK_ENDED_NOTE =
  "⏹️ Closed — the task ended before anyone answered.";

/** The note on a prompt whose task a 🛑 or the processing deadline stopped. */
export const CANCELED_NOTE = "🛑 Canceled.";

/** The note on a prompt nobody answered within the HITL TTL. */
export const EXPIRED_NOTE =
  "⏳ This prompt expired — no response was received.";
