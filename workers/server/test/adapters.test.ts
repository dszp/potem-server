// Durable Object twin of test-node/adapter-store.test.ts: the same checks on DO SQLite.
import { describe, it, expect, afterEach, vi } from "vitest";
import { env, runInDurableObject, createExecutionContext } from "cloudflare:test";
import { WorkerEntrypoint } from "cloudflare:workers";
import { IndexCore } from "@potem/core/index/index-core";
import { OWNER_DO_NAME } from "@potem/core/index/sql";
import { handleAdapterApi } from "@potem/core/adapters/auth";
import { appEnv } from "../src/hosts/cloudflare/env";
import { AdapterApi } from "../src/hosts/cloudflare/adapter-api";
import { oauthFront } from "../src/hosts/shared/oauth";
import { runAdapterApiChecks, runAdapterChecks, runAdapterScopeRuleChecks, runAdapterWriteChecks } from "./_adapter-checks";
import { runAdapterRelayChecks } from "./_adapter-relay-checks";
import { runAdapterSelfChecks } from "./_adapter-self-checks";
import { cloudflareAdapterTransport } from "../src/hosts/cloudflare/adapter-transport";
import { ORIGIN } from "../test-node/_oauth-client";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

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
  }, 15_000);
});

describe("the adapter entry and the public /api/v1 (workers)", () => {
  it("accepts pad_ credentials only through the adapter entry, with the route allowlist and scope", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const raw = env as unknown as Env;
    const r = await runAdapterApiChecks({
      // The pool's bindings turn My Day on; these checks need it off.
      env: { ...appEnv(raw), ENABLE_MY_DAY: "false" },
      publicFetch: (e, req) =>
        oauthFront<Env>({ origin: ORIGIN, toAppEnv: () => e, mcpHandler: { fetch: async () => new Response("mcp") } }).fetch(
          req,
          raw,
          createExecutionContext(),
        ),
      adapterFetch: (e, req) => handleAdapterApi(req, e, createExecutionContext()),
      principalOf: (id) =>
        runInDurableObject(env.TODO_INDEX_DO.getByName(OWNER_DO_NAME), async (_i, state) => {
          const row = state.storage.sql.exec<{ principal: string }>("SELECT principal FROM applied_mutations WHERE mutation_id = ?", id).toArray()[0];
          return row?.principal ?? null;
        }),
    });
    for (const [name, ok] of Object.entries(r)) expect([name, ok]).toEqual([name, true]);
  }, 15_000);

  it("adapter writes, ownership and the owner's protections", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const raw = env as unknown as Env;
    const r = await runAdapterWriteChecks({
      env: { ...appEnv(raw), ENABLE_MY_DAY: "false" },
      publicFetch: (e, req) =>
        oauthFront<Env>({ origin: ORIGIN, toAppEnv: () => e, mcpHandler: { fetch: async () => new Response("mcp") } }).fetch(
          req,
          raw,
          createExecutionContext(),
        ),
      adapterFetch: (e, req) => handleAdapterApi(req, e, createExecutionContext()),
      principalOf: async () => null,
    });
    expect(Object.entries(r).filter(([, ok]) => !ok).map(([name]) => name)).toEqual([]);
  }, 15_000);

  it("the owner's settings relay under /adapters", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const raw = env as unknown as Env;
    const r = await runAdapterRelayChecks({
      env: { ...appEnv(raw), ENABLE_MY_DAY: "false" },
      publicFetch: (e, req) =>
        oauthFront<Env>({ origin: ORIGIN, toAppEnv: () => e, mcpHandler: { fetch: async () => new Response("mcp") } }).fetch(
          req,
          raw,
          createExecutionContext(),
        ),
      adapterFetch: (e, req) => handleAdapterApi(req, e, createExecutionContext()),
      principalOf: async () => null,
    });
    expect(Object.entries(r).filter(([, ok]) => !ok).map(([name]) => name)).toEqual([]);
  }, 15_000);

  it("the Cloudflare adapter transport calls the ADAPTER_<ID> service binding, and fails without one", async () => {
    const seen: string[] = [];
    const binding = { fetch: async (req: Request) => (seen.push(req.url), Response.json({ ok: true })) };
    const transport = cloudflareAdapterTransport({ ADAPTER_EXAMPLE: binding } as unknown as Env);
    const res = await transport("example", new Request("https://adapter.internal/actions/pause", { method: "POST" }));
    expect([res.status, seen]).toEqual([200, ["https://adapter.internal/actions/pause"]]);
    await expect(transport("other_one", new Request("https://adapter.internal/settings"))).rejects.toThrow();
    expect(appEnv(env as unknown as Env).adapterTransport).toBeTypeOf("function");
  });

  it("the adapter's self-report and /sync/info", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const raw = env as unknown as Env;
    const r = await runAdapterSelfChecks({
      env: { ...appEnv(raw), ENABLE_MY_DAY: "false" },
      publicFetch: (e, req) =>
        oauthFront<Env>({ origin: ORIGIN, toAppEnv: () => e, mcpHandler: { fetch: async () => new Response("mcp") } }).fetch(
          req,
          raw,
          createExecutionContext(),
        ),
      adapterFetch: (e, req) => handleAdapterApi(req, e, createExecutionContext()),
      principalOf: async () => null,
    });
    expect(Object.entries(r).filter(([, ok]) => !ok).map(([name]) => name)).toEqual([]);
  }, 15_000);

  it("checks each mutation against the adapter's scope and ownership", async () => {
    for (const [name, ok] of Object.entries(await runAdapterScopeRuleChecks())) expect([name, ok]).toEqual([name, true]);
  });

  it("AdapterApi is a WorkerEntrypoint whose fetch is the adapter entry", async () => {
    expect(AdapterApi.prototype instanceof WorkerEntrypoint).toBe(true);
    const api = new AdapterApi(createExecutionContext(), { ...(env as unknown as Env), ADAPTERS: "" });
    const res = await api.fetch(new Request(`${ORIGIN}/api/v1/sync/changes`, { headers: { authorization: `Bearer pad_${"A".repeat(43)}` } }));
    expect(res.status).toBe(404);
  });
});
