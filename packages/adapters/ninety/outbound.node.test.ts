// Outbound (Potem to Ninety) against the real Node handler, with a stub
// Ninety. writes is set per test; nothing here reaches Ninety.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNinetyClient, type Fetch } from "@potem/ninety/client";
import type { NinetyTodo } from "@potem/ninety/types";
import { syncInbound } from "./inbound";
import { dryRunCompleted, saveSettings, settingsContext } from "./lifecycle";
import { ninetyWorld } from "./lifecycle-harness.test-support";
import { LIST_A, NOW, OWNER, createdFor, setup, sid, todo, todoId } from "./node-harness.test-support";
import { IDENTITY_META } from "./identity";
import { PLANNED_META, syncOutbound } from "./outbound";
import { validateSettings } from "./settings";

afterEach(() => {
  vi.restoreAllMocks();
});

const snapId = (n: number) => `todo-${todoId(n)}`;

// An owner edit through the server's own write path.
async function ownerEdit(h: Awaited<ReturnType<typeof setup>>, n: number, fields: Record<string, unknown>) {
  const r = await h.core.applyStandalone({ op: "task.update", task: createdFor(n), fields, now_ms: Date.now() });
  if (!r.ok) throw new Error(`owner edit failed: ${r.reason}`);
}

// One to-do synced in, then writes moved to `w` with the first pass run (the
// pass after a writes change only takes the baseline).
async function synced(w: Parameters<ReturnType<typeof ninetyWorld>["setWrites"]>[0], todos: NinetyTodo[] = [todo(1)]) {
  const h = await setup();
  const n = ninetyWorld(h, todos);
  await h.store.putMeta("state", "active");
  expect((await n.inbound()).created).toBe(todos.length);
  await n.setWrites(w);
  expect((await n.outbound()).planned).toEqual([]);
  return { h, n };
}

describe("syncOutbound", () => {
  it("off plans nothing", async () => {
    const h = await setup();
    const n = ninetyWorld(h, [todo(1)]);
    await n.inbound();
    await ownerEdit(h, 1, { title: "Owner title", status: "completed" });
    await h.core.applyStandalone({ op: "task.delete", task: createdFor(1) });
    await n.inbound();
    const r = await n.outbound();
    expect(r).toMatchObject({ planned: [], sent: 0 });
    expect(n.writers()).toBe(0);
    expect(n.updates).toEqual([]);
    expect(await h.store.getMeta(PLANNED_META)).toBeNull();
    await h.handler.drain();
  });

  it("dry_run records planned writes with ids and field names only and never builds a writing client", async () => {
    const { h, n } = await synced("dry_run");
    await ownerEdit(h, 1, { title: "Private owner title", status: "completed" });
    const r = await n.outbound();
    expect(r.sent).toBe(0);
    expect(r.planned).toHaveLength(1);
    expect(r.planned[0]).toMatchObject({ todoId: todoId(1), fields: ["title", "completed"], reason: "owner_edit" });
    const status = JSON.parse((await h.store.getMeta(PLANNED_META))!) as unknown[];
    expect(status).toEqual([{ todo: todoId(1), fields: ["title", "completed"], reason: "owner_edit", at: NOW.toISOString() }]);
    expect(JSON.stringify(status)).not.toContain("Private");
    expect(JSON.stringify(n.logs)).not.toContain("Private");
    expect(n.logs.find((l) => l.event === "outbound_dry_run")?.fields).toEqual({ todo: todoId(1), fields: ["title", "completed"], reason: "owner_edit" });
    expect(n.writers()).toBe(0);
    expect(n.updates).toEqual([]);
    // Seen once: the next pass with nothing new records nothing more.
    expect((await n.outbound()).planned).toEqual([]);
    await h.handler.drain();
  });

  it("keeps the last 50 planned writes", async () => {
    const { h, n } = await synced("dry_run");
    for (let i = 0; i < 55; i++) {
      await ownerEdit(h, 1, { title: `Edit ${i}` });
      await n.outbound();
    }
    const status = JSON.parse((await h.store.getMeta(PLANNED_META))!) as unknown[];
    expect(status).toHaveLength(50);
    await h.handler.drain();
  });

  it("with off and dry_run no request but GET and the two query POSTs reaches fetch", async () => {
    const h = await setup();
    const requests: string[] = [];
    const todos = [todo(1), todo(2)];
    const fetch: Fetch = async (url, init) => {
      const u = new URL(url);
      const method = init?.method ?? "GET";
      requests.push(`${method} ${u.pathname}`);
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
      if (method === "POST" && u.pathname === "/v1/todos/query/paged") {
        const q = JSON.parse(String(init?.body)) as { isPersonal?: boolean };
        const items = todos.filter((t) => t.isPersonal === (q.isPersonal === true));
        return json({ items, totalCount: items.length });
      }
      if (method === "GET" && u.pathname === "/v1/users") return json(u.searchParams.get("email") ? [{ ...OWNER, _id: OWNER.id }] : []);
      if (method === "GET" && u.pathname === "/v1/todos/company") return json({ data: [], pagination: { nextToken: null } });
      return new Response("{}", { status: 503 });
    };
    // The host's factory, passing allowWrites through as the hosts do.
    const factory = (token: string, o?: { allowWrites?: boolean }) => createNinetyClient({ token, fetch, allowWrites: o?.allowWrites === true, sleep: async () => {} });
    const log = () => {};
    const pass = async () => {
      await syncInbound({ potem: h.potem, ninety: factory("tok"), store: h.store, now: NOW });
      return syncOutbound({ store: h.store, potem: h.potem, ninety: factory, token: "tok", now: NOW, log });
    };
    const setWrites = async (w: "off" | "dry_run") => {
      const { settings, rev } = await h.store.getSettings();
      await saveSettings(h.store, { ...settings, writes: w }, rev);
    };
    await pass();
    expect(h.task(createdFor(1))).not.toBeNull();
    await setWrites("dry_run");
    await pass();
    await ownerEdit(h, 1, { title: "Owner title", status: "completed", due: "2026-12-20" });
    await h.core.applyStandalone({ op: "task.delete", task: createdFor(2) });
    const dry = await pass();
    // The dry run worked out an edit and an archive, so writes were in play.
    expect(dry.planned.map((p) => p.reason).sort()).toEqual(["owner_deleted", "owner_edit"]);
    await setWrites("off");
    await ownerEdit(h, 1, { title: "Again" });
    expect((await pass()).planned).toEqual([]);
    const allowed = (r: string) => r.startsWith("GET ") || r === "POST /v1/todos/query/paged" || r === "POST /v1/rocks/query/paged";
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.filter((r) => !allowed(r))).toEqual([]);
    await h.handler.drain();
  });

  it("a body the server rewrote plans nothing", async () => {
    const h = await setup();
    // The server hands every body back changed (as Graph may): the snapshot
    // takes it as read, so the rewrite never reads as the owner's edit.
    const rewrite = <T>(t: T): T => {
      const task = t as { body?: { type: string; content: string } | null };
      if (task && task.body) task.body = { type: "text", content: `${task.body.content}\n\n[rewritten by the server]` };
      return t;
    };
    const changes = h.potem.changes;
    h.potem.changes = async (c) => {
      const page = await changes(c);
      if (!("reset" in page)) for (const ch of page.changes) if (ch.kind === "task" && !ch.deleted) rewrite(ch.data);
      return page;
    };
    const task = h.potem.task;
    h.potem.task = async (s) => rewrite(await task(s));
    const n = ninetyWorld(h, [todo(1, { description: "<p>Call <b>Pat</b> &amp; Sam</p>" })]);
    await n.inbound();
    await n.setWrites("dry_run");
    await n.outbound();
    await n.inbound();
    expect((await n.outbound()).planned).toEqual([]);
    await n.setWrites(["body"]);
    await n.outbound();
    await n.inbound();
    expect(await n.outbound()).toMatchObject({ planned: [], sent: 0 });
    expect(n.updates).toEqual([]);
    await h.handler.drain();
  });

  it("enabling a field sends only edits made afterwards", async () => {
    const { h, n } = await synced("dry_run");
    // Made during the dry run: recorded, never sent.
    await ownerEdit(h, 1, { title: "Before" });
    expect((await n.outbound()).planned).toHaveLength(1);
    await n.setWrites(["title"]);
    expect(await n.outbound()).toMatchObject({ planned: [], sent: 0 });
    expect(n.updates).toEqual([]);
    await ownerEdit(h, 1, { title: "After", body: "Not sent" });
    const r = await n.outbound();
    expect(r.sent).toBe(1);
    expect(n.updates).toEqual([{ id: todoId(1), patch: { title: "After" } }]);
    expect(n.writers()).toBe(1);
    // Ninety's answer is the new baseline: the next inbound pass sends nothing back.
    const before = h.ops().length;
    expect((await n.inbound()).updated).toBe(0);
    expect(h.ops().length).toBe(before);
    expect((await n.outbound()).sent).toBe(0);
    await h.handler.drain();
  });

  it("an edit made while writes was off is not sent once it is back on", async () => {
    const { h, n } = await synced(["title"]);
    // Off and on again between two passes.
    await n.setWrites("off");
    await ownerEdit(h, 1, { title: "While off" });
    await n.setWrites(["title"]);
    expect(await n.outbound()).toMatchObject({ planned: [], sent: 0 });
    await ownerEdit(h, 1, { title: "After" });
    expect((await n.outbound()).sent).toBe(1);
    expect(n.updates).toEqual([{ id: todoId(1), patch: { title: "After" } }]);
    await h.handler.drain();
  });

  it("sends the note as HTML, the due date and completion", async () => {
    const { h, n } = await synced(["body", "due", "completed"], [todo(1, { dueDate: "2026-12-10T00:00:00.000Z" })]);
    await ownerEdit(h, 1, { body: "Call **Pat**", due: "2026-12-12", status: "completed" });
    expect((await n.outbound()).sent).toBe(1);
    expect(n.updates).toEqual([{ id: todoId(1), patch: { description: "<p>Call <strong>Pat</strong></p>", dueDate: "2026-12-12T00:00:00.000Z", completed: true } }]);
    await h.handler.drain();
  });

  it("stops sending a field the owner turns off during the pass", async () => {
    const { h, n } = await synced(["title"]);
    await ownerEdit(h, 1, { title: "Owner title" });
    // The owner saves writes off after the pass read its settings (here,
    // while it reads Ninety): each send reads them again.
    n.over.queryTodos = async (q) => {
      const { settings, rev } = await h.store.getSettings();
      if (settings.writes !== "off") await saveSettings(h.store, { ...settings, writes: "off" }, rev);
      n.over.queryTodos = undefined;
      return n.factory("tok").queryTodos(q);
    };
    const r = await n.outbound();
    expect(r.planned).toHaveLength(1);
    expect(r.sent).toBe(0);
    expect(n.updates).toEqual([]);
    await h.handler.drain();
  });

  it("task delete plans archived true, never DELETE", async () => {
    const { h, n } = await synced(["archived"]);
    await h.core.applyStandalone({ op: "task.delete", task: createdFor(1) });
    expect((await n.inbound()).owner_deleted).toBe(1);
    const r = await n.outbound();
    expect(r.planned).toEqual([{ todoId: todoId(1), fields: ["archived"], patch: { archived: true }, reason: "owner_deleted" }]);
    expect(n.updates).toEqual([{ id: todoId(1), patch: { archived: true } }]);
    // Once, then left.
    expect((await n.outbound()).planned).toEqual([]);
    expect(n.updates).toHaveLength(1);
    await h.handler.drain();
  });

  it("an owner delete made before archived was enabled is not sent", async () => {
    const { h, n } = await synced("dry_run");
    await h.core.applyStandalone({ op: "task.delete", task: createdFor(1) });
    await n.inbound();
    expect((await n.outbound()).planned).toHaveLength(1);
    await n.setWrites(["archived"]);
    expect(await n.outbound()).toMatchObject({ planned: [], sent: 0 });
    expect(n.updates).toEqual([]);
    await h.handler.drain();
  });

  it("excluding a list plans nothing", async () => {
    const { h, n } = await synced("dry_run");
    await ownerEdit(h, 1, { title: "Owner title" });
    await h.core.updateListsConfig({ overrides: { [LIST_A]: "excluded" } });
    expect((await n.inbound()).owner_deleted).toBe(0);
    expect((await n.outbound()).planned).toEqual([]);
    await h.handler.drain();
  });

  it("inbound delete of a reassigned to-do plans nothing", async () => {
    // Eleven, so one deletion stays under the circuit breaker's 10 %.
    const { h, n } = await synced("dry_run", Array.from({ length: 11 }, (_, i) => todo(i + 1)));
    h.ninety.getTodo = async () => ({ ...todo(1), userId: "aaaaaaaaaaaaaaaaaaaaaaa8" });
    n.todos.splice(0, 1);
    expect((await n.inbound()).deleted).toBe(1);
    expect((await h.store.snapshot(snapId(1)))?.state).toBe("deleted_by_adapter");
    expect((await n.outbound()).planned).toEqual([]);
    await h.handler.drain();
  });

  it("copy-move plans nothing", async () => {
    const { h, n } = await synced("dry_run");
    // The snapshot's task went, but the ownership row moved to another task:
    // the to-do lives on there.
    const s = (await h.store.snapshot(snapId(1)))!;
    await h.store.putSnapshot({ ...s, state: "owner_deleted", task_sid: sid(990) });
    expect((await n.outbound()).planned).toEqual([]);
    expect(n.logs.some((l) => l.event === "outbound_copy_move")).toBe(true);
    await h.handler.drain();
  });

  it("move out of every mapped list plans nothing", async () => {
    const { h, n } = await synced("dry_run");
    const outside = sid(970);
    await h.core.applyStandalone({ op: "list.create", sid: outside, name: "Elsewhere" });
    await h.core.applyStandalone({ op: "task.move", task: createdFor(1), list: outside });
    await ownerEdit(h, 1, { title: "Owner title" });
    await n.inbound();
    expect((await n.outbound()).planned).toEqual([]);
    await h.core.applyStandalone({ op: "task.delete", task: createdFor(1) });
    expect((await n.inbound()).owner_deleted).toBe(0);
    expect((await n.outbound()).planned).toEqual([]);
    await h.handler.drain();
  });

  it("conflict keeps Ninety and logs it", async () => {
    const { h, n } = await synced(["title"]);
    await ownerEdit(h, 1, { title: "Mine" });
    n.todos[0].title = "Theirs";
    // Outbound first: Ninety changed the field too, so nothing is sent.
    const r = await n.outbound();
    expect(r).toMatchObject({ sent: 0, conflicts: 1 });
    expect(n.updates).toEqual([]);
    expect(n.logs.find((l) => l.event === "outbound_conflict")?.fields).toEqual({ todo: todoId(1), field: "title" });
    // Inbound then writes Ninety's value over the owner's, and says so.
    const i = await n.inbound();
    expect(i.overwritten).toEqual([`${snapId(1)}:title`]);
    expect(h.task(createdFor(1))?.title).toBe("Theirs");
    expect((await n.outbound()).sent).toBe(0);
    await h.handler.drain();
  });

  it("plans nothing for rocks and milestones", async () => {
    const { h, n } = await synced("dry_run");
    const s = (await h.store.snapshot(snapId(1)))!;
    await h.store.putSnapshot({ ...s, kind: "rock", id: `rock-${todoId(1)}` });
    await h.store.deleteSnapshot(snapId(1));
    await ownerEdit(h, 1, { title: "Owner title" });
    expect((await n.outbound()).planned).toEqual([]);
    await h.handler.drain();
  });

  it("plans nothing for a to-do that is no longer the token user's", async () => {
    const { h, n } = await synced("dry_run");
    await ownerEdit(h, 1, { title: "Owner title" });
    n.todos[0].userId = "aaaaaaaaaaaaaaaaaaaaaaa8";
    expect((await n.outbound()).planned).toEqual([]);
    await h.handler.drain();
  });

  it("sends nothing while the adapter's state is unset", async () => {
    const h = await setup();
    const n = ninetyWorld(h, [todo(1)]);
    expect((await n.inbound()).created).toBe(1);
    await n.setWrites(["title"]);
    expect((await n.outbound()).planned).toEqual([]);
    await ownerEdit(h, 1, { title: "After" });
    const r = await n.outbound();
    expect(r.planned).toHaveLength(1);
    expect(r.sent).toBe(0);
    expect(n.updates).toEqual([]);
    await h.handler.drain();
  });

  it("a settings save refused as stale keeps the owner's pending edit", async () => {
    const { h, n } = await synced(["title"]);
    await ownerEdit(h, 1, { title: "After" });
    const { settings, rev } = await h.store.getSettings();
    await expect(saveSettings(h.store, { ...settings, writes: "off" }, rev + 5)).rejects.toThrow();
    expect((await n.outbound()).sent).toBe(1);
    expect(n.updates).toEqual([{ id: todoId(1), patch: { title: "After" } }]);
    await h.handler.drain();
  });

  it("plans nothing for a released snapshot", async () => {
    const { h, n } = await synced("dry_run");
    await ownerEdit(h, 1, { title: "Owner title" });
    const s = (await h.store.snapshot(`todo-${todoId(1)}`))!;
    await h.store.putSnapshot({ ...s, state: "released" });
    expect((await n.outbound()).planned).toEqual([]);
    await h.handler.drain();
  });

  it("plans nothing for a missing snapshot", async () => {
    const { h, n } = await synced("dry_run");
    await ownerEdit(h, 1, { title: "Owner title" });
    const s = (await h.store.snapshot(`todo-${todoId(1)}`))!;
    await h.store.putSnapshot({ ...s, missing: true });
    expect((await n.outbound()).planned).toEqual([]);
    await h.handler.drain();
  });

  it("sends nothing once the adapter leaves active during the pass", async () => {
    const { h, n } = await synced(["title"]);
    await ownerEdit(h, 1, { title: "After" });
    const read = n.over.queryTodos;
    n.over.queryTodos = async (q) => {
      // The owner pauses after the pass read Ninety.
      await h.store.putMeta("state", "paused");
      n.over.queryTodos = read;
      return (await n.factory("tok")).queryTodos(q);
    };
    await h.store.putMeta("state", "active");
    const r = await n.outbound();
    expect(r.planned).toHaveLength(1);
    expect(r.sent).toBe(0);
    expect(n.updates).toEqual([]);
    await h.handler.drain();
  });

  it("does nothing while the adapter is removing", async () => {
    const { h, n } = await synced("dry_run");
    await ownerEdit(h, 1, { title: "Owner title" });
    await h.store.putMeta("state", "removing");
    expect((await n.outbound()).planned).toEqual([]);
    expect(n.builds).toHaveLength(1); // the inbound's reader only
    await h.handler.drain();
  });
});

describe("a task adopted again", () => {
  it("sends none of the owner's edits made while it wasn't the adapter's, and later ones as usual", async () => {
    const { h, n } = await synced(["title"]);
    // The server forgot the task was the adapter's (a server-only removal).
    h.db.prepare("DELETE FROM task_source WHERE task_sid = ?").run(createdFor(1));
    const mirror = JSON.parse((await h.store.getMeta("inbound_feed"))!);
    await h.store.putMeta("inbound_feed", JSON.stringify({ ...mirror, cursor: null }));
    await ownerEdit(h, 1, { title: "Edited while not the adapter's" });
    expect((await n.inbound()).adopted).toBe(1);
    expect(await n.outbound()).toMatchObject({ planned: [], sent: 0 });
    expect(n.updates).toEqual([]);
    await ownerEdit(h, 1, { title: "Edited after" });
    await n.inbound();
    await n.outbound();
    expect(n.updates).toEqual([{ id: todoId(1), patch: { title: "Edited after" } }]);
    await h.handler.drain();
  });
});

describe("dry-run completion and writes changes", () => {
  it("a dry run completes only with a full pass after the last writes change", async () => {
    const h = await setup();
    const n = ninetyWorld(h, [todo(1)]);
    await n.inbound();
    expect(await dryRunCompleted(h.store)).toBe(false);
    await n.setWrites("dry_run");
    expect(await dryRunCompleted(h.store)).toBe(false);
    await n.outbound();
    expect(await dryRunCompleted(h.store)).toBe(true);
    // Another settings change that keeps writes keeps the dry run.
    const { settings, rev } = await h.store.getSettings();
    await saveSettings(h.store, { ...settings, poll_minutes: 10 }, rev);
    expect(await dryRunCompleted(h.store)).toBe(true);
    // Off and back: the earlier pass no longer counts.
    await n.setWrites("off");
    await n.setWrites("dry_run");
    expect(await dryRunCompleted(h.store)).toBe(false);
    await n.outbound();
    expect(await dryRunCompleted(h.store)).toBe(true);
    // A pass cut off before it finished doesn't complete one.
    await n.setWrites("off");
    await n.setWrites("dry_run");
    const changes = h.potem.changes;
    h.potem.changes = async () => {
      throw new Error("cut off");
    };
    await expect(n.outbound()).rejects.toThrow("cut off");
    expect(await dryRunCompleted(h.store)).toBe(false);
    h.potem.changes = changes;
    await n.outbound();
    expect(await dryRunCompleted(h.store)).toBe(true);
    await h.handler.drain();
  });

  it("a writes change refused as stale keeps a finished dry run", async () => {
    const h = await setup();
    const n = ninetyWorld(h, [todo(1)]);
    await n.inbound();
    await n.setWrites("dry_run");
    await n.outbound();
    expect(await dryRunCompleted(h.store)).toBe(true);
    const { settings, rev } = await h.store.getSettings();
    await expect(saveSettings(h.store, { ...settings, writes: ["completed"] }, rev + 5)).rejects.toThrow();
    expect(await dryRunCompleted(h.store)).toBe(true);
    // The next pass reads from its cursor and must not have to re-earn it.
    await n.outbound();
    expect(await dryRunCompleted(h.store)).toBe(true);
    await h.handler.drain();
  });

  it("a refused writes change doesn't undo a dry run a pass finished meanwhile", async () => {
    const h = await setup();
    const n = ninetyWorld(h, [todo(1)]);
    await n.inbound();
    await n.setWrites("dry_run");
    expect(await dryRunCompleted(h.store)).toBe(false);
    const { settings, rev } = await h.store.getSettings();
    const put = h.store.putSettings.bind(h.store);
    h.store.putSettings = async () => {
      // The first full dry-run pass finishes while the save is in flight.
      await n.outbound();
      throw new Error("stale");
    };
    await expect(saveSettings(h.store, { ...settings, writes: "off" }, rev)).rejects.toThrow("stale");
    h.store.putSettings = put;
    expect(await dryRunCompleted(h.store)).toBe(true);
    await h.handler.drain();
  });

  it("a dry run with an error doesn't complete", async () => {
    const { h, n } = await synced("dry_run");
    await ownerEdit(h, 1, { title: "Owner title" });
    // As if the dry run hadn't completed yet: a full pull, with an edit to plan.
    const fullPass = async () => {
      await h.store.putMeta("dry_run_done", "");
      await h.store.putMeta("outbound:feed", "");
      return n.outbound();
    };
    const identity = await h.store.getMeta(IDENTITY_META);
    await h.store.putMeta(IDENTITY_META, "");
    expect((await fullPass()).errors).toEqual(["identity_unknown"]);
    expect(await dryRunCompleted(h.store)).toBe(false);
    await h.store.putMeta(IDENTITY_META, identity!);
    expect((await fullPass()).errors).toEqual([]);
    expect(await dryRunCompleted(h.store)).toBe(true);
    await h.handler.drain();
  });

  it("validation takes writes and the dry run from the store, never from the request", async () => {
    const h = await setup();
    const n = ninetyWorld(h, [todo(1)]);
    await n.inbound();
    const asked = { ...(await h.store.getSettings()).settings, writes: ["completed"] };
    expect("errors" in validateSettings(asked, await settingsContext(h.store))).toBe(true);
    await n.setWrites("dry_run");
    await n.outbound();
    const ok = validateSettings(asked, await settingsContext(h.store));
    expect(ok).toEqual({ ok: expect.objectContaining({ writes: ["completed"] }) });
    await n.setWrites(["completed"]);
    // A different field list needs another dry run.
    expect("errors" in validateSettings({ ...asked, writes: ["completed", "title"] }, await settingsContext(h.store))).toBe(true);
    // The same list while saving another setting doesn't.
    expect("ok" in validateSettings({ ...asked, poll_minutes: 15 }, await settingsContext(h.store))).toBe(true);
    await h.handler.drain();
  });
});
