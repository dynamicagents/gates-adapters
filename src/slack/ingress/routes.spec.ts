import { afterEach, describe, expect, it, vi } from "vitest";
import { JWKS_PATH } from "@dynamicagents/g2a-protocol";
import { createGate, GateSetupError } from "@dynamicagents/gates-core/worker";
import {
  __resetGateForTests,
  adapter,
  gateBuiltins,
  gateOptions,
  useStorageReset
} from "@dynamicagents/gates-core/testing";
import { testEnv as env } from "../../../test/helpers/env.js";
import {
  SLACK_GATE_OPTIONS,
  TEAM_ID,
  fakeBuiltins,
  installSlackGate
} from "../../../test/helpers/gate.js";
import { slackAdapter } from "../adapter.js";

useStorageReset();

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a gate on the Slack adapter", () => {
  const ctx = {
    waitUntil: () => {},
    passThroughOnException: () => {}
  } as unknown as ExecutionContext;

  it("serves core's JWKS, Slack's ingress, and 404 for the rest", async () => {
    const gate = installSlackGate();
    const jwks = await gate.fetch(
      new Request(`https://gw.example.com${JWKS_PATH}`),
      env,
      ctx
    );
    expect(jwks.status).toBe(200);

    // Reached the Slack handler: an unsigned request fails its signature check.
    for (const path of ["/slack/events", "/slack/interactivity"]) {
      const res = await gate.fetch(
        new Request(`https://gw.example.com${path}`, {
          method: "POST",
          body: "{}"
        }),
        env,
        ctx
      );
      expect(res.status).toBe(401);
    }

    const other = new Request("https://gw.example.com/elsewhere");
    expect((await gate.fetch(other, env, ctx)).status).toBe(404);
  });

  it("hands every other request to the built-ins' routes before Slack's", async () => {
    const routes = vi.fn(async (request: Request) =>
      new URL(request.url).pathname.startsWith("/icons/")
        ? new Response("icon")
        : null
    );
    const gate = installSlackGate(fakeBuiltins({ routes }));
    const res = await gate.fetch(
      new Request("https://gw.example.com/icons/admin/0123456789abcdef.png"),
      env,
      ctx
    );
    expect(await res.text()).toBe("icon");
  });

  it("installs Agents Admin and onboarding for the Slack test gate", () => {
    installSlackGate();
    expect(gateBuiltins().agents.map(({ name }) => name)).toEqual([
      "admin",
      "onboarding"
    ]);
  });

  // A name in place of the id would match no channel, silently.
  it.each([
    "da-agents-admin",
    "#general",
    "C",
    "C012",
    "C-not-an-id",
    "C0123456789 ",
    "D0123456789",
    "U0123456789",
    "",
    undefined
  ])("refuses adminChannelId = %j, and installs nothing", (adminChannelId) => {
    __resetGateForTests();
    expect(() =>
      createGate({
        adapter: slackAdapter({ teamId: TEAM_ID }),
        builtins: fakeBuiltins(),
        options: {
          ...SLACK_GATE_OPTIONS,
          adminChannelId: adminChannelId as string
        }
      })
    ).toThrow(GateSetupError);
    expect(() => adapter()).toThrow(GateSetupError);
  });

  it.each(["C0123456789", "G0123456789"])(
    "takes %s as the admin channel",
    (adminChannelId) => {
      __resetGateForTests();
      createGate({
        adapter: slackAdapter({ teamId: TEAM_ID }),
        builtins: fakeBuiltins(),
        options: { ...SLACK_GATE_OPTIONS, adminChannelId }
      });
      expect(gateOptions().adminChannelId).toBe(adminChannelId);
    }
  );

  it.each([
    "GATE_JWT_PRIVATE_KEY",
    "SLACK_BOT_TOKEN",
    "SLACK_SIGNING_SECRET"
  ] as const)("names an empty %s at startup", (name) => {
    const value = env[name];
    try {
      env[name] = "  ";
      expect(() => installSlackGate()).toThrow(`missing or empty: ${name}`);
      expect(() => adapter()).toThrow(GateSetupError);
    } finally {
      env[name] = value;
    }
  });

  // A gate that waited for another workspace's events would refuse all of its own.
  it.each([
    "acme",
    "acme.slack.com",
    "T",
    "T012",
    "E0123456789",
    "",
    undefined
  ])("refuses teamId = %j", (teamId) => {
    expect(() => slackAdapter({ teamId: teamId as string })).toThrow(
      GateSetupError
    );
  });

  it("starts the name sync on the cron, for the workspace it serves", async () => {
    const gate = installSlackGate();
    const create = vi
      .spyOn(env.SYNC_NAMES_WORKFLOW, "create")
      .mockResolvedValue({ id: "r" } as WorkflowInstance);
    await gate.scheduled({} as ScheduledController, env, ctx);
    expect(create.mock.calls).toEqual([[{ params: { teamId: TEAM_ID } }]]);
  });

  it("logs a name sync that will not start: the next tick starts another", async () => {
    const gate = installSlackGate();
    vi.spyOn(env.SYNC_NAMES_WORKFLOW, "create").mockRejectedValue(
      new Error("down")
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await gate.scheduled({} as ScheduledController, env, ctx);
    expect(error).toHaveBeenCalledWith(
      "Name sync failed to start",
      expect.any(Error)
    );
  });
});
