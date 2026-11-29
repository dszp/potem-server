// Durable Object twin of test-node/sync-source.test.ts: the same checks on DO SQLite.
import { describe, it, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { IndexCore } from "@potem/core/index/index-core";
import { runSyncSourceChecks } from "./_sync-source-checks";

describe("sync source (Durable Object)", () => {
  it("stores the source once and refuses sync on a mismatch", async () => {
    // A core can't be used outside the object that owns its storage, so every
    // check runs inside one object. The checks name a storage per scenario and
    // use each name in consecutive calls; a new name starts from empty storage.
    await runInDurableObject(env.TODO_INDEX_DO.getByName("sync-source"), async (_i, state) => {
      let current = "";
      const r = await runSyncSourceChecks(async (key, vars, withTokens = false) => {
        if (key !== current) {
          await state.storage.deleteAll();
          current = key;
        }
        await env.TODO_CACHE.delete("tokens:owner");
        if (withTokens) {
          await env.TODO_CACHE.put(
            "tokens:owner",
            JSON.stringify({ access_token: "a", refresh_token: "r", expires_at: 1, scope: "x", obtained_at: 1 }),
          );
        }
        const c = new IndexCore({
          sql: state.storage.sql,
          transact: (f) => state.storage.transactionSync(f),
          state: state.storage,
          alarms: state.storage,
          env: { ...(env as object), MS_CLIENT_SECRET: "test-secret", ...vars } as never,
        });
        c.bootstrap();
        return c;
      });
      await env.TODO_CACHE.delete("tokens:owner");
      await state.storage.deleteAlarm();
      for (const [name, ok] of Object.entries(r)) expect([name, ok]).toEqual([name, true]);
    });
  });
});
