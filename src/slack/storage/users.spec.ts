import { describe, it, expect } from "vitest";
import { useStorageReset } from "@dynamicagents/gates-core/testing";
import { getSlackUserName, saveSlackUserNames } from "./users.js";

useStorageReset();

describe("the names of a workspace's users", () => {
  it("are found by id, and follow a rename", async () => {
    await saveSlackUserNames([
      { slackUserId: "U1", displayName: "Ada" },
      { slackUserId: "U2", displayName: "Grace" }
    ]);
    await saveSlackUserNames([{ slackUserId: "U1", displayName: "Ada L." }]);

    expect(await getSlackUserName("U1")).toBe("Ada L.");
    expect(await getSlackUserName("U2")).toBe("Grace");
    expect(await getSlackUserName("U_UNKNOWN")).toBeNull();
  });
});
