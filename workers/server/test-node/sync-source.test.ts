// Stored sync source on node:sqlite, plus the Node host's /health in a mismatch.
import { describe, it, expect } from "vitest";
import { openDatabase, sqlDb, transactor } from "../src/hosts/node/sqlite-db";
import { stateStore } from "../src/hosts/node/state-store";
import { buildNodeEnv, prepareNodeEnv } from "../src/hosts/node/env";
import { createHandler } from "../src/hosts/node/http";
import { IndexCore } from "@potem/core/index/index-core";
import { runSyncSourceChecks } from "../test/_sync-source-checks";

function memoryKv() {
  const m = new Map<string, string>();
  return {
    get: async (k: string, t?: string) => (m.has(k) ? (t === "json" ? JSON.parse(m.get(k)!) : m.get(k)) : null),
    put: async (k: string, v: string) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
  };
}

const TOKENS = { access_token: "a", refresh_token: "r", expires_at: 1, scope: "x", obtained_at: 1 };

describe("sync source (node)", async () => {
  const dbs = new Map<string, ReturnType<typeof openDatabase>>();
  const r = await runSyncSourceChecks(async (key, vars, withTokens) => {
    if (!dbs.has(key)) dbs.set(key, openDatabase(":memory:"));
    const db = dbs.get(key)!;
    const state = stateStore(db);
    const kv = memoryKv();
    if (withTokens) await kv.put("tokens:owner", JSON.stringify(TOKENS));
    const env = { TIMEZONE: "UTC", OWNER_EMAIL: "o@example.com", MS_CLIENT_SECRET: "test-secret", TODO_CACHE: kv, ...vars } as never;
    const c = new IndexCore({ sql: sqlDb(db), transact: transactor(db), state, alarms: state, env });
    c.bootstrap();
    return c;
  });
  for (const [name, ok] of Object.entries(r)) it(`sync source: ${name}`, () => expect(ok).toBe(true));
});

const ORIGIN = "https://todo.example.com";
const vars = {
  MS_TENANT_ID: "tenant",
  MS_CLIENT_ID: "client",
  MS_CLIENT_SECRET: "test-secret",
  OWNER_EMAIL: "owner@example.com",
};

describe("sync source at startup (node)", () => {
  it("sync source: a sign-in right after startup does not turn an empty standalone index into graph", async () => {
    const { env, core } = await prepareNodeEnv(openDatabase(":memory:"), { ...vars, SYNC_SOURCE: "standalone" });
    await env.TODO_CACHE.put("tokens:owner", JSON.stringify(TOKENS));
    await core.clearReauth(); // what the sign-in callback does; it calls ensureSyncing()
    expect(await core.syncSource()).toEqual({ stored: "standalone", configured: "standalone", mismatch: false });
  });

  it("sync source: an empty index that already has tokens is decided graph", async () => {
    const db = openDatabase(":memory:");
    const { env, core } = buildNodeEnv(db, { ...vars, SYNC_SOURCE: "standalone" });
    await env.TODO_CACHE.put("tokens:owner", JSON.stringify(TOKENS));
    expect(await core.syncSource()).toEqual({ stored: "graph", configured: "standalone", mismatch: true });
  });
});

describe("sync source /health (node)", () => {
  it("sync source: answers ok with the source when it matches", async () => {
    const { env } = buildNodeEnv(openDatabase(":memory:"), vars);
    const res = await createHandler(env, { publicOrigin: ORIGIN }).fetch(new Request("http://localhost/health"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, source: "graph" });
  });

  it("sync source: answers 503 sync_source_mismatch when the variable disagrees", async () => {
    const db = openDatabase(":memory:");
    const first = buildNodeEnv(db, { ...vars, SYNC_SOURCE: "standalone" });
    await first.core.syncSource();
    const { env } = buildNodeEnv(db, vars);
    const res = await createHandler(env, { publicOrigin: ORIGIN }).fetch(new Request("http://localhost/health"));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      ok: false,
      error: "sync_source_mismatch",
      stored: "standalone",
      configured: "graph",
    });
  });
});

describe("/health when the index can't answer (node)", () => {
  it("answers 503 index_unavailable instead of throwing", async () => {
    const { env } = buildNodeEnv(openDatabase(":memory:"), vars);
    const broken = { ...env, ownerIndex: () => ({ syncSource: () => Promise.reject(new Error("index down")) }) } as unknown as typeof env;
    const res = await createHandler(broken, { publicOrigin: ORIGIN }).fetch(new Request("http://localhost/health"));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, service: "mstodo-mcp", host: "node", error: "index_unavailable" });
  });
});
