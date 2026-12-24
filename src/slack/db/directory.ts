import { DurableObject } from "cloudflare:workers";
import type { SlackEnv } from "../env.js";
import { SlackUsers, type UpsertSlackUserInput } from "./models/users.js";

/**
 * The Slack adapter's own table, the names of its workspace's users, on one
 * Durable Object's SQLite beside core's registry. Its own object, because core
 * keeps no users: it keeps the channels' names, which reconcile saves there.
 *
 * It is built as core's `GateRegistry` is, and its rules hold here: a model
 * class owns its table and its SQL, the methods only forward, and none is
 * removed or renamed in the release that stops calling it, because a deploy has
 * old code calling new for a while.
 */
export class SlackDirectory extends DurableObject<SlackEnv> {
  readonly #users: SlackUsers;

  constructor(ctx: DurableObjectState, env: SlackEnv) {
    super(ctx, env);
    this.#users = new SlackUsers(ctx.storage);
  }

  // Users: src/slack/db/models/users.ts

  upsertSlackUser(user: UpsertSlackUserInput): void {
    this.#users.upsert(user);
  }

  getSlackUserName(slackUserId: string): string | null {
    return this.#users.name(slackUserId);
  }
}
