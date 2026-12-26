/**
 * Channel-wide mentions, in both spellings Slack accepts:
 *
 *  - the *command sequence* `<!channel>` / `<!here>` / `<!everyone>` / `<!subteam^S…>`,
 *    which Slack always renders in a message's `text` as a broadcast @-notification;
 *  - the *plain* `@channel` / `@here` / `@everyone`, which Slack links up whenever a
 *    message is posted with `link_names`.
 *
 * Both are neutralized by dropping the marker (`<!here>` and `@here` alike become
 * `here`), which no re-parse can turn back into a ping. `slackifyMarkdown` passes
 * `<!…>` through verbatim — it treats it as raw HTML — so this module, not the
 * markdown conversion, is what stands between untrusted text and a channel-wide ping.
 */
const COMMAND_SEQUENCE = /<!([^>\n]*)>/;
const COMMAND_SEQUENCE_ALL = /<!([^<>\n]*)>/g;

// What is left of one that held another (`<!<!here>>`). Whole runs, so what is on
// either side of one can't form the next.
const COMMAND_OPENINGS = /<+!+/g;

// `@channel` and friends. The lookbehind keeps an address (`ops@here.com`) and the
// `\b` keeps a longer word (`@channels`) out of it; `@channel-ops` does match, which
// is the conservative side to err on.
const PLAIN_BROADCAST = /(?<![\w@])@(channel|here|everyone)\b/i;
const PLAIN_BROADCAST_ALL = new RegExp(PLAIN_BROADCAST, "gi");

/** Does this string carry a channel-wide mention in either spelling? */
export function hasSlackBroadcast(text: string): boolean {
  return COMMAND_SEQUENCE.test(text) || PLAIN_BROADCAST.test(text);
}

/**
 * Make untrusted text safe to hand to Slack as message text: strip C0 control
 * characters (keeping `\t`, `\n`, `\r`) and neutralize channel-wide mentions in
 * both spellings. No `<!` is left anywhere, closed or not, which is what makes a
 * nested one safe too. Mentions of a single user or channel (`<@U…>`, `<#C…>`) are
 * intentionally left intact — they notify one person or link one channel.
 *
 * An agent's display name goes through it too, when core stores one. Slack does not
 * parse the `username` a reply is posted under, but the notice of an agent's failure
 * has the name in its text, where a `<!channel>` name would ping everyone.
 */
export function sanitizeSlackText(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(COMMAND_SEQUENCE_ALL, "$1")
    .replace(COMMAND_OPENINGS, "")
    .replace(PLAIN_BROADCAST_ALL, "$1");
}

/**
 * Pick the best available display name from Slack user fields.
 * Prefers display_name → real_name → name. Returns null if all are blank.
 */
export function pickDisplayName(
  displayName?: string | null,
  realName?: string | null,
  name?: string | null
): string | null {
  return displayName?.trim() || realName?.trim() || name?.trim() || null;
}
