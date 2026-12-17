import { describe, expect, it } from "vitest";
import { CHANNEL_CONTRACT_VERSION } from "@dynamicagents/gates-core";
import { slackChannel } from "../src/slack/channel.js";

describe("@dynamicagents/gates-core", () => {
  it("resolves inside workerd at the channel contract this package targets", () => {
    // A literal, not a reference: a channel here is written against one
    // contract, and a core that moved to another must fail this, not pass it.
    expect(CHANNEL_CONTRACT_VERSION).toBe(1);
  });

  it("is the contract the Slack adapter says it was written against", () => {
    // The adapter carries its own literal, which is what core's startup check
    // reads in a deployed gate. Against a core on another contract the two
    // differ, here and at that check.
    expect(slackChannel.contractVersion).toBe(CHANNEL_CONTRACT_VERSION);
  });
});
