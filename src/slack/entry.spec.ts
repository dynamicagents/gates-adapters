import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __resetGateForTests,
  useStorageReset
} from "@dynamicagents/gates-core/testing";
import { JWKS_PATH } from "@dynamicagents/g2a-protocol";
import {
  GateSetupError,
  adapter,
  gateOptions
} from "@dynamicagents/gates-core/worker";
import { testEnv as env } from "../../test/helpers/env.js";
import {
  SLACK_GATE_OPTIONS,
  fakeBuiltins,
  installSlackGate
} from "../../test/helpers/gate.js";
import { createSlackGate } from "./entry.js";

useStorageReset();

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createSlackGate", () => {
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
    expect(await gate.handle(other, env, ctx)).toBeNull();
    expect((await gate.fetch(other, env, ctx)).status).toBe(404);
  });

  it("hands every other request to the built-ins' routes before Slack's", async () => {
    const routes = vi.fn(async (request: Request) =>
      new URL(request.url).pathname.startsWith("/icons/")
        ? new Response("icon")
        : null
    );
    const gate = installSlackGate({ builtins: fakeBuiltins({ routes }) });
    const res = await gate.fetch(
      new Request("https://gw.example.com/icons/admin/0123456789abcdef.png"),
      env,
      ctx
    );
    expect(await res.text()).toBe("icon");
  });

  it("installs no built-ins when given none", () => {
    installSlackGate({ builtins: null });
    expect(adapter().builtins).toBeUndefined();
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
      createSlackGate({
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
      createSlackGate({ options: { ...SLACK_GATE_OPTIONS, adminChannelId } });
      expect(gateOptions().adminChannelId).toBe(adminChannelId);
    }
  );

  it("starts Reconcile, then core's Maintenance, on the cron", async () => {
    const gate = installSlackGate();
    const order: string[] = [];
    vi.spyOn(env.RECONCILE_WORKFLOW, "create").mockImplementation(async () => {
      order.push("reconcile");
      return { id: "r" } as WorkflowInstance;
    });
    vi.spyOn(env.MAINTENANCE_WORKFLOW, "create").mockImplementation(
      async () => {
        order.push("maintenance");
        return { id: "m" } as WorkflowInstance;
      }
    );
    await gate.scheduled({} as ScheduledController, env, ctx);
    expect(order).toEqual(["reconcile", "maintenance"]);
  });

  it("still starts Maintenance when Reconcile will not start", async () => {
    const gate = installSlackGate();
    vi.spyOn(env.RECONCILE_WORKFLOW, "create").mockRejectedValue(
      new Error("down")
    );
    const maintenance = vi
      .spyOn(env.MAINTENANCE_WORKFLOW, "create")
      .mockResolvedValue({ id: "m" } as WorkflowInstance);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await gate.scheduled({} as ScheduledController, env, ctx);
    expect(maintenance).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      "Reconciliation failed",
      expect.any(Error)
    );
  });

  it("exposes every Slack Workflow class the entry module re-exports", () => {
    const gate = installSlackGate();
    for (const name of [
      "MessageWorkflow",
      "ReconcileWorkflow",
      "ReactionWorkflow",
      "CancelWorkflow",
      "MaintenanceWorkflow"
    ] as const) {
      expect(typeof gate[name]).toBe("function");
    }
  });
});
