import { beforeEach } from "vitest";
import { clearJwksCache } from "@dynamicagents/gates-core/testing";
import { installSlackGate } from "./helpers/gate.js";

// Module state every spec starts without, whatever it tests. A spec file
// shares one isolate across its cases, so the JWKS cache would carry one case's
// stubbed keys into the next, and one case's gate would answer the next. Every
// case gets a fresh Slack gate, the way the deploying entry module installs
// one in every isolate. Storage is the exception: wiping it costs real time, so
// a spec that touches it declares `useStorageReset()` itself.
beforeEach(() => {
  clearJwksCache();
  installSlackGate();
});
