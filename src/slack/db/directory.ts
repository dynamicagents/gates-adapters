import { DurableObject } from "cloudflare:workers";
import type { SlackEnv } from "../env.js";
import {
  SlackChannels,
  type UpsertSlackChannelInput
} from "./models/channels.js";
import {
  SlackUsers,
  type SlackUserRow,
  type UpsertSlackUserInput
} from "./models/users.js";

/**
 * The Slack channel's own tables, the users and channels of its workspace, on
 * one Durable Object's SQLite beside core's registry. Its own object, so core
 * never learns a channel's tables.
 *
 * It is built as core's `GateRegistry` is, and its rules hold here: a model
 * class owns its table and its SQL, the methods only forward, and none is
 * removed or renamed in the release that stops calling it, because a deploy has
 * old code calling new for a while.
 */
export class SlackDirectory extends DurableObject<SlackEnv> {
  readonly #users: SlackUsers;
  readonly #channels: SlackChannels;

  constructor(ctx: DurableObjectState, env: SlackEnv) {
    super(ctx, env);
    this.#users = new SlackUsers(ctx.storage);
    this.#channels = new SlackChannels(ctx.storage);
  }

  // Users: src/slack/db/models/users.ts

  upsertSlackUser(user: UpsertSlackUserInput): void {
    this.#users.upsert(user);
  }

  getSlackUser(slackUserId: string): SlackUserRow | null {
    return this.#users.get(slackUserId);
  }

  listActiveSlackUserIds(): string[] {
    return this.#users.activeIds();
  }

  markUserDeleted(slackUserId: string, deleted: boolean): void {
    this.#users.markDeleted(slackUserId, deleted);
  }

  // Channels: src/slack/db/models/channels.ts

  upsertSlackChannel(channel: UpsertSlackChannelInput): void {
    this.#channels.upsert(channel);
  }

  getSlackChannelName(channelId: string): string | null {
    return this.#channels.name(channelId);
  }

  getSlackChannelIdByName(name: string): string | null {
    return this.#channels.idByName(name);
  }
}
