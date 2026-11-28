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
import { createMcpServer } from "@potem/core/mcp/server";
import { registerTools } from "@potem/core/mcp/register-tools";
import { handleDownload } from "@potem/core/upload/download-handler";
import { handleUpload } from "@potem/core/upload/handler";
import { handleWebhook } from "@potem/core/subscriptions/webhook-handler";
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

  it("local mode: MCP attachment tools use the index and the blob store", async () => {
    const blobs = memoryBlobs();
    const { env, core } = await prepareNodeEnv(openDatabase(":memory:"), {
      TIMEZONE: "UTC", MS_TENANT_ID: "t", MS_CLIENT_ID: "c", MS_CLIENT_SECRET: "test-secret",
      OWNER_EMAIL: "test-owner@example.com", SYNC_SOURCE: "local", SERVICE_BASE_URL: "https://todo.example.com",
    }, blobs.store);
    const [L, T, A] = ["1", "2", "3"].map((n) => n.padStart(32, "0"));
    await core.applyLocal({ op: "list.create", sid: L, name: "Errands" });
    await core.applyLocal({ op: "task.create", sid: T, list: L, fields: { title: "Hold file" }, order: new Date().toISOString(), now_ms: Date.now() });
    // The /upload link a minted token opens: no Microsoft call, the blob store gets the file.
    const fetched: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      fetched.push(String(input));
      throw new Error("local mode must not call fetch");
    }));
    const server = createMcpServer();
    registerTools(server, { env });
    const client = new Client({ name: "t", version: "0" });
    const [x, y] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(x), client.connect(y)]);
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ type: string; text: string }>; isError?: boolean };
      return { isError: res.isError ?? false, result: JSON.parse(res.content[0].text) as Record<string, any> };
    };

    const link = await call("create_upload_link", { list: "Errands", task_id: T, filename: "plan.txt" });
    expect(link.result).toMatchObject({ ok: true, task_id: T });
    const token = new URL(link.result.upload_url).searchParams.get("t")!;
    const form = new FormData();
    form.set("file", new File(["the plan"], "plan.txt", { type: "text/plain" }));
    const posted = await handleUpload(new Request(`https://todo.example.com/upload?t=${encodeURIComponent(token)}`, { method: "POST", body: form }), env);
    const postedBody = (await posted!.json()) as { ok: boolean; files: Array<{ attachment_id: string; status: string }> };
    expect(postedBody).toMatchObject({ ok: true, files: [{ status: "attached" }] });
    const attId = postedBody.files[0].attachment_id;
    expect(blobs.objects.has(`attachments/${attId}`)).toBe(true);

    const got = await call("get_attachment", { list: "Errands", task_id: T, attachment_id: attId });
    expect(got.result).toMatchObject({ ok: true, attachment: { id: attId, name: "plan.txt", size: 8 } });
    expect(Buffer.from(got.result.attachment.contentBytes, "base64").toString()).toBe("the plan");

    const mint = await call("mint_download_link", { list: "Errands", task_id: T, attachment_id: attId });
    expect(mint.result).toMatchObject({ ok: true, filename: "plan.txt", size: 8 });
    const dl = await handleDownload(new Request(mint.result.download_url), env);
    expect(dl!.status).toBe(200);
    expect(await dl!.text()).toBe("the plan");

    expect((await call("get_attachment", { list: "Errands", task_id: T, attachment_id: A })).result).toMatchObject({ ok: false, reason: "attachment_not_found" });
    const removed = await call("remove_attachment", { list: "Errands", task_id: T, attachment_id: attId });
    expect(removed.result).toMatchObject({ ok: true, attachment_id: attId });
    expect(blobs.objects.has(`attachments/${attId}`)).toBe(false);
    expect(core.syncTask(T)?.data.attachments).toEqual([]);
    expect(fetched).toEqual([]);

    // Without a blob store the four tools say so.
    (env as { BLOBS?: unknown }).BLOBS = undefined;
    for (const [name, args] of [
      ["create_upload_link", { list: "Errands", task_id: T }],
      ["get_attachment", { list: "Errands", task_id: T, attachment_id: A }],
      ["remove_attachment", { list: "Errands", task_id: T, attachment_id: A }],
      ["mint_download_link", { list: "Errands", task_id: T, attachment_id: A }],
    ] as const) {
      expect([name, (await call(name, { ...args })).result.reason]).toEqual([name, "attachments_unavailable"]);
    }
  });
});

describe("local mode: the Microsoft machinery is off (node)", () => {
  async function localHarness(vars: Record<string, string> = {}) {
    const { env, core } = await prepareNodeEnv(openDatabase(":memory:"), {
      TIMEZONE: "America/New_York",
      MS_TENANT_ID: "test-tenant",
      MS_CLIENT_ID: "test-client",
      MS_CLIENT_SECRET: "test-secret",
      OWNER_EMAIL: "test-owner@example.com",
      SYNC_SOURCE: "local",
      ...vars,
    });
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
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
      return { isError: res.isError ?? false, result: JSON.parse(res.content[0].text) as Record<string, any> };
    };
    return { env, core, call, fetched };
  }

  it("webhook answers 404 in local mode", async () => {
    const { env, fetched } = await localHarness();
    const waited: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void waited.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
    const post = new Request("https://todo.example.com/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: [{ subscriptionId: "SUB1", clientState: "x" }] }),
    });
    expect((await handleWebhook(post, env, ctx))!.status).toBe(404);
    expect((await handleWebhook(new Request("https://todo.example.com/webhook"), env, ctx))!.status).toBe(404);
    expect(waited).toEqual([]);
    expect(fetched).toEqual([]);
  });

  it("resync, subscription_status, recreate_subscriptions answer unavailable_in_local_mode", async () => {
    const { call, fetched } = await localHarness();
    for (const name of ["resync", "subscription_status", "recreate_subscriptions"]) {
      expect([name, await call(name)]).toEqual([name, { isError: true, result: expect.objectContaining({ ok: false, reason: "unavailable_in_local_mode" }) }]);
    }
    expect(fetched).toEqual([]);
  });

  it("sync_status reports the source and counts, whoami the owner, with no Graph resources or /me call", async () => {
    const { core, call, fetched } = await localHarness();
    await core.applyLocal({ op: "list.create", sid: "0".repeat(31) + "1", name: "Errands" });
    const status = await call("sync_status");
    expect(status.result).toMatchObject({ ok: true, source: "local", totals: { lists: 1, tasks: 0 } });
    expect(status.result).not.toHaveProperty("resources");
    expect(status.result).not.toHaveProperty("notifications");
    const who = await call("whoami");
    expect(who.result).toMatchObject({ ok: true, source: "local", mail: "test-owner@example.com" });
    expect(fetched).toEqual([]);
  });

  it("read tools work with no tokens stored", async () => {
    const { core, call, fetched } = await localHarness();
    const [L, T] = ["1", "2"].map((n) => n.padStart(32, "0"));
    await core.applyLocal({ op: "list.create", sid: L, name: "Errands" });
    await core.applyLocal({ op: "task.create", sid: T, list: L, fields: { title: "Buy stamps" }, order: new Date().toISOString(), now_ms: Date.now() });
    const lists = await call("list_lists");
    expect(lists).toMatchObject({ isError: false });
    expect(JSON.stringify(lists.result)).toContain("Errands");
    const q = await call("query_tasks", {});
    expect(q.isError).toBe(false);
    expect(JSON.stringify(q.result)).toContain("Buy stamps");
    const found = await call("search_tasks", { query: "stamps" });
    expect(found.isError).toBe(false);
    expect(JSON.stringify(found.result)).toContain("Buy stamps");
    const myDay = await call("list_my_day_tasks", {});
    expect(myDay.isError).toBe(false);
    expect(fetched).toEqual([]);
  });

  it("My Day tools run without ENABLE_MY_DAY or a Substrate token", async () => {
    const { core, call, fetched } = await localHarness({ ENABLE_MY_DAY: "false" });
    const [L, T] = ["1", "2"].map((n) => n.padStart(32, "0"));
    await core.applyLocal({ op: "list.create", sid: L, name: "Errands" });
    await core.applyLocal({ op: "task.create", sid: T, list: L, fields: { title: "Buy stamps" }, order: new Date().toISOString(), now_ms: Date.now() });
    const added = await call("add_to_my_day", { list: "Errands", task_id: T });
    expect(added).toMatchObject({ isError: false, result: { ok: true } });
    const day = await call("list_my_day_tasks", {});
    expect(JSON.stringify(day.result)).toContain("Buy stamps");
    const removed = await call("remove_from_my_day", { list: "Errands", task_id: T });
    expect(removed).toMatchObject({ isError: false, result: { ok: true } });
    expect(fetched).toEqual([]);
  });
});
