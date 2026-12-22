import {
  applySteps,
  sqlOf,
  type Sql,
  type TableStep
} from "@dynamicagents/gates-core/storage";
import { directory } from "../stub.js";

export interface UpsertSlackChannelInput {
  channelId: string;
  name: string;
}

/**
 * The workspace's named channels, keyed by the stable Slack channel id (`C…`).
 * Kept upserted by reconcile from the `conversations.list` traversal it already
 * does, so the message hot path resolves a channel name with a single read
 * instead of a Slack call. Only named channels (public/private) land here; a DM
 * or a group DM misses and the hot path falls back to the raw id.
 */
const STEPS: readonly TableStep[] = [
  (sql) => {
    sql`CREATE TABLE slack_channels (
      channel_id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`;
    sql`CREATE INDEX slack_channels_name ON slack_channels (name)`;
  }
];

/** The channel table, inside the directory. */
export class SlackChannels {
  readonly #sql: Sql;

  constructor(storage: DurableObjectStorage) {
    applySteps(storage, "slack-channels", STEPS);
    this.#sql = sqlOf(storage);
  }

  upsert(channel: UpsertSlackChannelInput): void {
    this.#sql`
      INSERT INTO slack_channels (channel_id, name)
      VALUES (${channel.channelId}, ${channel.name})
      ON CONFLICT (channel_id) DO UPDATE SET
        name = excluded.name,
        updated_at = unixepoch()`;
  }

  name(channelId: string): string | null {
    const [row] = this.#sql<{ name: string }>`
      SELECT name FROM slack_channels WHERE channel_id = ${channelId}`;
    return row?.name ?? null;
  }

  idByName(name: string): string | null {
    const [row] = this.#sql<{ channel_id: string }>`
      SELECT channel_id FROM slack_channels WHERE name = ${name} LIMIT 1`;
    return row?.channel_id ?? null;
  }
}

/**
 * Insert or update a channel, keyed by slack channel id. On conflict we refresh
 * the name (catches renames) and the timestamp. Idempotent so reconcile can run
 * it for every channel on every pass without churn.
 */
export async function upsertSlackChannel(
  input: UpsertSlackChannelInput
): Promise<void> {
  await directory().upsertSlackChannel(input);
}

/** The human channel name (`general`, no `#`) for a channel id, or null. */
export async function getSlackChannelName(
  channelId: string
): Promise<string | null> {
  return directory().getSlackChannelName(channelId);
}

/** Resolve a channel id by exact name. null if none. */
export async function getSlackChannelIdByName(
  name: string
): Promise<string | null> {
  return directory().getSlackChannelIdByName(name);
}
