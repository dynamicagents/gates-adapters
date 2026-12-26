import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

// A test-only Ed25519 key, so core can mint and publish without a secret. Its
// private half is public here on purpose: it signs nothing outside the specs.
const TEST_GATE_JWT_PRIVATE_KEY = JSON.stringify({
  crv: "Ed25519",
  d: "1xgbYpMkLQ7HSsmNt-fKKJq2UFstxDxuzpZ_30tl7bs",
  x: "HozhHMwqLW4u9YAyv3UBLj3tcQrLi9lUA335i3xdFE8",
  kty: "OKP",
  kid: "gw-test-1",
  alg: "EdDSA",
  use: "sig"
});

/**
 * Specs run inside workerd, not Node: an adapter runs in the deploying
 * gate's Worker, so its specs boot the same runtime. `test/worker.ts` is
 * the host Worker that owns the bindings `wrangler.jsonc` declares.
 */
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Nothing here needs a remote binding; left unset the pool would open a
      // remote connection per test file.
      remoteBindings: false,
      miniflare: {
        bindings: {
          GATE_JWT_PRIVATE_KEY: TEST_GATE_JWT_PRIVATE_KEY,
          SLACK_BOT_TOKEN: "xoxb-test-token",
          SLACK_SIGNING_SECRET: "test-signing-secret"
        }
      }
    })
  ],
  test: {
    setupFiles: ["./test/setup.ts"],
    include: ["src/**/*.spec.ts", "test/**/*.spec.ts"]
  }
});
