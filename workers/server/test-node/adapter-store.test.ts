// Adapter credentials, scope and state on node:sqlite, and the adapter entry
// through the Node host. The Durable Object twin is test/adapters.test.ts.
// (test-node/adapters.test.ts holds the Node host's port adapters, not these.)
import { readFileSync } from "node:fs";
import { describe, it, expect, afterEach, vi } from "vitest";
import { openDatabase, sqlDb, transactor } from "../src/hosts/node/sqlite-db";
import { stateStore } from "../src/hosts/node/state-store";
import { buildNodeEnv, type NodeEnv } from "../src/hosts/node/env";
import { createHandler } from "../src/hosts/node/http";
import { IndexCore } from "@potem/core/index/index-core";
import { runAdapterApiChecks, runAdapterChecks, runAdapterFeedChecks, runAdapterScopeRuleChecks, runAdapterWriteChecks } from "../test/_adapter-checks";
import { runAdapterRelayChecks } from "../test/_adapter-relay-checks";
import { runAdapterSelfChecks } from "../test/_adapter-self-checks";
import { ORIGIN } from "./_oauth-client";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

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

describe("the adapter entry and the public /api/v1 (node)", () => {
  const vars = {
    TIMEZONE: "UTC",
    OWNER_EMAIL: "test-owner@example.com",
    MS_TENANT_ID: "test-tenant",
    MS_CLIENT_ID: "test-client",
    MS_CLIENT_SECRET: "test-secret",
  };

  it("accepts pad_ credentials only through the adapter entry, with the route allowlist and scope", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const db = openDatabase(":memory:");
    const { env } = buildNodeEnv(db, vars);
    const handlers: ReturnType<typeof createHandler>[] = [];
    const handler = (e: NodeEnv) => {
      const h = createHandler(e, { publicOrigin: ORIGIN });
      handlers.push(h);
      return h;
    };
    const r = await runAdapterApiChecks({
      env,
      publicFetch: (e, req) => handler(e as NodeEnv).fetch(req),
      adapterFetch: (e, req) => handler(e as NodeEnv).adapterApi(req),
      principalOf: async (id) =>
        ((db.prepare("SELECT principal FROM applied_mutations WHERE mutation_id = ?").get(id) as { principal?: string } | undefined)
          ?.principal ?? null),
    });
    for (const h of handlers) await h.drain();
    for (const [name, ok] of Object.entries(r)) expect([name, ok]).toEqual([name, true]);
  });

  it("adapter writes, ownership and the owner's protections", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const db = openDatabase(":memory:");
    const { env } = buildNodeEnv(db, vars);
    const handlers: ReturnType<typeof createHandler>[] = [];
    const handler = (e: NodeEnv) => {
      const h = createHandler(e, { publicOrigin: ORIGIN });
      handlers.push(h);
      return h;
    };
    const r = await runAdapterWriteChecks({
      env,
      publicFetch: (e, req) => handler(e as NodeEnv).fetch(req),
      adapterFetch: (e, req) => handler(e as NodeEnv).adapterApi(req),
      principalOf: async () => null,
    });
    for (const h of handlers) await h.drain();
    expect(Object.entries(r).filter(([, ok]) => !ok).map(([name]) => name)).toEqual([]);
  }, 15_000);

  it("the feed's source, the adapter's feed and comments in the Graph body", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const db = openDatabase(":memory:");
    const { env } = buildNodeEnv(db, vars);
    const handlers: ReturnType<typeof createHandler>[] = [];
    const handler = (e: NodeEnv) => {
      const h = createHandler(e, { publicOrigin: ORIGIN });
      handlers.push(h);
      return h;
    };
    const r = await runAdapterFeedChecks({
      env,
      publicFetch: (e, req) => handler(e as NodeEnv).fetch(req),
      adapterFetch: (e, req) => handler(e as NodeEnv).adapterApi(req),
      principalOf: async () => null,
    });
    for (const h of handlers) await h.drain();
    expect(Object.entries(r).filter(([, ok]) => !ok).map(([name]) => name)).toEqual([]);
  }, 15_000);

  it("the owner's settings relay under /adapters", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const db = openDatabase(":memory:");
    const { env } = buildNodeEnv(db, vars);
    const handlers: ReturnType<typeof createHandler>[] = [];
    const handler = (e: NodeEnv) => {
      const h = createHandler(e, { publicOrigin: ORIGIN });
      handlers.push(h);
      return h;
    };
    const r = await runAdapterRelayChecks({
      env,
      publicFetch: (e, req) => handler(e as NodeEnv).fetch(req),
      adapterFetch: (e, req) => handler(e as NodeEnv).adapterApi(req),
      principalOf: async () => null,
    });
    for (const h of handlers) await h.drain();
    expect(Object.entries(r).filter(([, ok]) => !ok).map(([name]) => name)).toEqual([]);
  }, 15_000);

  it("the Node host's adapter transport answers 503 until an adapter registers, then reaches it in process", async () => {
    const { env, registerAdapter } = buildNodeEnv(openDatabase(":memory:"), vars);
    const transport = env.adapterTransport!;
    await expect(transport("example", new Request("https://adapter.internal/settings"))).rejects.toThrow();
    const seen: string[] = [];
    registerAdapter("example", async (req) => (seen.push(req.url), Response.json({ ok: true })));
    const res = await transport("example", new Request("https://adapter.internal/settings"));
    expect([res.status, seen]).toEqual([200, ["https://adapter.internal/settings"]]);
    await expect(transport("other_one", new Request("https://adapter.internal/settings"))).rejects.toThrow();
  });

  it("the adapter's self-report and /sync/info", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const db = openDatabase(":memory:");
    const { env } = buildNodeEnv(db, vars);
    const handlers: ReturnType<typeof createHandler>[] = [];
    const handler = (e: NodeEnv) => {
      const h = createHandler(e, { publicOrigin: ORIGIN });
      handlers.push(h);
      return h;
    };
    const r = await runAdapterSelfChecks({
      env,
      publicFetch: (e, req) => handler(e as NodeEnv).fetch(req),
      adapterFetch: (e, req) => handler(e as NodeEnv).adapterApi(req),
      principalOf: async () => null,
    });
    for (const h of handlers) await h.drain();
    expect(Object.entries(r).filter(([, ok]) => !ok).map(([name]) => name)).toEqual([]);
  }, 15_000);

  it("checks each mutation against the adapter's scope and ownership", async () => {
    for (const [name, ok] of Object.entries(await runAdapterScopeRuleChecks())) expect([name, ok]).toEqual([name, true]);
  });

  it("a pad_ token on the Node socket upgrade is refused before the index", async () => {
    const { env } = buildNodeEnv(openDatabase(":memory:"), vars);
    let calls = 0;
    const e = { ...env, ownerIndex: () => (calls++, env.ownerIndex()) } as NodeEnv;
    const h = createHandler(e, { publicOrigin: ORIGIN });
    expect(await h.authorizeSocket(new Headers({ authorization: `Bearer pad_${"A".repeat(43)}` }))).toBeNull();
    expect(calls).toBe(0);
  });

  it("the Worker exports AdapterApi, its adapter entry", () => {
    // worker.ts pulls in the MCP SDK, which the workers pool can't load, so
    // the export is checked in its source; test/adapters.test.ts checks the
    // class itself.
    const src = readFileSync(new URL("../src/hosts/cloudflare/worker.ts", import.meta.url).pathname, "utf8");
    expect(src).toMatch(/^export \{[^}]*\bAdapterApi\b[^}]*\};?$/m);
    expect(src).toMatch(/^import \{ AdapterApi \} from "\.\/adapter-api";$/m);
  });
});
