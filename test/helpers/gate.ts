import type { ChannelBuiltins } from "@dynamicagents/gates-core";
import {
  TEST_GATE_OPTIONS,
  __resetGateForTests
} from "@dynamicagents/gates-core/testing";
import { createSlackGate, type SlackGate } from "../../src/slack/entry.js";
import type { SlackEnv } from "../../src/slack/env.js";

/**
 * The built-ins a spec's Slack gate declares. The names are the deploying
 * gate's, so routing wakes `admin` in the admin channel and `onboarding`
 * in a DM exactly as it does there; every behaviour throws unless the spec
 * gives it, since the real built-ins run on the agent runtime this package
 * never imports.
 */
export function fakeBuiltins(
  given: Partial<Omit<ChannelBuiltins<SlackEnv>, "agents">> = {}
): ChannelBuiltins<SlackEnv> {
  const missing = (method: string) => () => {
    throw new Error(`fakeBuiltins: ${method} was not given to this spec`);
  };
  return {
    agents: [
      {
        name: "admin",
        displayName: "Agents Admin",
        notifyOn: "channel_messages"
      },
      {
        name: "onboarding",
        displayName: "Onboarding Agent",
        notifyOn: "mention"
      }
    ],
    identityFor: given.identityFor ?? missing("identityFor"),
    endpoint: given.endpoint ?? missing("endpoint"),
    transport: given.transport ?? missing("transport"),
    callbackKey: given.callbackKey ?? missing("callbackKey"),
    routes: given.routes ?? (async () => null)
  };
}

/**
 * Install a fresh Slack gate, replacing whatever the last one was. `builtins:
 * null` installs one with none. `test/setup.ts` installs the default before
 * every case; a spec that needs other built-ins calls this itself.
 */
export function installSlackGate(
  config: { builtins?: ChannelBuiltins<SlackEnv> | null } = {}
): SlackGate {
  __resetGateForTests();
  const builtins =
    config.builtins === undefined ? fakeBuiltins() : config.builtins;
  return createSlackGate<SlackEnv>({
    options: TEST_GATE_OPTIONS,
    ...(builtins ? { builtins } : {})
  });
}

/**
 * Forget the public origin dispatch memoized, as the Slack specs did before
 * the memo moved into core. Core clears it only with the gate, so this
 * installs a fresh default one; `test/setup.ts` already does before every case.
 */
export function _resetIssuerCacheForTest(): void {
  installSlackGate();
}
