import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";
import { cloudflarePool, cloudflareTest } from "@cloudflare/vitest-plugin";

const poolOptions = {
  main: "workers/server/test/_test-worker.ts",
  // Use the committed example config so `pnpm test` runs on a fresh clone without
  // a deployment's rendered config. miniflare ignores account_id / KV IDs
  // (it simulates bindings locally), so the placeholders are fine for tests.
  wrangler: { configPath: "./workers/server/wrangler.example.jsonc" },
  miniflare: {
    kvNamespaces: ["OAUTH_KV", "TODO_CACHE"],
    compatibilityFlags: ["nodejs_compat"],
    bindings: {
      TIMEZONE: "America/New_York",
      DELTA_SYNC_INTERVAL_MIN: "15",
      LIST_METADATA_SOFT_TTL_SEC: "900",
      OWNER_EMAIL: "test-owner@example.com",
      // Pinned so a developer's .dev.vars (which the pool also loads) can't leak in.
      OWNER_OBJECT_ID: "",
      MS_TENANT_ID: "test-tenant",
      MS_CLIENT_ID: "test-client",
      MS_CLIENT_SECRET: "test-secret",
      SERVICE_BASE_URL: "https://mstodo-mcp.example.workers.dev",
      ENABLE_TASK_SUBSCRIPTIONS: "true",
      ENABLE_CHECKLIST_CACHE: "true",
      ENABLE_MY_DAY: "true",
    },
  },
};

// The Ninety adapter Worker (workers/adapter-ninety), on the same pool. Its
// example config binds SERVER to a server Worker that isn't in the pool, so the
// tests bind it to a stand-in that has an AdapterApi entrypoint and records
// what it is sent (read back through SERVER at /__log; see
// workers/adapter-ninety/test/_stand-in-server.ts).
const standInServer = readFileSync(new URL("./workers/adapter-ninety/test/_stand-in-server.js", import.meta.url), "utf8");
const adapterPoolOptions = {
  main: "workers/adapter-ninety/src/worker.ts",
  wrangler: { configPath: "./workers/adapter-ninety/wrangler.example.jsonc" },
  miniflare: {
    workers: [{ name: "stand-in-server", modules: true, script: standInServer, compatibilityDate: "2026-05-01" }],
    serviceBindings: { SERVER: { name: "stand-in-server", entrypoint: "AdapterApi" } },
    bindings: { ADAPTER_SEAL_KEY: "test-seal-key-not-real-0123456789abcdef-padding" },
  },
};

const coreAlias = { "@potem/core": new URL("./packages/core", import.meta.url).pathname };
const packageAliases = {
  ...coreAlias,
  "@potem/ninety": new URL("./packages/ninety", import.meta.url).pathname,
  "@potem/adapters": new URL("./packages/adapters", import.meta.url).pathname,
};

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [cloudflareTest(poolOptions)],
        resolve: { alias: packageAliases },
        test: {
          name: "workers",
          include: ["workers/server/test/**/*.test.ts"],
          pool: cloudflarePool(poolOptions),
        },
      },
      {
        plugins: [cloudflareTest(adapterPoolOptions)],
        resolve: { alias: packageAliases },
        test: {
          name: "adapter",
          include: ["workers/adapter-ninety/test/**/*.test.ts"],
          pool: cloudflarePool(adapterPoolOptions),
        },
      },
      {
        test: {
          name: "node",
          include: ["workers/server/test-node/**/*.test.ts", "scripts/deployment/test/**/*.test.ts", "scripts/test/**/*.test.ts", "packages/ninety/**/*.test.ts", "packages/adapters/**/*.test.ts"],
          environment: "node",
          pool: "forks",
          // node_modules are externalized (loaded by Node, not Vite), which
          // would bypass the alias below; inline the OAuth library so its
          // `cloudflare:workers` import goes through it.
          server: { deps: { inline: ["@cloudflare/workers-oauth-provider"] } },
        },
        resolve: {
          alias: {
            ...packageAliases,
            "cloudflare:workers": new URL("./workers/server/src/hosts/node/cloudflare-workers-shim.ts", import.meta.url).pathname,
          },
        },
      },
      {
        test: {
          name: "web",
          include: ["workers/web/**/*.test.ts"],
          environment: "node",
        },
        resolve: { alias: packageAliases },
      },
    ],
  },
});
