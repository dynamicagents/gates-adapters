import { describe, it, expect } from "vitest";
import { useStorageReset } from "@dynamicagents/gates-core/testing";
import { buildUserAuthContext } from "./authorize.js";
import { upsertSlackUser } from "../db/models/users.js";

useStorageReset();

// Building a caller's standing from D1.

describe("buildUserAuthContext", () => {
  it("returns a zero-permission context for an unknown user", async () => {
    const c = await buildUserAuthContext("U_unknown");
    expect(c).toEqual({
      slackUserId: "U_unknown",
      displayName: null,
      isPrimaryOwner: false,
      isOrgAdmin: false
    });
  });

  it("assembles the flags off the user's row", async () => {
    // `isOrgAdmin` is admin-channel membership, written by the lifecycle
    // workflow on a join and by reconcile on every run — the context only reads
    // it back.
    await upsertSlackUser({
      slackUserId: "U_ctx",
      displayName: "Ctx User",
      isOrgAdmin: true
    });

    const c = await buildUserAuthContext("U_ctx");
    expect(c.displayName).toBe("Ctx User");
    expect(c.isOrgAdmin).toBe(true);
    expect(c.isPrimaryOwner).toBe(false);
  });
});
