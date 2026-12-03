// Adapter credentials, scope and state on node:sqlite. The Durable Object twin is
// test/adapters.test.ts. (test-node/adapters.test.ts holds the Node host's port
// adapters, not these.)
import { describe, it, expect } from "vitest";
import { openDatabase, sqlDb, transactor } from "../src/hosts/node/sqlite-db";
import { stateStore } from "../src/hosts/node/state-store";
import { buildNodeEnv } from "../src/hosts/node/env";
import { IndexCore } from "@potem/core/index/index-core";
import { runAdapterChecks } from "../test/_adapter-checks";

function memoryKv() {
  const m = new Map<string, string>();
  return {
    get: async (k: string, t?: string) => (m.has(k) ? (t === "json" ? JSON.parse(m.get(k)!) : m.get(k)) : null),
    put: async (k: string, v: string) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
  };
}

describe("adapter credentials, scope and state (node)", async () => {
  const r = await runAdapterChecks(async () => {
    const db = openDatabase(":memory:");
    const state = stateStore(db);
    const env = { TIMEZONE: "UTC", OWNER_EMAIL: "o@example.com", MS_CLIENT_SECRET: "test-secret", TODO_CACHE: memoryKv() } as never;
    const core = new IndexCore({ sql: sqlDb(db), transact: transactor(db), state, alarms: state, env });
    core.bootstrap();
    return { core, sql: sqlDb(db) };
  });
  for (const [name, ok] of Object.entries(r)) it(`adapters: ${name}`, () => expect(ok).toBe(true));
});

describe("adapter methods through the Node host's index surface", () => {
  it("reach the in-process core and return promises", async () => {
    const vars = { MS_TENANT_ID: "t", MS_CLIENT_ID: "c", MS_CLIENT_SECRET: "test-secret", OWNER_EMAIL: "owner@example.com" };
    const { env } = buildNodeEnv(openDatabase(":memory:"), vars);
    const index = env.ownerIndex();
    const { token, pendingHash } = await index.mintAdapterCredential("example");
    await index.commitAdapterCredential("example", pendingHash);
    expect(await index.adapterForCredential(token)).toBe("example");
    await index.deleteAdapter("example");
    expect(await index.adapterForCredential(token)).toBeNull();
  });

  it("reads ADAPTERS from the host's variables", () => {
    const vars = { MS_TENANT_ID: "t", MS_CLIENT_ID: "c", MS_CLIENT_SECRET: "test-secret", OWNER_EMAIL: "owner@example.com", ADAPTERS: "[]" };
    expect(buildNodeEnv(openDatabase(":memory:"), vars).env.ADAPTERS).toBe("[]");
  });
});
