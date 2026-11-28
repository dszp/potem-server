// Local mode on node:sqlite: the shared sync API checks, plus the MCP write
// tools (the MCP SDK runs only in the node project).
import { describe, it, expect, vi, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { openDatabase, sqlDb, transactor } from "../src/hosts/node/sqlite-db";
import { stateStore } from "../src/hosts/node/state-store";
import { prepareNodeEnv } from "../src/hosts/node/env";
import { IndexCore } from "@potem/core/index/index-core";
import type { AppEnv } from "@potem/core/ports";
import { SCOPES, storeTokens } from "@potem/core/auth/microsoft";
import { createMcpServer } from "@potem/core/mcp/server";
import { registerTools } from "@potem/core/mcp/register-tools";
import { runLocalModeChecks } from "../test/_local-mode-checks";
import { memoryBlobs } from "./_memory-blobs";

function memoryKv() {
  const m = new Map<string, string>();
  return {
    get: async (k: string, t?: string) => (m.has(k) ? (t === "json" ? JSON.parse(m.get(k)!) : m.get(k)) : null),
    put: async (k: string, v: string) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
  };
}

describe("local mode (node)", async () => {
  const dbs = new Map<string, { db: ReturnType<typeof openDatabase>; env: AppEnv }>();
  const r = await runLocalModeChecks(async (key, vars) => {
    if (!dbs.has(key)) {
      const env = {
        TIMEZONE: "UTC", OWNER_EMAIL: "o@example.com", MS_CLIENT_SECRET: "test-secret",
        TODO_CACHE: memoryKv(), BLOBS: memoryBlobs().store, ...vars,
      } as unknown as AppEnv;
      dbs.set(key, { db: openDatabase(":memory:"), env });
    }
    const { db, env } = dbs.get(key)!;
    const state = stateStore(db);
    const core = new IndexCore({ sql: sqlDb(db), transact: transactor(db), state, alarms: state, env });
    core.bootstrap();
    return { core, env };
  });
  for (const [name, ok] of Object.entries(r)) it(`local mode: ${name}`, () => expect(ok).toBe(true));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("local mode MCP (node)", () => {
  it("local mode: MCP create_task and update_task work in local mode", async () => {
    const { env, core } = await prepareNodeEnv(openDatabase(":memory:"), {
      TIMEZONE: "America/New_York",
      MS_TENANT_ID: "test-tenant",
      MS_CLIENT_ID: "test-client",
      MS_CLIENT_SECRET: "test-secret",
      OWNER_EMAIL: "test-owner@example.com",
      SYNC_SOURCE: "local",
    });
    expect((await core.syncSource()).stored).toBe("local");
    // The tool preflight still wants Microsoft tokens; seeded after the source
    // is decided, so the index stays local.
    await storeTokens(env, { access_token: "a", refresh_token: "r", expires_at: Date.now() + 3_600_000, scope: SCOPES, obtained_at: Date.now() });
    await core.applyLocal({ op: "list.create", sid: "0".repeat(31) + "1", name: "Errands" });
    const fetched: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      fetched.push(String(input));
      throw new Error("local mode must not call fetch");
    }));
    const server = createMcpServer();
    registerTools(server, { env });
    const client = new Client({ name: "t", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
      return { isError: res.isError ?? false, result: JSON.parse(res.content[0].text) as Record<string, any> };
    };
    const created = await call("create_task", { list: "Errands", title: "Buy stamps", due: "2026-12-01", importance: "high" });
    expect(created).toMatchObject({ isError: false, result: { ok: true, task: { title: "Buy stamps", importance: "high" } } });
    const taskId = created.result.task.id as string;
    expect(taskId).toMatch(/^[0-9a-f]{32}$/);
    const updated = await call("update_task", { list: "Errands", task_id: taskId, title: "Buy stamps and envelopes", status: "completed" });
    expect(updated).toMatchObject({ isError: false, result: { ok: true, task: { id: taskId, title: "Buy stamps and envelopes", status: "completed" } } });
    expect(core.syncTask(taskId)?.data).toMatchObject({ title: "Buy stamps and envelopes", status: "completed" });
    expect(fetched).toEqual([]);
  });
});
