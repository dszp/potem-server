// Durable Object twin of test-node/adapter-store.test.ts: the same checks on DO SQLite.
import { describe, it, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { IndexCore } from "@potem/core/index/index-core";
import { runAdapterChecks } from "./_adapter-checks";

describe("adapter credentials, scope and state (Durable Object)", () => {
  it("stores hashed credentials, per-adapter scope and state", async () => {
    // A core can't be used outside the object that owns its storage, so every
    // check runs inside one object; each make() starts from empty storage.
    await runInDurableObject(env.TODO_INDEX_DO.getByName("adapters"), async (_i, state) => {
      const r = await runAdapterChecks(async () => {
        await state.storage.deleteAll();
        const core = new IndexCore({
          sql: state.storage.sql,
          transact: (f) => state.storage.transactionSync(f),
          state: state.storage,
          alarms: state.storage,
          env: { ...(env as object), MS_CLIENT_SECRET: "test-secret" } as never,
        });
        core.bootstrap();
        return { core, sql: state.storage.sql };
      });
      await state.storage.deleteAlarm();
      for (const [name, ok] of Object.entries(r)) expect([name, ok]).toEqual([name, true]);
    });
  });
});
