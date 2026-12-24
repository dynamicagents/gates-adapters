import { runInDurableObject } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import { useStorageReset } from "@dynamicagents/gates-core/testing";
import { directory } from "./stub.js";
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

describe("the directory's table owner", () => {
  it("is named for its table, as live objects recorded it", async () => {
    const owners = await runInDurableObject(directory(), (_directory, state) =>
      state.storage.sql
        .exec<{ owner: string }>("SELECT owner FROM da_schema ORDER BY owner")
        .toArray()
    );
    expect(owners.map(({ owner }) => owner)).toEqual(["slack_users"]);
  });
});
