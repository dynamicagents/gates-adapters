import {
  applySteps,
  sqlOf,
  type Sql,
  type TableStep
} from "@dynamicagents/gates-core/storage";
import { directory } from "../stub.js";

export interface UpsertSlackUserInput {
  slackUserId: string;
  displayName: string;
}

/**
 * The names of the workspace's users, keyed by the stable Slack user id (`U…`).
 * Kept upserted by reconcile from `users.list`, and by a `team_join` for someone
 * new, so the message hot path names a turn's author with a single read instead
 * of a Slack call.
 *
 * A name is all it holds. Being able to post in a channel is the permission, so
 * there is nothing about a person to look up before acting on their message.
 */
const STEPS: readonly TableStep[] = [
  (sql) => {
    sql`CREATE TABLE slack_users (
      slack_user_id TEXT PRIMARY KEY NOT NULL,
      display_name TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`;
  }
];

/** The user table, inside the directory. */
export class SlackUsers {
  readonly #sql: Sql;

  constructor(storage: DurableObjectStorage) {
    applySteps(storage, "slack_users", STEPS);
    this.#sql = sqlOf(storage);
  }

  upsert(user: UpsertSlackUserInput): void {
    this.#sql`
      INSERT INTO slack_users (slack_user_id, display_name)
      VALUES (${user.slackUserId}, ${user.displayName})
      ON CONFLICT (slack_user_id) DO UPDATE SET
        display_name = excluded.display_name,
        updated_at = unixepoch()`;
  }

  name(slackUserId: string): string | null {
    const [row] = this.#sql<{ display_name: string }>`
      SELECT display_name FROM slack_users
      WHERE slack_user_id = ${slackUserId}`;
    return row?.display_name ?? null;
  }
}

/**
 * Insert or update a user, keyed by slack user id. On conflict we refresh the
 * name (catches renames) and the timestamp. Idempotent, so a `team_join` and
 * reconcile can interleave in any order.
 */
export async function upsertSlackUser(
  input: UpsertSlackUserInput
): Promise<void> {
  await directory().upsertSlackUser(input);
}

/** The display name for a user id, or null for one not synced yet. */
export async function getSlackUserName(
  slackUserId: string
): Promise<string | null> {
  return directory().getSlackUserName(slackUserId);
}
