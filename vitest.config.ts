import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

// The database the deploying gate's migrations produce, Slack tables
// included: gates-core's published fixture, which slack-gate's
// `scripts/export-core-schema.mjs` regenerates and diffs against its
// migrations. Read here, in Node, and bound into the pool for
// `test/helpers/storage.ts`.
const schemaSql = readFileSync(
  createRequire(import.meta.url).resolve(
    "@dynamicagents/gates-core/testing/schema.sql"
  ),
  "utf8"
);

// A test-only Ed25519 key, so core can mint and publish without a secret. Its
// private half is public here on purpose: it signs nothing outside the specs.
const TEST_GATEKEEPER_JWT_PRIVATE_KEY = JSON.stringify({
  crv: "Ed25519",
  d: "1xgbYpMkLQ7HSsmNt-fKKJq2UFstxDxuzpZ_30tl7bs",
  x: "HozhHMwqLW4u9YAyv3UBLj3tcQrLi9lUA335i3xdFE8",
  kty: "OKP",
  kid: "gw-test-1",
  alg: "EdDSA",
  use: "sig"
});

/**
 * Specs run inside workerd, not Node: a channel runs in the deploying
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
          TEST_SCHEMA_SQL: schemaSql,
          GATEKEEPER_JWT_PRIVATE_KEY: TEST_GATEKEEPER_JWT_PRIVATE_KEY,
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
