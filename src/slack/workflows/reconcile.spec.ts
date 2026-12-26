import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type { WorkflowStep } from "cloudflare:workers";
import { useStorageReset } from "@dynamicagents/gates-core/testing";
import { stubSlack } from "../../../test/helpers/slack-stub.js";
import {
  checkTeam,
  ReconcileWorkflow,
  syncChannels,
  syncUsers
} from "./reconcile.js";
import { getSlackUserName, saveSlackUserNames } from "../storage/users.js";
import {
  getChannelName,
  saveChannelNames
} from "@dynamicagents/gates-core/storage";
import { TEAM_ID } from "../../../test/helpers/gate.js";
import { _resetBotInfoCacheForTest } from "../wrappers/slack.js";

useStorageReset();

afterEach(() => vi.unstubAllGlobals());

describe("ReconcileWorkflow", () => {
  it.each([TEAM_ID, "T0000000000"])(
    "checks the configured workspace for a legacy payload and token workspace %s",
    async (liveTeamId) => {
      _resetBotInfoCacheForTest();
      const called: string[] = [];
      stubSlack((method) => {
        called.push(method);
        switch (method) {
          case "auth.test":
            return { ok: true, user_id: "UBOT", team_id: liveTeamId };
          case "conversations.list":
            return { ok: true, channels: [{ id: "C1", name: "general" }] };
          case "users.list":
            return { ok: true, members: [{ id: "U1", name: "one" }] };
        }
        throw new Error(`Unexpected Slack method ${method}`);
      });
      const steps = {
        do: async <T>(_name: string, callback: () => Promise<T>) => callback()
      } as WorkflowStep;
      const result = await ReconcileWorkflow.prototype.run(
        {
          payload: {},
          timestamp: new Date(),
          instanceId: "legacy-reconcile",
          workflowName: "reconcile-workflow"
        },
        steps
      );
      const expectedRows = liveTeamId === TEAM_ID ? 1 : 0;
      expect(result).toEqual({
        channelsUpserted: expectedRows,
        usersUpserted: expectedRows
      });
      expect(called).toEqual(
        liveTeamId === TEAM_ID
          ? ["auth.test", "conversations.list", "users.list"]
          : ["auth.test"]
      );
    }
  );
});

// ---------------------------------------------------------------------------
// checkTeam
// ---------------------------------------------------------------------------

describe("checkTeam", () => {
  // Kept for the isolate's life, and each case has a token of its own.
  beforeEach(() => _resetBotInfoCacheForTest());

  const tokenOf = (team?: string) =>
    stubSlack(() => ({ ok: true, user_id: "UBOT", team_id: team }));

  it.each([TEAM_ID, undefined])(
    "takes a bot token whose workspace is %s",
    async (team) => {
      tokenOf(team);
      expect(await checkTeam(TEAM_ID)).toEqual({ drifted: false });
    }
  );

  it("says when the bot token is another workspace's", async () => {
    tokenOf("T0000000000");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await checkTeam(TEAM_ID)).toEqual({ drifted: true });
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("belongs to another Slack workspace"),
      { teamId: TEAM_ID, liveTeamId: "T0000000000" }
    );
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
    await saveSlackUserNames([{ slackUserId: "U_re", displayName: "Old" }]);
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
    await saveSlackUserNames([{ slackUserId: "U_gone", displayName: "Gone" }]);
    stubSlack((method) =>
      method === "users.list"
        ? { ok: true, members: [{ id: "U1", name: "one" }] }
        : { ok: true }
    );
    await syncUsers();
    expect(await getSlackUserName("U_gone")).toBe("Gone");
  });
});
