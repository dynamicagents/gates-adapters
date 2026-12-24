import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { useStorageReset } from "@dynamicagents/gates-core/testing";
import { stubSlack } from "../../../test/helpers/slack-stub.js";
import { anchorTeamId, syncChannels, syncUsers } from "./reconcile.js";
import { getSlackUserName, upsertSlackUser } from "../db/models/users.js";
import {
  getChannelName,
  saveChannelNames
} from "@dynamicagents/gates-core/storage";
import {
  getConfig,
  setConfig,
  SystemConfigKeys
} from "../../../test/helpers/app-configs.js";
import { _resetBotInfoCacheForTest } from "../wrappers/slack.js";

useStorageReset();

afterEach(() => vi.unstubAllGlobals());

// ---------------------------------------------------------------------------
// anchorTeamId
// ---------------------------------------------------------------------------

describe("anchorTeamId", () => {
  beforeEach(() => {
    // Storage is reset before each test (`useStorageReset()` above); only the
    // isolate-level bot-info cache needs manual clearing.
    _resetBotInfoCacheForTest();
  });

  const baseStub = (method: string) => {
    if (method === "users.list") return { ok: true, members: [] };
    if (method === "conversations.list") return { ok: true, channels: [] };
    return { ok: true };
  };

  it("pins the team_id on the first run", async () => {
    stubSlack((method) => {
      if (method === "auth.test")
        return { ok: true, user_id: "UBOT", team_id: "T_FIRST" };
      return baseStub(method);
    });
    const r = await anchorTeamId();
    expect(r.teamIdBootstrapped).toBe(true);
    expect(r.drifted).toBe(false);
    expect(await getConfig(SystemConfigKeys.SLACK_TEAM_ID)).toBe("T_FIRST");
  });

  it("is a no-op on a subsequent call with the same team_id", async () => {
    await setConfig(SystemConfigKeys.SLACK_TEAM_ID, "T_STABLE");
    stubSlack((method) => {
      if (method === "auth.test")
        return { ok: true, user_id: "UBOT", team_id: "T_STABLE" };
      return baseStub(method);
    });
    const r = await anchorTeamId();
    expect(r.teamIdBootstrapped).toBe(false);
    expect(r.drifted).toBe(false);
    expect(await getConfig(SystemConfigKeys.SLACK_TEAM_ID)).toBe("T_STABLE");
  });

  it("reports drift and does NOT overwrite the anchor on mismatch", async () => {
    await setConfig(SystemConfigKeys.SLACK_TEAM_ID, "T_ORIGINAL");
    const calledMethods: string[] = [];
    stubSlack((method) => {
      calledMethods.push(method);
      if (method === "auth.test")
        return { ok: true, user_id: "UBOT", team_id: "T_DRIFTED" };
      return { ok: true, members: [], channels: [] };
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await anchorTeamId();
    expect(r.drifted).toBe(true);
    expect(r.teamIdBootstrapped).toBe(false);
    // Anchor is preserved — never overwritten
    expect(await getConfig(SystemConfigKeys.SLACK_TEAM_ID)).toBe("T_ORIGINAL");
    // anchorTeamId only calls auth.test — no further Slack calls
    expect(calledMethods.filter((m) => m !== "auth.test")).toHaveLength(0);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("drifted to a different Slack workspace"),
      expect.objectContaining({ pinned: "T_ORIGINAL", liveTeamId: "T_DRIFTED" })
    );
    errorSpy.mockRestore();
  });

  it("skips pinning when auth.test returns no team_id", async () => {
    stubSlack((method) => {
      if (method === "auth.test") return { ok: true, user_id: "UBOT" };
      return baseStub(method);
    });
    const r = await anchorTeamId();
    expect(r.teamIdBootstrapped).toBe(false);
    expect(r.drifted).toBe(false);
    expect(await getConfig(SystemConfigKeys.SLACK_TEAM_ID)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// syncChannels
// ---------------------------------------------------------------------------

describe("syncChannels", () => {
  it("saves every named channel from conversations.list in core", async () => {
    stubSlack((method, body) => {
      if (method !== "conversations.list") return { ok: true };
      return body.get("cursor")
        ? { ok: true, channels: [{ id: "C2", name: "random" }] }
        : {
            ok: true,
            channels: [{ id: "C1", name: "general" }],
            response_metadata: { next_cursor: "c2" }
          };
    });
    const r = await syncChannels();
    expect(r.channelsUpserted).toBe(2);
    expect(await getChannelName("C1")).toBe("general");
    expect(await getChannelName("C2")).toBe("random");
  });

  it("refreshes the name on a rename", async () => {
    await saveChannelNames([{ channelId: "C_re", name: "old" }]);
    stubSlack((method) =>
      method === "conversations.list"
        ? { ok: true, channels: [{ id: "C_re", name: "new" }] }
        : { ok: true }
    );
    await syncChannels();
    expect(await getChannelName("C_re")).toBe("new");
  });
});

// ---------------------------------------------------------------------------
// syncUsers
// ---------------------------------------------------------------------------

describe("syncUsers", () => {
  it("upserts every user's name from users.list, and asks Slack nothing else", async () => {
    const called: string[] = [];
    stubSlack((method) => {
      called.push(method);
      return method === "users.list"
        ? {
            ok: true,
            members: [
              { id: "U1", profile: { real_name: "One" } },
              { id: "U2", name: "two" }
            ]
          }
        : { ok: true };
    });
    expect(await syncUsers()).toEqual({ usersUpserted: 2 });
    expect(await getSlackUserName("U1")).toBe("One");
    expect(await getSlackUserName("U2")).toBe("two");
    expect(called).toEqual(["users.list"]);
  });

  it("refreshes the name on a rename", async () => {
    await upsertSlackUser({ slackUserId: "U_re", displayName: "Old" });
    stubSlack((method) =>
      method === "users.list"
        ? { ok: true, members: [{ id: "U_re", name: "New" }] }
        : { ok: true }
    );
    await syncUsers();
    expect(await getSlackUserName("U_re")).toBe("New");
  });

  it("keeps the name of a user Slack no longer lists", async () => {
    // Their old messages can still reach an agent, as an edit or in a thread.
    await upsertSlackUser({ slackUserId: "U_gone", displayName: "Gone" });
    stubSlack((method) =>
      method === "users.list"
        ? { ok: true, members: [{ id: "U1", name: "one" }] }
        : { ok: true }
    );
    await syncUsers();
    expect(await getSlackUserName("U_gone")).toBe("Gone");
  });
});
