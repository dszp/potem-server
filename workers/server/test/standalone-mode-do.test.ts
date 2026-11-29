// Durable Object twin of test-node/standalone-mode.test.ts: the same checks on DO SQLite.
import { describe, it, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { IndexCore } from "@potem/core/index/index-core";
import type { AppEnv } from "@potem/core/ports";
import { runStandaloneModeChecks } from "./_standalone-mode-checks";

describe("standalone mode (Durable Object)", () => {
  it("the sync API runs on the index alone", async () => {
    // A core can't be used outside the object that owns its storage, so every
    // check runs inside one object; a new key starts from empty storage.
    await runInDurableObject(env.TODO_INDEX_DO.getByName("standalone-mode"), async (_i, state) => {
      let current = "";
      const r = await runStandaloneModeChecks(async (key, vars) => {
        if (key !== current) {
          await state.storage.deleteAll();
          current = key;
        }
        await env.TODO_CACHE.delete("tokens:owner");
        const appEnv = { ...(env as object), MS_CLIENT_SECRET: "test-secret", ...vars } as unknown as AppEnv;
        const core = new IndexCore({
          sql: state.storage.sql,
          transact: (f) => state.storage.transactionSync(f),
          state: state.storage,
          alarms: state.storage,
          env: appEnv,
        });
        core.bootstrap();
        return { core, env: appEnv };
      });
      await state.storage.deleteAlarm();
      for (const [name, ok] of Object.entries(r)) expect([name, ok]).toEqual([name, true]);
    });
  });
});
