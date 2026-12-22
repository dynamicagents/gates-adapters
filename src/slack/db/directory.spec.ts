import { runInDurableObject } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import { useStorageReset } from "@dynamicagents/gates-core/testing";
import { directory } from "./stub.js";
import {
  getSlackChannelIdByName,
  getSlackChannelName,
  upsertSlackChannel
} from "./models/channels.js";
import {
  getSlackUser,
  listActiveSlackUserIds,
  markUserDeleted,
  upsertSlackUser
} from "./models/users.js";

useStorageReset();

const SECONDS = expect.any(Number) as number;

describe("the directory's users", () => {
  it("stores one with every flag off until it is told otherwise", async () => {
    await upsertSlackUser({ slackUserId: "U1" });
    expect(await getSlackUser("U1")).toStrictEqual({
      slackUserId: "U1",
      displayName: null,
      isPrimaryOwner: false,
      isOrgAdmin: false,
      deleted: false,
      createdAt: SECONDS,
      updatedAt: SECONDS
    });
    expect(await getSlackUser("U_UNKNOWN")).toBeNull();
  });

  it("changes only the fields an upsert gives", async () => {
    await upsertSlackUser({
      slackUserId: "U1",
      displayName: "Ada",
      isPrimaryOwner: true,
      isOrgAdmin: true
    });

    // What a membership event knows: the id, and nothing to say of the rest.
    await upsertSlackUser({ slackUserId: "U1", displayName: null });
    expect(await getSlackUser("U1")).toMatchObject({
      displayName: "Ada",
      isPrimaryOwner: true,
      isOrgAdmin: true
    });

    // A flag given as false is a change, not an absence.
    await upsertSlackUser({ slackUserId: "U1", isOrgAdmin: false });
    expect(await getSlackUser("U1")).toMatchObject({
      isPrimaryOwner: true,
      isOrgAdmin: false
    });
  });

  it("lists the ones not deleted", async () => {
    await upsertSlackUser({ slackUserId: "U1" });
    await upsertSlackUser({ slackUserId: "U2" });
    await markUserDeleted("U1", true);
    expect(await listActiveSlackUserIds()).toEqual(new Set(["U2"]));

    await markUserDeleted("U1", false);
    expect(await listActiveSlackUserIds()).toEqual(new Set(["U1", "U2"]));
  });
});

describe("the directory's table owners", () => {
  it("are each named for their main table, as live objects recorded them", async () => {
    const owners = await runInDurableObject(directory(), (_directory, state) =>
      state.storage.sql
        .exec<{ owner: string }>("SELECT owner FROM da_schema ORDER BY owner")
        .toArray()
    );
    expect(owners.map(({ owner }) => owner)).toEqual([
      "slack_channels",
      "slack_users"
    ]);
  });
});

describe("the directory's channels", () => {
  it("finds one by id and by name, and follows a rename", async () => {
    await upsertSlackChannel({ channelId: "C1", name: "general" });
    expect(await getSlackChannelName("C1")).toBe("general");
    expect(await getSlackChannelIdByName("general")).toBe("C1");

    await upsertSlackChannel({ channelId: "C1", name: "everyone" });
    expect(await getSlackChannelName("C1")).toBe("everyone");
    expect(await getSlackChannelIdByName("general")).toBeNull();
    expect(await getSlackChannelName("C_UNKNOWN")).toBeNull();
  });
});
