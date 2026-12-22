import {
  applySteps,
  sqlOf,
  type Sql,
  type TableStep
} from "@dynamicagents/gates-core/storage";
import { directory } from "../stub.js";

/**
 * A user of the Slack workspace, keyed by the stable Slack user id (`U…`).
 *
 * `isPrimaryOwner` is authoritative from `users.list` (reconcile), and a
 * membership event never writes it. `isOrgAdmin` is the exception, and the
 * exception is the point: it holds membership of the admin channel, which *is*
 * the admin permission, so the lifecycle workflow writes it the moment somebody
 * joins or leaves rather than leaving them to find out at the next nightly run.
 * Reconcile derives the same value from the same channel and so repairs any
 * event it missed.
 */
export interface SlackUserRow {
  slackUserId: string;
  displayName: string | null;
  isPrimaryOwner: boolean;
  isOrgAdmin: boolean;
  deleted: boolean;
  /** Unix seconds. */
  createdAt: number;
  updatedAt: number;
}

export interface UpsertSlackUserInput {
  slackUserId: string;
  displayName?: string | null;
  isPrimaryOwner?: boolean;
  isOrgAdmin?: boolean;
  deleted?: boolean;
}

const STEPS: readonly TableStep[] = [
  (sql) => {
    sql`CREATE TABLE slack_users (
      slack_user_id TEXT PRIMARY KEY NOT NULL,
      display_name TEXT,
      is_primary_owner INTEGER NOT NULL DEFAULT 0,
      is_org_admin INTEGER NOT NULL DEFAULT 0,
      deleted INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`;
  }
];

interface StoredSlackUser {
  slack_user_id: string;
  display_name: string | null;
  is_primary_owner: number;
  is_org_admin: number;
  deleted: number;
  created_at: number;
  updated_at: number;
}

/** A flag as it is stored, or `null` for one the caller did not give. */
function flag(value: boolean | undefined): number | null {
  return value === undefined ? null : Number(value);
}

/** The user table, inside the directory. */
export class SlackUsers {
  readonly #sql: Sql;

  constructor(storage: DurableObjectStorage) {
    applySteps(storage, "slack_users", STEPS);
    this.#sql = sqlOf(storage);
  }

  upsert(user: UpsertSlackUserInput): void {
    const displayName = user.displayName ?? null;
    const isPrimaryOwner = flag(user.isPrimaryOwner);
    const isOrgAdmin = flag(user.isOrgAdmin);
    const deleted = flag(user.deleted);
    this.#sql`
      INSERT INTO slack_users (
        slack_user_id, display_name, is_primary_owner, is_org_admin, deleted
      ) VALUES (
        ${user.slackUserId}, ${displayName}, coalesce(${isPrimaryOwner}, 0),
        coalesce(${isOrgAdmin}, 0), coalesce(${deleted}, 0)
      )
      ON CONFLICT (slack_user_id) DO UPDATE SET
        display_name = coalesce(${displayName}, display_name),
        is_primary_owner = coalesce(${isPrimaryOwner}, is_primary_owner),
        is_org_admin = coalesce(${isOrgAdmin}, is_org_admin),
        deleted = coalesce(${deleted}, deleted),
        updated_at = unixepoch()`;
  }

  get(slackUserId: string): SlackUserRow | null {
    const [row] = this.#sql<StoredSlackUser>`
      SELECT * FROM slack_users WHERE slack_user_id = ${slackUserId}`;
    if (!row) return null;
    return {
      slackUserId: row.slack_user_id,
      displayName: row.display_name,
      isPrimaryOwner: row.is_primary_owner !== 0,
      isOrgAdmin: row.is_org_admin !== 0,
      deleted: row.deleted !== 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  activeIds(): string[] {
    return this.#sql<{ slack_user_id: string }>`
      SELECT slack_user_id FROM slack_users WHERE deleted = 0`.map(
      (row) => row.slack_user_id
    );
  }

  markDeleted(slackUserId: string, deleted: boolean): void {
    this.#sql`
      UPDATE slack_users
      SET deleted = ${Number(deleted)}, updated_at = unixepoch()
      WHERE slack_user_id = ${slackUserId}`;
  }
}

/**
 * Insert or update a user, keyed by slack_user_id. On conflict we update ONLY
 * the fields the caller explicitly provided: a membership-derived upsert (id
 * only) never clobbers owner/admin flags learned from users.list. A null
 * display name likewise never overwrites a known one. This idempotency is what
 * keeps lifecycle events and cron reconcile safe to interleave in any order.
 */
export async function upsertSlackUser(
  input: UpsertSlackUserInput
): Promise<void> {
  await directory().upsertSlackUser(input);
}

export async function getSlackUser(
  slackUserId: string
): Promise<SlackUserRow | null> {
  return directory().getSlackUser(slackUserId);
}

/**
 * Currently-active user ids (deleted = false). Used for reconcile's
 * deactivation sweep so we mark each user deleted at most once, rather than
 * re-marking already-deactivated users on every run.
 */
export async function listActiveSlackUserIds(): Promise<Set<string>> {
  return new Set(await directory().listActiveSlackUserIds());
}

export async function markUserDeleted(
  slackUserId: string,
  deleted: boolean
): Promise<void> {
  await directory().markUserDeleted(slackUserId, deleted);
}
