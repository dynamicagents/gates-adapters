import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { useStorageReset } from "@dynamicagents/gates-core/testing";
import { stubSlack } from "../../../test/helpers/slack-stub.js";
import {
  anchorTeamId,
  syncChannels,
  resolveAdminChannel,
  syncUsers
} from "./reconcile.js";
import { getSlackUserName, upsertSlackUser } from "../db/models/users.js";
import {
  getSlackChannelName,
  upsertSlackChannel
} from "../db/models/channels.js";
import {
  getAdminChannelId,
  getConfig,
  setAdminChannelId,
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
  it("upserts every named channel from conversations.list", async () => {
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
    expect(await getSlackChannelName("C1")).toBe("general");
    expect(await getSlackChannelName("C2")).toBe("random");
  });

  it("refreshes the name on a rename", async () => {
    await upsertSlackChannel({ channelId: "C_re", name: "old" });
    stubSlack((method) =>
      method === "conversations.list"
        ? { ok: true, channels: [{ id: "C_re", name: "new" }] }
        : { ok: true }
    );
    await syncChannels();
    expect(await getSlackChannelName("C_re")).toBe("new");
  });
});

// ---------------------------------------------------------------------------
// resolveAdminChannel (reads from the channel directory)
// ---------------------------------------------------------------------------

describe("resolveAdminChannel", () => {
  it("leaves the pointer unset when no channel carries the name", async () => {
    await resolveAdminChannel();
    expect(await getAdminChannelId()).toBeNull();
  });

  it("resolves the channel by name and stores its id", async () => {
    await upsertSlackChannel({ channelId: "CADM", name: "da-agents-admin" });
    await resolveAdminChannel();
    expect(await getAdminChannelId()).toBe("CADM");
  });

  it("keeps the stored id while no channel carries the name", async () => {
    // The rename gap: the channel keeps its id through a Slack rename, so the
    // stored pointer is still right while the name resolves to nothing.
    // Clearing it would leave the agents unadministered until the names agreed
    // again.
    await setAdminChannelId("C_CARRIED_FORWARD");
    await resolveAdminChannel();
    expect(await getAdminChannelId()).toBe("C_CARRIED_FORWARD");
  });

  it("moves the pointer once a channel does carry the name", async () => {
    await setAdminChannelId("C_OLD");
    await upsertSlackChannel({ channelId: "C_NEW", name: "da-agents-admin" });
    await resolveAdminChannel();
    expect(await getAdminChannelId()).toBe("C_NEW");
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
