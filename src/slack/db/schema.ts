import { sql } from "drizzle-orm";
import { sqliteTable, text, integer, index } from "drizzle-orm/sqlite-core";

/**
 * The Slack channel's own tables. They live in the deploying gate's D1
 * beside core's, created by its migrations; this module declares them with the
 * same table, column and TS property names, so a schema composed of core's and
 * this one generates no migration.
 */

// Unix-seconds timestamp column with a SQLite-side default.
const timestamp = (name: string) =>
  integer(name)
    .notNull()
    .default(sql`(unixepoch())`);

/**
 * Global Slack user registry, keyed by the stable Slack user id (`U…`).
 *
 * `isPrimaryOwner` is authoritative from `users.list` (reconcile), and a
 * membership event never writes it. `isOrgAdmin` is the exception, and the
 * exception is the point: it holds membership of the admin channel, which *is*
 * the admin permission, so the lifecycle workflow writes it the moment somebody
 * joins or leaves rather than leaving them to find out at the next nightly run.
 * Reconcile derives the same value from the same channel and so repairs any
 * event it missed.
 */
export const slackUsers = sqliteTable("slack_users", {
  slackUserId: text("slack_user_id").primaryKey(),
  displayName: text("display_name"),
  isPrimaryOwner: integer("is_primary_owner", { mode: "boolean" })
    .notNull()
    .default(false),
  isOrgAdmin: integer("is_org_admin", { mode: "boolean" })
    .notNull()
    .default(false),
  deleted: integer("deleted", { mode: "boolean" }).notNull().default(false),
  createdAt: timestamp("created_at"),
  updatedAt: timestamp("updated_at")
});

/**
 * Slack channel registry, keyed by the stable Slack channel id (`C…`). Kept
 * upserted by reconcile from the `conversations.list` traversal it already does,
 * so the message hot path resolves a channel name with a single D1 read instead
 * of a Slack call. Only named conversations (public/private channels) land here;
 * DMs/MPIMs miss and the hot path falls back to the raw id.
 */
export const slackChannels = sqliteTable(
  "slack_channels",
  {
    channelId: text("channel_id").primaryKey(),
    name: text("name").notNull(),
    createdAt: timestamp("created_at"),
    updatedAt: timestamp("updated_at")
  },
  (t) => [index("idx_slack_channels_name").on(t.name)]
);
