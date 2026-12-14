// Standalone mode on node:sqlite: the shared sync API checks, plus the MCP write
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
import { __tokenProviderForTest, reauthResponse, registerTools } from "@potem/core/mcp/register-tools";
import { SCOPES, storeTokens } from "@potem/core/auth/microsoft";
import { ReauthRequiredError } from "@potem/core/auth/reauth";
import { storeLinkRules } from "@potem/core/config/loader";
import { LinkRulesConfigSchema } from "@potem/core/config/schemas";
import { handleDownload } from "@potem/core/upload/download-handler";
import { handleUpload } from "@potem/core/upload/handler";
import { handleWebhook } from "@potem/core/subscriptions/webhook-handler";
import { runStandaloneModeChecks } from "../test/_standalone-mode-checks";
import { memoryBlobs } from "./_memory-blobs";
import { log } from "@potem/core/log";

function memoryKv() {
  const m = new Map<string, string>();
  return {
    get: async (k: string, t?: string) => (m.has(k) ? (t === "json" ? JSON.parse(m.get(k)!) : m.get(k)) : null),
    put: async (k: string, v: string) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
  };
}

describe("standalone mode (node)", async () => {
  const dbs = new Map<string, { db: ReturnType<typeof openDatabase>; env: AppEnv }>();
  const r = await runStandaloneModeChecks(async (key, vars) => {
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
  for (const [name, ok] of Object.entries(r)) it(`standalone mode: ${name}`, () => expect(ok).toBe(true));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("standalone mode MCP (node)", () => {
  it("standalone mode: MCP create_task and update_task work in standalone mode", async () => {
    const { env, core } = await prepareNodeEnv(openDatabase(":memory:"), {
      TIMEZONE: "America/New_York",
      MS_TENANT_ID: "test-tenant",
      MS_CLIENT_ID: "test-client",
      MS_CLIENT_SECRET: "test-secret",
      OWNER_EMAIL: "test-owner@example.com",
      SYNC_SOURCE: "standalone",
    });
    expect((await core.syncSource()).stored).toBe("standalone");
    await core.applyStandalone({ op: "list.create", sid: "0".repeat(31) + "1", name: "Errands" });
    const fetched: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      fetched.push(String(input));
      throw new Error("standalone mode must not call fetch");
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
    const html = await call("update_task", { list: "Errands", task_id: taskId, body: "<p>Post <b>office</b></p>", body_type: "html" });
    expect(html).toMatchObject({ isError: false, result: { ok: true, task: { body: { content: "<p>Post <b>office</b></p>", contentType: "html" } } } });
    expect(core.syncTask(taskId)?.data).toMatchObject({ body: { type: "html", content: "<p>Post <b>office</b></p>" } });
    // The search index holds the plain text, not the markup.
    expect((await call("search_tasks", { query: "office" })).result).toMatchObject({ ok: true, count: 1 });
    expect((await call("search_tasks", { query: "b" })).result).toMatchObject({ ok: true, count: 0 });
    expect(fetched).toEqual([]);
  });

  it("standalone mode: MCP attachment tools use the index and the blob store", async () => {
    const blobs = memoryBlobs();
    const { env, core } = await prepareNodeEnv(openDatabase(":memory:"), {
      TIMEZONE: "UTC", MS_TENANT_ID: "t", MS_CLIENT_ID: "c", MS_CLIENT_SECRET: "test-secret",
      OWNER_EMAIL: "test-owner@example.com", SYNC_SOURCE: "standalone", SERVICE_BASE_URL: "https://todo.example.com",
    }, blobs.store);
    const [L, T, A] = ["1", "2", "3"].map((n) => n.padStart(32, "0"));
    await core.applyStandalone({ op: "list.create", sid: L, name: "Errands" });
    await core.applyStandalone({ op: "task.create", sid: T, list: L, fields: { title: "Hold file" }, order: new Date().toISOString(), now_ms: Date.now() });
    // The /upload link a minted token opens: no Microsoft call, the blob store gets the file.
    const fetched: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      fetched.push(String(input));
      throw new Error("standalone mode must not call fetch");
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

describe("standalone mode: the Microsoft machinery is off (node)", () => {
  async function standaloneHarness(vars: Record<string, string> = {}) {
    const { env, core } = await prepareNodeEnv(openDatabase(":memory:"), {
      TIMEZONE: "America/New_York",
      MS_TENANT_ID: "test-tenant",
      MS_CLIENT_ID: "test-client",
      MS_CLIENT_SECRET: "test-secret",
      OWNER_EMAIL: "test-owner@example.com",
      SYNC_SOURCE: "standalone",
      ...vars,
    });
    const fetched: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      fetched.push(String(input));
      throw new Error("standalone mode must not call fetch");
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

  it("webhook answers 404 in standalone mode", async () => {
    const { env, fetched } = await standaloneHarness();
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

  it("resync, subscription_status, recreate_subscriptions answer unavailable_in_standalone_mode", async () => {
    const { call, fetched } = await standaloneHarness();
    for (const name of ["resync", "subscription_status", "recreate_subscriptions"]) {
      expect([name, await call(name)]).toEqual([name, { isError: true, result: expect.objectContaining({ ok: false, reason: "unavailable_in_standalone_mode" }) }]);
    }
    expect(fetched).toEqual([]);
  });

  it("sync_status reports the source and counts, whoami the owner, with no Graph resources or /me call", async () => {
    const { core, call, fetched } = await standaloneHarness();
    await core.applyStandalone({ op: "list.create", sid: "0".repeat(31) + "1", name: "Errands" });
    // The default list and Errands.
    const status = await call("sync_status");
    expect(status.result).toMatchObject({ ok: true, source: "standalone", totals: { lists: 2, tasks: 0 } });
    expect(status.result).not.toHaveProperty("resources");
    expect(status.result).not.toHaveProperty("notifications");
    const who = await call("whoami");
    expect(who.result).toMatchObject({ ok: true, source: "standalone", mail: "test-owner@example.com" });
    expect(fetched).toEqual([]);
  });

  it("read tools work with no tokens stored", async () => {
    const { core, call, fetched } = await standaloneHarness();
    const [L, T] = ["1", "2"].map((n) => n.padStart(32, "0"));
    await core.applyStandalone({ op: "list.create", sid: L, name: "Errands" });
    await core.applyStandalone({ op: "task.create", sid: T, list: L, fields: { title: "Buy stamps" }, order: new Date().toISOString(), now_ms: Date.now() });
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

  // Every read tool that would reach Graph answers from the index in standalone
  // mode, in the Graph form's shape, with no tokens and fetch throwing.
  it("read tools that would call Graph answer from the index", async () => {
    const { env, core, call, fetched } = await standaloneHarness();
    const [L, L2, T, T2, S1, S2, K, A] = ["1", "2", "3", "4", "5", "6", "7", "8"].map((n) => n.padStart(32, "0"));
    const now = Date.now();
    await core.applyStandalone({ op: "list.create", sid: L, name: "Errands" });
    await core.applyStandalone({ op: "list.create", sid: L2, name: "Later" });
    await core.applyStandalone({ op: "task.create", sid: T, list: L, fields: { title: "Buy stamps", body: "at the post office" }, order: new Date(now).toISOString(), now_ms: now });
    await core.applyStandalone({ op: "task.create", sid: T2, list: L, fields: { title: "Ticket EX-42" }, order: new Date(now - 1000).toISOString(), now_ms: now });
    await core.applyStandalone({ op: "step.create", sid: S1, task: T, title: "Find wallet", checked: false, now_ms: now });
    await core.applyStandalone({ op: "step.create", sid: S2, task: T, title: "Walk there", checked: false, now_ms: now + 1 });
    await core.applyStandalone({ op: "step.order", step: S1, order: new Date(now + 5000).toISOString() });
    await core.applyStandalone({ op: "link.create", sid: K, task: T, url: "https://example.com/stamps", title: "Stamp shop" });
    await core.applyStandalone({ op: "attachment.create", sid: A, task: T, name: "list.txt", size: 12, content_type: "text/plain" });
    const label = async (name: string, args: Record<string, unknown>) => [name, await call(name, args)] as const;

    // get_task: the row with steps, links and attachments, as $expand gives them.
    const task = await call("get_task", { task_id: T, include_my_day: true, include_checklist_order: true });
    expect(task.isError).toBe(false);
    expect(task.result).toMatchObject({
      ok: true, list_id: L,
      task: {
        id: T, title: "Buy stamps", body: { content: "at the post office", contentType: "text" },
        linkedResources: [{ id: K, webUrl: "https://example.com/stamps", displayName: "Stamp shop" }],
        attachments: [{ "@odata.type": "#microsoft.graph.taskFileAttachment", id: A, name: "list.txt", contentType: "text/plain", size: 12 }],
      },
      my_day: { committed_day: null, committed_order: null },
    });
    expect(task.result.task.checklistItems.map((i: { id: string }) => i.id)).toEqual([S1, S2]);
    expect(task.result.task.checklistItems[0].orderDateTime).not.toBeNull();
    expect(await label("get_task", { list: "Later", task_id: T })).toEqual(["get_task", { isError: true, result: expect.objectContaining({ reason: "task_not_found" }) }]);
    expect(await label("get_task", { task_id: "f".repeat(32) })).toEqual(["get_task", { isError: true, result: expect.objectContaining({ reason: "list_required" }) }]);

    const steps = await call("list_checklist_items", { task_id: T });
    expect(steps.result).toMatchObject({ ok: true, list_id: L, task_id: T, ordered: true, count: 2, items: [{ id: S1, displayName: "Find wallet" }, { id: S2, orderDateTime: null }] });

    const links = await call("list_linked_resources", { task_id: T });
    expect(links.result).toMatchObject({ ok: true, list_id: L, task_id: T, count: 1, linked_resources: [{ id: K, webUrl: "https://example.com/stamps" }] });
    expect((await call("get_linked_resource", { task_id: T, resource_id: K })).result).toMatchObject({ ok: true, linked_resource: { id: K, displayName: "Stamp shop" } });
    expect(await label("get_linked_resource", { task_id: T, resource_id: S1 })).toEqual(["get_linked_resource", { isError: true, result: expect.objectContaining({ reason: "linked_resource_not_found" }) }]);

    const atts = await call("list_attachments", { task_id: T });
    expect(atts.result).toMatchObject({ ok: true, list_id: L, task_id: T, count: 1, attachments: [{ id: A, name: "list.txt", size: 12 }] });

    // extract_links: the rules run over the row; a match is written through the standalone link op.
    await storeLinkRules(env, LinkRulesConfigSchema.parse({ rules: [{ id: "ticket", pattern: "EX-(\\d+)", url_template: "https://tickets.example.com/$1", application_name: "Tickets" }] }));
    const dry = await call("extract_links", { list: "Errands", task_id: T2, dry_run: true });
    expect(dry.result).toMatchObject({ ok: true, dry_run: true, match_count: 1 });
    const made = await call("extract_links", { list: "Errands", task_id: T2 });
    expect(made.result).toMatchObject({ ok: true, dry_run: false, created: [{ url: "https://tickets.example.com/42" }], skipped: [], failed: [] });
    expect((await call("list_linked_resources", { task_id: T2 })).result).toMatchObject({
      count: 1, linked_resources: [{ webUrl: "https://tickets.example.com/42", applicationName: "Tickets", externalId: "EX-42" }],
    });
    const updated = await call("update_linked_resource", { task_id: T, resource_id: K, application_name: "Shop", external_id: "S-1" });
    expect(updated.result).toMatchObject({ ok: true, linked_resource: { id: K, applicationName: "Shop", externalId: "S-1" } });
    expect((await call("update_linked_resource", { task_id: T, resource_id: K, external_id: null })).result.linked_resource).not.toHaveProperty("externalId");
    expect((await call("extract_links", { list: "Errands", task_id: T })).result).toMatchObject({ ok: true, created: [], skipped: [] });
    expect(await label("extract_links", { list: "Later", task_id: T })).toEqual(["extract_links", { isError: true, result: expect.objectContaining({ reason: "task_not_found" }) }]);

    expect((await call("find_task_list", { task_id: T })).result).toMatchObject({ ok: true, source: "index", list_id: L });
    expect(await label("find_task_list", { task_id: "f".repeat(32) })).toEqual(["find_task_list", { isError: true, result: expect.objectContaining({ reason: "task_not_found" }) }]);

    // A standalone list never gets a delta link; list_tasks serves it from the index anyway.
    const page = await call("list_tasks", { list: "Errands" });
    expect(page.result).toMatchObject({ ok: true, source: "index", count: 2 });
    expect((await call("list_tasks", { list: "Later" })).result).toMatchObject({ ok: true, source: "index", count: 0 });
    expect((await call("get_list", { list: "Later" })).result).toMatchObject({ ok: true, list: { id: L2 } });

    const manual = await call("list_tasks_by_manual_order", { list: "Errands" });
    expect(manual.result).toMatchObject({ ok: true, list_id: L, count: 2, truncated: false });
    expect(manual.result.tasks.map((t: { task_id: string }) => t.task_id)).toEqual([T, T2]);
    expect(manual.result.tasks[0]).toMatchObject({ title: "Buy stamps", status: "notStarted" });

    expect(fetched).toEqual([]);
  });

  it("the tool layer's token provider refuses in standalone mode, even with tokens stored", async () => {
    const { env, fetched } = await standaloneHarness();
    await storeTokens(env, { access_token: "a", refresh_token: "r", expires_at: Date.now() + 3_600_000, scope: SCOPES, obtained_at: Date.now() });
    const tools = __tokenProviderForTest({ env });
    for (const [name, call] of [["getAccessToken", () => tools.getAccessToken()], ["forceRefresh", () => tools.forceRefresh()]] as const) {
      await expect(call(), name).rejects.toThrow("unavailable_in_standalone_mode");
    }
    expect(fetched).toEqual([]);
  });

  it("a token refusal in standalone mode answers unavailable_in_standalone_mode, not a sign-in hint", () => {
    const text = (r: ReturnType<typeof reauthResponse>) => (r.content[0] as { text: string }).text;
    const standalone = JSON.parse(text(reauthResponse(new ReauthRequiredError("unavailable_in_standalone_mode"))));
    expect(standalone).toMatchObject({ ok: false, reason: "unavailable_in_standalone_mode" });
    expect(standalone.hint).not.toMatch(/sign in/i);
    const graph = JSON.parse(text(reauthResponse(new ReauthRequiredError("invalid_grant"))));
    expect(graph).toMatchObject({ ok: false, reason: "reauth_required" });
  });

  it("My Day tools run without ENABLE_MY_DAY or a Substrate token", async () => {
    const { core, call, fetched } = await standaloneHarness({ ENABLE_MY_DAY: "false" });
    const [L, T] = ["1", "2"].map((n) => n.padStart(32, "0"));
    await core.applyStandalone({ op: "list.create", sid: L, name: "Errands" });
    await core.applyStandalone({ op: "task.create", sid: T, list: L, fields: { title: "Buy stamps" }, order: new Date().toISOString(), now_ms: Date.now() });
    const added = await call("add_to_my_day", { list: "Errands", task_id: T });
    expect(added).toMatchObject({ isError: false, result: { ok: true } });
    const day = await call("list_my_day_tasks", {});
    expect(JSON.stringify(day.result)).toContain("Buy stamps");
    const removed = await call("remove_from_my_day", { list: "Errands", task_id: T });
    expect(removed).toMatchObject({ isError: false, result: { ok: true } });
    expect(fetched).toEqual([]);
  });

  it("add_to_my_day puts a task above a My Day head already ahead of the clock", async () => {
    const { core, call } = await standaloneHarness({ ENABLE_MY_DAY: "false" });
    const [L, A, B] = ["1", "2", "3"].map((n) => n.padStart(32, "0"));
    await core.applyStandalone({ op: "list.create", sid: L, name: "Errands" });
    for (const t of [A, B]) await core.applyStandalone({ op: "task.create", sid: t, list: L, fields: { title: `T ${t}` }, order: new Date().toISOString(), now_ms: Date.now() });
    expect(await call("add_to_my_day", { list: "Errands", task_id: A })).toMatchObject({ isError: false });
    const ahead = new Date(Math.floor(Date.now() / 1000) * 1000 + 3 * 3600_000).toISOString();
    expect(await call("reorder_my_day_task", { list: "Errands", task_id: A, position: "set", committed_order: ahead })).toMatchObject({ isError: false });
    expect(await call("add_to_my_day", { list: "Errands", task_id: B })).toMatchObject({ isError: false });
    expect(Date.parse(core.getMyDayFields(B)!.committed_order!)).toBe(Date.parse(ahead) + 1000);
    // Re-adding the task at the top measures from the others, not from itself.
    expect(await call("add_to_my_day", { list: "Errands", task_id: B })).toMatchObject({ isError: false });
    expect(Date.parse(core.getMyDayFields(B)!.committed_order!)).toBe(Date.parse(ahead) + 1000);
  });
});

describe("standalone mode: startup (node)", () => {
  const vars = { TIMEZONE: "UTC", MS_TENANT_ID: "t", MS_CLIENT_ID: "c", MS_CLIENT_SECRET: "test-secret", OWNER_EMAIL: "test-owner@example.com" };
  it("a standalone server backs up its database daily by default, keeping 7 copies", async () => {
    const warn = vi.spyOn(log, "warn");
    const built = await prepareNodeEnv(openDatabase(":memory:"), { ...vars, SYNC_SOURCE: "standalone" });
    expect(built.backupKeep).toBe(7);
    expect(warn.mock.calls.filter(([event]) => event === "standalone_mode_no_backup")).toHaveLength(0);
    warn.mockRestore();
  });
  it("a standalone server with BACKUP_KEEP=0 warns at startup that the server does not back up its data", async () => {
    const warn = vi.spyOn(log, "warn");
    const built = await prepareNodeEnv(openDatabase(":memory:"), { ...vars, SYNC_SOURCE: "standalone", BACKUP_KEEP: "0" });
    expect(built.backupKeep).toBe(0);
    expect(warn.mock.calls.filter(([event]) => event === "standalone_mode_no_backup")).toHaveLength(1);
    warn.mockRestore();
  });
  it("refuses a BACKUP_KEEP that isn't a whole number from 0 to 365", async () => {
    await expect(prepareNodeEnv(openDatabase(":memory:"), { ...vars, BACKUP_KEEP: "many" })).rejects.toMatchObject({ key: "BACKUP_KEEP" });
  });
  it("a Graph server does not back up or warn, unless BACKUP_KEEP asks", async () => {
    expect((await prepareNodeEnv(openDatabase(":memory:"), { ...vars, BACKUP_KEEP: "3" })).backupKeep).toBe(3);
    const warn = vi.spyOn(log, "warn");
    expect((await prepareNodeEnv(openDatabase(":memory:"), vars)).backupKeep).toBe(0);
    expect(warn.mock.calls.filter(([event]) => event === "standalone_mode_no_backup")).toHaveLength(0);
    warn.mockRestore();
  });
});
