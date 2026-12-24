import { runInDurableObject } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import { useStorageReset } from "@dynamicagents/gates-core/testing";
import { directory } from "./stub.js";
import {
  getSlackChannelIdByName,
  getSlackChannelName,
  upsertSlackChannel
} from "./models/channels.js";
import { getSlackUserName, upsertSlackUser } from "./models/users.js";

useStorageReset();

describe("the directory's users", () => {
  it("names one by id, and follows a rename", async () => {
    await upsertSlackUser({ slackUserId: "U1", displayName: "Ada" });
    expect(await getSlackUserName("U1")).toBe("Ada");

    await upsertSlackUser({ slackUserId: "U1", displayName: "Ada L." });
    expect(await getSlackUserName("U1")).toBe("Ada L.");
    expect(await getSlackUserName("U_UNKNOWN")).toBeNull();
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
