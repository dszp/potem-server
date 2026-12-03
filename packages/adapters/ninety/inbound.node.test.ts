// Inbound sync against the real Node host handler, in process: the adapter
// reaches the server only through the adapter door (createHandler().adapterApi)
// with a minted credential, in standalone mode. Ninety is a stub NinetyClient;
// nothing here makes a request to Ninety.
import { afterEach, describe, expect, it, vi } from "vitest";
import { NinetyError, type NinetyClient } from "@potem/ninety/client";
import type { NinetyComment, NinetyTodo, NinetyUser } from "@potem/ninety/types";
import { openDatabase } from "../../../workers/server/src/hosts/node/sqlite-db";
import { prepareNodeEnv, type NodeEnv } from "../../../workers/server/src/hosts/node/env";
import { createHandler } from "../../../workers/server/src/hosts/node/http";
import { createdSid, syncInbound, type InboundReport } from "./inbound";
import { confirmDeletions } from "./gone";
import { createMemoryStore } from "./memory-store";
import { createPotemApi } from "./potem-api";
import type { FeedTask, Mutation, NinetySettings, PotemApi } from "./ports";
import { DEFAULT_SETTINGS } from "./settings";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const LINK_PATTERN = "^https://app\\.ninety\\.io/company/[0-9a-f]{24}/(todos|rocks)/[0-9a-f]{24}$";
const ADAPTERS = JSON.stringify([{ id: "ninety", name: "Ninety.io", icon: "ninety", link_pattern: LINK_PATTERN }]);
const ORIGIN = "https://srv.test";
const COMPANY = "aaaaaaaaaaaaaaaaaaaaaaa0";
const ME = "aaaaaaaaaaaaaaaaaaaaaaa9";
const TEAM_A = "bbbbbbbbbbbbbbbbbbbbbbb1";
const TEAM_B = "bbbbbbbbbbbbbbbbbbbbbbb2";
const sid = (k: number) => `0190a1b2-c3d4-7e5f-8a9b-00000000e${String(k).padStart(3, "0")}`;
const LIST_A = sid(901);
const LIST_B = sid(902);
const NOW = new Date(Date.UTC(2026, 11, 3, 12));
const todoId = (n: number) => `cccccccccccccccccccc${n.toString(16).padStart(4, "0")}`;
const urlOf = (n: number) => `https://app.ninety.io/company/${COMPANY}/todos/${todoId(n)}`;

function todo(n: number, over: Partial<NinetyTodo> = {}): NinetyTodo {
  return {
    id: todoId(n),
    title: `To-do ${n}`,
    description: "",
    dueDate: null,
    isPersonal: false,
    completed: false,
    archived: false,
    teamId: TEAM_A,
    userId: ME,
    companyId: COMPANY,
    createdDate: "2026-11-01T09:00:00.000Z",
    updatedDate: "2026-11-01T09:00:00.000Z",
    comments: [],
    ...over,
  };
}

// The owner as Ninety's GET /users?email= returns them.
const OWNER: NinetyUser = { id: ME, primaryEmail: "Owner@Example.com", firstName: "Owner", lastName: "Example", teamIds: [TEAM_A, TEAM_B] };

// Default answers for the calls the deletion pass makes: an admin with no
// deletions, and a GET by id that fails (unknown: keep the task). Tests
// replace them through setup's `ninety`.
type Gone = Pick<NinetyClient, "usersByEmail" | "companyTodos" | "getTodo">;
const defaultGone = (): Gone => ({
  usersByEmail: async () => [OWNER],
  companyTodos: async () => [],
  getTodo: async () => {
    throw new NinetyError("server", "stub", 503);
  },
});

function stubNinety(todos: NinetyTodo[], users: NinetyUser[] = [], over: Partial<Gone> = {}) {
  const calls = { users: 0 };
  const unused = () => {
    throw new Error("not used by inbound");
  };
  const client: NinetyClient = {
    teams: unused,
    ...defaultGone(),
    ...over,
    async users() {
      calls.users++;
      return users;
    },
    // Ninety returns team to-dos without isPersonal, personal ones with it.
    async queryTodos(q) {
      return structuredClone(todos.filter((t) => t.isPersonal === (q.isPersonal === true)));
    },
    queryRocks: unused,
    rockMilestones: unused,
    updateTodo: unused,
  };
  return { client, calls };
}

const settingsWith = (over: Partial<NinetySettings> = {}): NinetySettings => ({
  ...structuredClone(DEFAULT_SETTINGS),
  ninety_email: "owner@example.com",
  teams: { [TEAM_A]: { todos: LIST_A, rocks: null, milestones: "off" }, [TEAM_B]: { todos: LIST_B, rocks: null, milestones: "off" } },
  ...over,
});

async function setup(o: { settings?: NinetySettings; scope?: string[] } = {}) {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const db = openDatabase(":memory:");
  const { env, core } = await prepareNodeEnv(db, {
    TIMEZONE: "UTC",
    OWNER_EMAIL: "owner@example.com",
    MS_TENANT_ID: "test-tenant",
    MS_CLIENT_ID: "test-client",
    MS_CLIENT_SECRET: "test-secret",
    SYNC_SOURCE: "standalone",
    ADAPTERS,
  });
  const handler = createHandler(env as NodeEnv, { publicOrigin: ORIGIN });
  await core.applyStandalone({ op: "list.create", sid: LIST_A, name: "Team A" });
  await core.applyStandalone({ op: "list.create", sid: LIST_B, name: "Team B" });
  const minted = await core.mintAdapterCredential("ninety");
  await core.commitAdapterCredential("ninety", minted.pendingHash);
  await core.addAdapterScope("ninety", o.scope ?? [LIST_A, LIST_B]);
  const { store } = createMemoryStore({ sealKey: "test-seal-key-0123456789abcdef-0123456789" });
  await store.putSettings(o.settings ?? settingsWith(), 0);

  const requests: string[] = [];
  const sent: Mutation[][] = [];
  const cursors: (string | null)[] = [];
  const real = createPotemApi({
    origin: ORIGIN,
    credential: minted.token,
    send: (req) => {
      requests.push(`${req.method} ${new URL(req.url).pathname}`);
      return handler.adapterApi(req);
    },
  });
  // Recorded, and replaceable per test to inject a crash.
  const potem: PotemApi & { mutateHook?: (batch: Mutation[], n: number) => Promise<void> | void } = {
    changes: (c) => {
      cursors.push(c);
      return real.changes(c);
    },
    mutate: async (batch) => {
      sent.push(batch);
      const results = await real.mutate(batch);
      await potem.mutateHook?.(batch, sent.length);
      return results;
    },
    task: (s) => real.task(s),
    info: () => real.info(),
    reportSelf: (s) => real.reportSelf(s),
  };
  // Replaceable per test: the Ninety calls the identity check and the
  // deletion pass make.
  const ninety: Partial<Gone> = {};
  const run = (todos: NinetyTodo[], users: NinetyUser[] = [], now = NOW): Promise<InboundReport> =>
    syncInbound({ potem, ninety: stubNinety(todos, users, ninety).client, store, now });
  const task = (s: string): FeedTask | null => core.syncTask(s)?.data ?? null;
  const tasksIn = async (list: string) => {
    const page = await real.changes(null);
    if ("reset" in page) throw new Error("reset");
    const tasks = page.changes.flatMap((c) => (c.kind === "task" && !c.deleted ? [{ sid: c.id, ...(c.data as FeedTask) }] : []));
    return tasks.filter((t) => t.list_id === list);
  };
  const ops = () => sent.flat();
  return { db, core, handler, store, potem, ninety, run, task, tasksIn, ops, sent, cursors, requests, token: minted.token };
}

const createdFor = (n: number) => createdSid(`todo-${todoId(n)}`);

describe("syncInbound against the Node handler", () => {
  it("creates a task with the marked link in the mapped list", async () => {
    const h = await setup();
    const r = await h.run([todo(1, { description: "<p>Call <b>Pat</b></p>", dueDate: "2026-12-10T00:00:00.000Z" })]);
    expect(r).toMatchObject({ created: 1, errors: [], blocked_lists: [] });
    const t = h.task(createdFor(1));
    expect(t).toMatchObject({ list_id: LIST_A, title: "To-do 1", due: "2026-12-10", body: { content: "Call **Pat**" } });
    expect(t?.links).toMatchObject([{ url: urlOf(1), external_id: `ninety:${todoId(1)}` }]);
    expect(t?.source).toMatchObject({ adapter: "ninety", external_id: todoId(1), url: urlOf(1) });
    const create = h.ops().find((m) => m.op === "task.create")!;
    expect(create.id).toBe(`ninety-create-todo-${todoId(1)}`);
    expect(create.sid).toBe(createdFor(1));
    expect((await h.store.snapshot(`todo-${todoId(1)}`))?.state).toBe("live");
    // A second run with nothing changed sends nothing.
    const before = h.ops().length;
    expect(await h.run([todo(1, { description: "<p>Call <b>Pat</b></p>", dueDate: "2026-12-10T00:00:00.000Z" })])).toMatchObject({ created: 0, updated: 0 });
    expect(h.ops().length).toBe(before);
    await h.handler.drain();
  });

  it("skips completed to-dos older than import_completed_days", async () => {
    const h = await setup({ settings: settingsWith({ import_completed_days: 7 }) });
    const r = await h.run([
      todo(1, { completed: true, completedDate: "2026-11-20T00:00:00.000Z" }),
      todo(2, { completed: true, completedDate: "2026-12-01T00:00:00.000Z" }),
      todo(3),
    ]);
    expect(r.created).toBe(2);
    expect(h.task(createdFor(1))).toBeNull();
    expect(h.task(createdFor(2))?.status).toBe("completed");
    expect(h.task(createdFor(3))?.status).toBe("notStarted");
    await h.handler.drain();
  });

  it("adopts an unmarked task whose link points at the to-do instead of creating", async () => {
    const h = await setup();
    const own = sid(10);
    const link = sid(11);
    await h.core.applyStandalone({ op: "task.create", sid: own, list: LIST_A, fields: { title: "Made by the old integration" }, order: "2026-12-01T00:00:00Z", now_ms: NOW.getTime() });
    await h.core.applyStandalone({ op: "link.create", sid: link, task: own, url: urlOf(1), title: "Ninety", application_name: "Ninety.io", external_id: "legacy-42" });
    const r = await h.run([todo(1, { title: "Renamed in Ninety", description: "Plain note" })]);
    expect(r).toMatchObject({ created: 0, adopted: 1, errors: [] });
    expect(h.ops().some((m) => m.op === "task.create")).toBe(false);
    const t = h.task(own)!;
    expect(t.source).toMatchObject({ adapter: "ninety", external_id: todoId(1) });
    expect(t.links).toMatchObject([{ id: link, url: urlOf(1), external_id: `ninety:${todoId(1)}` }]);
    expect(t.title).toBe("Renamed in Ninety");
    expect(t.body?.content).toBe("Plain note");
    expect((await h.tasksIn(LIST_A)).length).toBe(1);
    await h.handler.drain();
  });

  it("adoption leaves status alone", async () => {
    const h = await setup();
    const own = sid(10);
    await h.core.applyStandalone({ op: "task.create", sid: own, list: LIST_A, fields: { title: "Mine", status: "inProgress" }, order: "2026-12-01T00:00:00Z", now_ms: NOW.getTime() });
    await h.core.applyStandalone({ op: "link.create", sid: sid(11), task: own, url: urlOf(1), title: "Ninety" });
    expect((await h.run([todo(1, { completed: true })])).adopted).toBe(1);
    expect(h.task(own)?.status).toBe("inProgress");
    // A later run with Ninety unchanged still leaves it.
    await h.run([todo(1, { completed: true })]);
    expect(h.task(own)?.status).toBe("inProgress");
    expect(h.ops().some((m) => m.op === "task.update" && "status" in (m.fields ?? {}))).toBe(false);
    await h.handler.drain();
  });

  it("refuses to sync a list whose links aren't complete", async () => {
    const h = await setup();
    const stray = sid(10);
    await h.core.applyStandalone({ op: "task.create", sid: stray, list: LIST_A, fields: { title: "Links not read yet" }, order: "2026-12-01T00:00:00Z", now_ms: NOW.getTime() });
    h.db.prepare("UPDATE tasks SET checklist_synced_at = NULL WHERE task_id = ?").run(stray);
    expect(h.task(stray)?.subresources_complete).toBe(false);
    const r = await h.run([todo(1), todo(2, { teamId: TEAM_B })]);
    expect(r.blocked_lists).toEqual([LIST_A]);
    expect(r.created).toBe(0);
    expect(h.ops().filter((m) => m.op === "task.create" || m.op === "link.update")).toEqual([]);
    await h.handler.drain();
  });

  it("creates and adopts nothing while the server reads no sub-resources", async () => {
    const h = await setup();
    h.potem.info = async () => ({ sub_resources: false, backfill_remaining: 0 });
    const r = await h.run([todo(1), todo(2, { teamId: TEAM_B })]);
    expect(r).toMatchObject({ created: 0, blocked_lists: [LIST_A, LIST_B] });
    expect(r.errors).toContain("sub_resources_unavailable");
    expect(h.ops()).toEqual([]);
    await h.handler.drain();
  });

  it("a scope change restarts the feed from a null cursor", async () => {
    const h = await setup({ scope: [LIST_A] });
    await h.run([todo(1)]);
    const saved = h.cursors.at(-1);
    expect(saved).not.toBeNull();
    await h.core.addAdapterScope("ninety", [LIST_B]);
    h.cursors.length = 0;
    await h.run([todo(1)]);
    expect(h.cursors[0]).not.toBeNull();
    expect(h.cursors[1]).toBeNull();
    await h.handler.drain();
  });

  it("updates only changed fields", async () => {
    const h = await setup();
    await h.run([todo(1, { description: "Same", dueDate: "2026-12-10T00:00:00.000Z" })]);
    const before = h.ops().length;
    const r = await h.run([todo(1, { title: "New title", description: "Same", dueDate: "2026-12-10T00:00:00.000Z" })]);
    expect(r.updated).toBe(1);
    const update = h.ops().slice(before);
    expect(update).toHaveLength(1);
    expect(update[0]).toMatchObject({ op: "task.update", sid: createdFor(1), id: `ninety-todo-${todoId(1)}-1` });
    expect(Object.keys(update[0].fields ?? {})).toEqual(["title"]);
    expect(h.task(createdFor(1))).toMatchObject({ title: "New title", due: "2026-12-10", body: { content: "Same" } });
    await h.handler.drain();
  });

  it("complete, reopen, complete applies three times", async () => {
    const h = await setup();
    await h.run([todo(1)]);
    const statuses: string[] = [];
    for (const completed of [true, false, true]) {
      expect((await h.run([todo(1, { completed })])).updated).toBe(1);
      statuses.push(h.task(createdFor(1))!.status);
    }
    expect(statuses).toEqual(["completed", "notStarted", "completed"]);
    const updates = h.ops().filter((m) => m.op === "task.update");
    expect(updates.map((m) => [m.id, m.fields?.status])).toEqual([
      [`ninety-todo-${todoId(1)}-1`, "completed"],
      [`ninety-todo-${todoId(1)}-2`, "reopen"],
      [`ninety-todo-${todoId(1)}-3`, "completed"],
    ]);
    await h.handler.drain();
  });

  it("a create retried after the to-do changed makes one task", async () => {
    const h = await setup();
    // The create reaches the server, then the adapter dies before it stores anything.
    h.potem.mutateHook = () => {
      throw new Error("crash after the server answered");
    };
    await expect(h.run([todo(1)])).rejects.toThrow("crash");
    expect(await h.store.snapshot(`todo-${todoId(1)}`)).toBeNull();
    h.potem.mutateHook = undefined;
    const r = await h.run([todo(1, { title: "Changed meanwhile" })]);
    expect(r.errors).toEqual([]);
    const tasks = await h.tasksIn(LIST_A);
    expect(tasks.map((t) => [t.sid, t.title])).toEqual([[createdFor(1), "Changed meanwhile"]]);
    await h.handler.drain();
  });

  it("a retry after a crash reuses the stored mutation id", async () => {
    const h = await setup();
    await h.run([todo(1)]);
    h.potem.mutateHook = () => {
      throw new Error("crash after the server answered");
    };
    await expect(h.run([todo(1, { completed: true })])).rejects.toThrow("crash");
    h.potem.mutateHook = undefined;
    // Reopened in Ninety meanwhile: the stored completion goes first, under its id.
    const r = await h.run([todo(1, { completed: false })]);
    expect(r.errors).toEqual([]);
    const updates = h.ops().filter((m) => m.op === "task.update");
    expect(updates.map((m) => [m.id, m.fields?.status])).toEqual([
      [`ninety-todo-${todoId(1)}-1`, "completed"],
      [`ninety-todo-${todoId(1)}-1`, "completed"],
      [`ninety-todo-${todoId(1)}-2`, "reopen"],
    ]);
    expect(h.task(createdFor(1))?.status).toBe("notStarted");
    await h.handler.drain();
  });

  it("reads a resent mutation's stored rejection as a rejection", async () => {
    const h = await setup();
    await h.run([todo(1)]);
    // The owner deletes the task just before the update arrives; the adapter
    // dies before it reads the answer.
    const mutate = h.potem.mutate;
    h.potem.mutate = async (batch) => {
      await h.core.applyStandalone({ op: "task.delete", task: createdFor(1) });
      const results = await mutate(batch);
      expect(results[0].status).toBe("rejected");
      throw new Error("crash after the server answered");
    };
    await expect(h.run([todo(1, { title: "Changed" })])).rejects.toThrow("crash");
    h.potem.mutate = mutate;
    const r = await h.run([todo(1, { title: "Changed" })]);
    const resent = h.ops().filter((m) => m.op === "task.update");
    expect(resent.map((m) => m.id)).toEqual([`ninety-todo-${todoId(1)}-1`, `ninety-todo-${todoId(1)}-1`]);
    expect(r.updated).toBe(0);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatch(new RegExp(`^todo-${todoId(1)}: `));
    expect(await h.store.getMeta(`pending:todo-${todoId(1)}`)).toBe("");
    await h.handler.drain();
  });

  it("a create the server rejected is tried under a new id once the cause is gone", async () => {
    const outside = sid(950);
    const h = await setup({ settings: settingsWith({ teams: { [TEAM_A]: { todos: outside, rocks: null, milestones: "off" } } }) });
    const r1 = await h.run([todo(1)]);
    expect(r1.errors).toEqual([`todo-${todoId(1)}: adapter_scope`]);
    // A resend of the same id would be answered from the stored rejection.
    await h.store.putSettings(settingsWith(), 1);
    const r2 = await h.run([todo(1)]);
    expect(r2).toMatchObject({ created: 1, errors: [] });
    expect(h.ops().filter((m) => m.op === "task.create").map((m) => m.id)).toEqual([
      `ninety-create-todo-${todoId(1)}`,
      `ninety-create-todo-${todoId(1)}-r1`,
    ]);
    expect(h.task(createdFor(1))?.list_id).toBe(LIST_A);
    await h.handler.drain();
  });

  it("team change moves the task", async () => {
    const h = await setup();
    await h.run([todo(1)]);
    const r = await h.run([todo(1, { teamId: TEAM_B })]);
    expect(r.moved).toBe(1);
    expect(h.task(createdFor(1))?.list_id).toBe(LIST_B);
    expect((await h.store.snapshot(`todo-${todoId(1)}`))?.list_sid).toBe(LIST_B);
    await h.handler.drain();
  });

  it("team mapped to null keeps the task and stops updating it", async () => {
    const h = await setup();
    await h.run([todo(1)]);
    await h.store.putSettings(settingsWith({ teams: { [TEAM_A]: { todos: null, rocks: null, milestones: "off" } } }), 1);
    const r = await h.run([todo(1, { title: "Not synced any more" })]);
    expect(r.released).toBe(1);
    expect(h.task(createdFor(1))?.title).toBe("To-do 1");
    expect((await h.store.snapshot(`todo-${todoId(1)}`))?.state).toBe("released");
    expect((await h.run([todo(1, { title: "Still not" })])).updated).toBe(0);
    expect(h.task(createdFor(1))?.title).toBe("To-do 1");
    await h.handler.drain();
  });

  it("an owner-deleted task is not recreated", async () => {
    const h = await setup();
    await h.run([todo(1)]);
    await h.core.applyStandalone({ op: "task.delete", task: createdFor(1) });
    const r = await h.run([todo(1, { title: "Edited in Ninety" })]);
    expect(r).toMatchObject({ created: 0, owner_deleted: 1 });
    expect((await h.store.snapshot(`todo-${todoId(1)}`))?.state).toBe("owner_deleted");
    expect((await h.run([todo(1, { title: "Again" })])).created).toBe(0);
    expect(h.ops().filter((m) => m.op === "task.create")).toHaveLength(1);
    await h.handler.drain();
  });

  it("archived completed to-do changes nothing", async () => {
    const h = await setup({ settings: settingsWith({ import_completed_days: 7 }) });
    await h.run([todo(1, { completed: true, completedDate: "2026-12-02T00:00:00.000Z" })]);
    const before = h.ops().length;
    const r = await h.run([todo(1, { completed: true, archived: true, title: "Archived" })]);
    expect(r).toMatchObject({ created: 0, updated: 0 });
    expect(h.ops().length).toBe(before);
    expect(h.task(createdFor(1))?.title).toBe("To-do 1");
    // An archived to-do with no task isn't imported either.
    expect((await h.run([todo(2, { completed: true, archived: true })])).created).toBe(0);
    await h.handler.drain();
  });

  it("a crash mid-batch keeps the snapshots already applied", async () => {
    const h = await setup();
    const todos = Array.from({ length: 30 }, (_, i) => todo(i + 1));
    h.potem.mutateHook = (_batch, n) => {
      if (n === 2) throw new Error("crash in the second batch");
    };
    await expect(h.run(todos)).rejects.toThrow("crash");
    expect((await h.store.snapshots()).length).toBe(25);
    h.potem.mutateHook = undefined;
    const before = h.ops().filter((m) => m.op === "task.create").length;
    await h.run(todos);
    expect((await h.store.snapshots()).length).toBe(30);
    expect((await h.tasksIn(LIST_A)).length).toBe(30);
    // The 25 stored creates weren't sent again.
    expect(h.ops().filter((m) => m.op === "task.create").length - before).toBe(0);
    await h.handler.drain();
  });

  it("creates a new list once and reuses its sid", async () => {
    const h = await setup({ settings: settingsWith({ unmapped_teams: { new: "Ninety (other teams)" } }) });
    const other = "bbbbbbbbbbbbbbbbbbbbbbb9";
    await h.run([todo(1, { teamId: other })]);
    await h.run([todo(1, { teamId: other }), todo(2, { teamId: other })]);
    const creates = h.ops().filter((m) => m.op === "list.create");
    expect(creates).toHaveLength(1);
    expect(creates[0].fields).toEqual({ name: "Ninety (other teams)" });
    expect(h.task(createdFor(1))?.list_id).toBe(creates[0].sid);
    expect(h.task(createdFor(2))?.list_id).toBe(creates[0].sid);
    await h.handler.drain();
  });

  it("gives an owned task back its mark link when the link is missing", async () => {
    const h = await setup();
    await h.run([todo(1)]);
    const link = h.task(createdFor(1))!.links[0].id;
    // A crash between the ownership row and the link left the task without it.
    await h.core.applyStandalone({ op: "link.delete", link });
    expect(h.task(createdFor(1))?.links).toEqual([]);
    const r = await h.run([todo(1)]);
    expect(r.repaired).toBe(1);
    expect(h.task(createdFor(1))?.links).toMatchObject([{ url: urlOf(1), external_id: `ninety:${todoId(1)}` }]);
    expect(h.task(createdFor(1))?.source?.url).toBe(urlOf(1));
    // Repaired once: the next run sends nothing.
    const before = h.ops().length;
    await h.run([todo(1)]);
    expect(h.ops().length).toBe(before);
    await h.handler.drain();
  });

  it("comment authors resolve through users() and are cached per tick", async () => {
    const h = await setup();
    const users: NinetyUser[] = [{ id: ME, firstName: "Pat", lastName: "Example", teamIds: [] }];
    const comment = (text: string, at: string): NinetyComment => ({ userId: ME, text, createdDate: at });
    const t1 = todo(1, { comments: [comment("<p>First <b>note</b></p>", "2026-12-01T10:00:00.000Z")] });
    const t2 = todo(2, { comments: [comment("Second", "2026-12-01T11:00:00Z"), { userId: "aaaaaaaaaaaaaaaaaaaaaaa8", text: "x", createdDate: "2026-12-01T12:00:00Z" }] });
    const ninety = stubNinety([t1, t2], users);
    await syncInbound({ potem: h.potem, ninety: ninety.client, store: h.store, now: NOW });
    expect(ninety.calls.users).toBe(1);
    expect(h.task(createdFor(1))?.source?.comments).toEqual([{ author: "Pat Example", at: "2026-12-01T10:00:00.000Z", edited_at: null, text: "First note" }]);
    expect(h.task(createdFor(2))?.source?.comments.map((c) => c.author)).toEqual(["Pat Example", "Unknown user"]);
    // The next tick reads them again: a name changed in Ninety comes through.
    await syncInbound({ potem: h.potem, ninety: ninety.client, store: h.store, now: NOW });
    expect(ninety.calls.users).toBe(2);
    await h.handler.drain();
  });

  it("stops on a 401 for its credential and reports it, without retrying", async () => {
    const h = await setup();
    await h.run([todo(1)]);
    await h.core.deleteAdapter("ninety");
    h.requests.length = 0;
    const r = await h.run([todo(1, { title: "Changed" }), todo(2)]);
    expect(r.stopped).toBe("credential_revoked");
    expect(r.errors).toContain("credential_revoked");
    expect(h.requests).toHaveLength(1);
    await h.handler.drain();
  });

  it("excluding a list and including it again keeps the task syncing", async () => {
    const h = await setup();
    await h.run([todo(1)]);
    await h.core.updateListsConfig({ overrides: { [LIST_A]: "excluded" } });
    const hidden = await h.run([todo(1, { title: "While hidden" })]);
    expect(hidden).toMatchObject({ owner_deleted: 0, missing: 1, updated: 0, errors: [] });
    expect(await h.store.snapshot(`todo-${todoId(1)}`)).toMatchObject({ state: "live", missing: true });
    await h.core.updateListsConfig({ overrides: { [LIST_A]: "todo" } });
    const back = await h.run([todo(1, { title: "Back" })]);
    expect(back).toMatchObject({ owner_deleted: 0, missing: 0, updated: 1 });
    expect(h.task(createdFor(1))?.title).toBe("Back");
    expect((await h.store.snapshot(`todo-${todoId(1)}`))?.missing).toBeFalsy();
    await h.handler.drain();
  });

  it("a null-cursor pull with a task missing marks nothing deleted", async () => {
    const h = await setup();
    await h.run([todo(1)]);
    await h.core.applyStandalone({ op: "task.delete", task: createdFor(1) });
    // The adapter lost its cursor: the next pull is a full one, with no deletion records.
    const mirror = JSON.parse((await h.store.getMeta("inbound_feed"))!);
    await h.store.putMeta("inbound_feed", JSON.stringify({ ...mirror, cursor: null }));
    const r = await h.run([todo(1, { title: "Edited" })]);
    expect(r).toMatchObject({ owner_deleted: 0, missing: 1, created: 0, updated: 0 });
    expect(await h.store.snapshot(`todo-${todoId(1)}`)).toMatchObject({ state: "live", missing: true });
    await h.handler.drain();
  });

  it("a deletion record is owner_deleted only with 404 and a live last list", async () => {
    // The task still answers GET /tasks/{sid}: not deleted.
    const h = await setup();
    await h.run([todo(1)]);
    const kept = h.task(createdFor(1));
    await h.core.applyStandalone({ op: "task.delete", task: createdFor(1) });
    const task = h.potem.task;
    h.potem.task = async (s) => (s === createdFor(1) ? kept : task(s));
    expect(await h.run([todo(1)])).toMatchObject({ owner_deleted: 0, missing: 1 });
    expect((await h.store.snapshot(`todo-${todoId(1)}`))?.state).toBe("live");
    await h.handler.drain();

    // 404, but its list left the feed in the same pull (excluded): not deleted.
    const g = await setup();
    await g.run([todo(1)]);
    await g.core.updateListsConfig({ overrides: { [LIST_A]: "excluded" } });
    expect(await g.run([todo(1)])).toMatchObject({ owner_deleted: 0, missing: 1 });
    // 404 and its list still live: the owner deleted it.
    const other = await g.run([todo(2, { teamId: TEAM_B })]);
    expect(other.created).toBe(1);
    await g.core.applyStandalone({ op: "task.delete", task: createdFor(2) });
    expect(await g.run([todo(2, { teamId: TEAM_B })])).toMatchObject({ owner_deleted: 1 });
    expect((await g.store.snapshot(`todo-${todoId(2)}`))?.state).toBe("owner_deleted");
    await g.handler.drain();
  });

  it("a resent create whose task was deleted meanwhile is recorded once, without an error", async () => {
    const h = await setup();
    h.potem.mutateHook = () => {
      throw new Error("crash after the server answered");
    };
    await expect(h.run([todo(1)])).rejects.toThrow("crash");
    h.potem.mutateHook = undefined;
    await h.core.applyStandalone({ op: "task.delete", task: createdFor(1) });
    const r1 = await h.run([todo(1)]);
    expect(r1.errors).toEqual([]);
    expect(await h.store.snapshot(`todo-${todoId(1)}`)).toMatchObject({ task_sid: createdFor(1), state: "live", missing: true });
    const before = h.ops().length;
    const r2 = await h.run([todo(1)]);
    expect(r2.errors).toEqual([]);
    expect(h.ops().length).toBe(before);
    await h.handler.drain();
  });

  it("a rejected create waits for its list, the settings, a feed restart or the backoff", async () => {
    const outside = sid(950);
    const h = await setup({ settings: settingsWith({ teams: { [TEAM_A]: { todos: outside, rocks: null, milestones: "off" } } }) });
    const creates = () => h.ops().filter((m) => m.op === "task.create").map((m) => m.id);
    const base = `ninety-create-todo-${todoId(1)}`;
    expect((await h.run([todo(1)])).errors).toEqual([`todo-${todoId(1)}: adapter_scope`]);
    // Nothing changed and the backoff (2 × 5 minutes) hasn't run out: not sent.
    const waiting = await h.run([todo(1)], [], new Date(NOW.getTime() + 9 * 60_000));
    expect(waiting.errors).toEqual([`todo-${todoId(1)}: adapter_scope`]);
    expect(creates()).toEqual([base]);
    // The backoff ran out: tried again, refused again (n = 2, next wait 20 minutes).
    await h.run([todo(1)], [], new Date(NOW.getTime() + 11 * 60_000));
    expect(creates()).toEqual([base, `${base}-r1`]);
    await h.run([todo(1)], [], new Date(NOW.getTime() + 12 * 60_000));
    expect(creates()).toEqual([base, `${base}-r1`]);
    // A feed restart (the scope changed) retries at once.
    await h.core.addAdapterScope("ninety", [sid(951)]);
    await h.run([todo(1)], [], new Date(NOW.getTime() + 13 * 60_000));
    expect(creates()).toEqual([base, `${base}-r1`, `${base}-r2`]);
    // So does a settings change.
    await h.store.putSettings(settingsWith(), 1);
    expect(await h.run([todo(1)], [], new Date(NOW.getTime() + 14 * 60_000))).toMatchObject({ created: 1, errors: [] });
    expect(creates()).toEqual([base, `${base}-r1`, `${base}-r2`, `${base}-r3`]);
    await h.handler.drain();
  });

  it("a rejected new list waits for the backoff before a new sid", async () => {
    const h = await setup({ settings: settingsWith({ unmapped_teams: { new: "Other teams" } }) });
    // A sid the server already knows as someone else's list: refused.
    await h.store.putMeta("new_list:Other teams", JSON.stringify({ sid: LIST_B, made: false }));
    const other = "bbbbbbbbbbbbbbbbbbbbbbb9";
    const lists = () => h.ops().filter((m) => m.op === "list.create");
    expect((await h.run([todo(1, { teamId: other })])).errors).toContain("list_create_adapter_scope");
    await h.run([todo(1, { teamId: other })], [], new Date(NOW.getTime() + 9 * 60_000));
    expect(lists()).toHaveLength(1);
    const r = await h.run([todo(1, { teamId: other })], [], new Date(NOW.getTime() + 11 * 60_000));
    expect(lists()).toHaveLength(2);
    expect(lists()[1].sid).not.toBe(LIST_B);
    expect(r.created).toBe(1);
    expect(h.task(createdFor(1))?.list_id).toBe(lists()[1].sid);
    await h.handler.drain();
  });

  it("completed tasks in a reference list and flagged email don't block creates", async () => {
    const h = await setup();
    const done = sid(20);
    const flagged = sid(21);
    await h.core.applyStandalone({ op: "task.create", sid: done, list: LIST_A, fields: { title: "Old", status: "completed" }, order: "2026-12-01T00:00:00Z", now_ms: NOW.getTime() });
    await h.core.applyStandalone({ op: "task.create", sid: flagged, list: LIST_B, fields: { title: "Flagged mail" }, order: "2026-12-01T00:00:00Z", now_ms: NOW.getTime() });
    await h.core.updateListsConfig({ overrides: { [LIST_A]: "reference" } });
    h.db.prepare("UPDATE lists SET wellknown = 'flaggedEmails' WHERE list_id = ?").run(LIST_B);
    h.db.prepare("UPDATE tasks SET checklist_synced_at = NULL WHERE task_id IN (?, ?)").run(done, flagged);
    expect(h.task(done)?.subresources_complete).toBe(false);
    const r = await h.run([todo(1)]);
    expect(r).toMatchObject({ created: 1, blocked_lists: [] });
    await h.handler.drain();
  });

  it("only backfill the feed can't account for blocks every target", async () => {
    const h = await setup();
    await h.run([todo(1)]);
    // The adapter's own task is waiting for the scan: backfill 1, and the feed shows it.
    h.db.prepare("UPDATE tasks SET checklist_synced_at = NULL WHERE task_id = ?").run(createdFor(1));
    await h.core.applyStandalone({ op: "task.update", task: createdFor(1), fields: { title: "To-do 1" }, now_ms: NOW.getTime() });
    const r = await h.run([todo(1), todo(2)]);
    expect(r).toMatchObject({ created: 1, blocked_lists: [] });
    // Backfill the feed doesn't show: nothing can be trusted.
    h.potem.info = async () => ({ sub_resources: true, backfill_remaining: 5 });
    const blocked = await h.run([todo(1), todo(2), todo(3, { teamId: TEAM_B })]);
    expect(blocked).toMatchObject({ created: 0, blocked_lists: [LIST_A, LIST_B] });
    await h.handler.drain();
  });

  it("a create taken back after a crash still sends a completion made meanwhile", async () => {
    const h = await setup();
    h.potem.mutateHook = () => {
      throw new Error("crash after the server answered");
    };
    await expect(h.run([todo(1)])).rejects.toThrow("crash");
    h.potem.mutateHook = undefined;
    await h.run([todo(1, { completed: true })]);
    expect(h.task(createdFor(1))?.status).toBe("completed");
    await h.handler.drain();
  });

  it("repairs a missing mark link only once the task's links are read", async () => {
    const h = await setup();
    await h.run([todo(1)]);
    await h.core.applyStandalone({ op: "link.delete", link: h.task(createdFor(1))!.links[0].id });
    h.db.prepare("UPDATE tasks SET checklist_synced_at = NULL WHERE task_id = ?").run(createdFor(1));
    await h.core.applyStandalone({ op: "task.update", task: createdFor(1), fields: { title: "To-do 1" }, now_ms: NOW.getTime() });
    expect((await h.run([todo(1)])).repaired).toBe(0);
    expect(h.ops().some((m) => m.op === "link.create")).toBe(false);
    await h.handler.drain();
  });

  it("a repair the server refuses waits like a refused create", async () => {
    const h = await setup();
    await h.run([todo(1)]);
    await h.core.applyStandalone({ op: "link.delete", link: h.task(createdFor(1))!.links[0].id });
    // The server allows an adapter to mark its own task again anywhere, so
    // the refusal is stubbed: every marking link.update answers adapter_scope.
    const mutate = h.potem.mutate;
    let attempts = 0;
    h.potem.mutate = async (batch) => {
      const marks = batch.filter((m) => m.op === "link.update");
      attempts += marks.length;
      const results = await mutate(batch.filter((m) => m.op !== "link.update"));
      return [...results, ...marks.map((m) => ({ id: m.id, status: "rejected" as const, error: "adapter_scope" }))];
    };
    expect((await h.run([todo(1)])).errors).toEqual([`todo-${todoId(1)}: adapter_scope`]);
    expect(attempts).toBe(1);
    const r = await h.run([todo(1)], [], new Date(NOW.getTime() + 9 * 60_000));
    expect(r.errors).toEqual([`todo-${todoId(1)}: adapter_scope`]);
    expect(attempts).toBe(1);
    await h.run([todo(1)], [], new Date(NOW.getTime() + 11 * 60_000));
    expect(attempts).toBe(2);
    await h.handler.drain();
  });

  it("a task the owner moved out of the mapped lists is left alone, and resumes when moved back", async () => {
    const h = await setup();
    await h.run([todo(1)]);
    const outside = sid(970);
    await h.core.applyStandalone({ op: "list.create", sid: outside, name: "Elsewhere" });
    await h.core.applyStandalone({ op: "task.move", task: createdFor(1), list: outside });
    const before = h.ops().length;
    const away = await h.run([todo(1, { title: "Renamed" })]);
    expect(away).toMatchObject({ updated: 0, moved: 0, owner_deleted: 0, errors: [] });
    expect(h.ops().length).toBe(before);
    expect((await h.store.snapshot(`todo-${todoId(1)}`))?.state).toBe("live");
    await h.core.applyStandalone({ op: "task.move", task: createdFor(1), list: LIST_A });
    expect(await h.run([todo(1, { title: "Renamed" })])).toMatchObject({ updated: 1 });
    expect(h.task(createdFor(1))?.title).toBe("Renamed");
    await h.handler.drain();
  });

  it("a create answered deleted is judged like any other vanished task", async () => {
    const h = await setup();
    h.potem.mutateHook = () => {
      throw new Error("crash after the server answered");
    };
    await expect(h.run([todo(1)])).rejects.toThrow("crash");
    h.potem.mutateHook = undefined;
    await h.core.applyStandalone({ op: "task.delete", task: createdFor(1) });
    // A later attempt under a new id finds the sid deleted.
    await h.store.putMeta(`rejections:todo-${todoId(1)}`, JSON.stringify({ n: 1, list: LIST_A, settings_rev: 1, resets: 0, at: 0, error: "x" }));
    const r = await h.run([todo(1)]);
    expect(h.sent.at(-1)?.[0]).toMatchObject({ id: `ninety-create-todo-${todoId(1)}-r1` });
    // The feed never showed the task live, so no last list: not owner_deleted.
    expect(r).toMatchObject({ owner_deleted: 0, missing: 1, errors: [] });
    expect(await h.store.snapshot(`todo-${todoId(1)}`)).toMatchObject({ state: "live", missing: true });
    await h.handler.drain();
  });

  it("forgets the last list of a task no longer seen anywhere", async () => {
    const h = await setup();
    const plain = sid(30);
    await h.core.applyStandalone({ op: "task.create", sid: plain, list: LIST_A, fields: { title: "Owner's" }, order: "2026-12-01T00:00:00Z", now_ms: NOW.getTime() });
    await h.run([todo(1)]);
    const feed = async () => JSON.parse((await h.store.getMeta("inbound_feed"))!) as { cursor: string | null; last_list: Record<string, string> };
    expect(Object.keys((await feed()).last_list)).toContain(plain);
    await h.core.applyStandalone({ op: "task.delete", task: plain });
    await h.store.putMeta("inbound_feed", JSON.stringify({ ...(await feed()), cursor: null }));
    await h.run([todo(1)]);
    expect(Object.keys((await feed()).last_list)).toEqual([createdFor(1)]);
    await h.handler.drain();
  });

  it("a pending mutation for a missing task waits, and is sent again when it is back", async () => {
    const h = await setup();
    await h.run([todo(1)]);
    h.potem.mutateHook = (batch) => {
      if (batch.some((m) => m.op === "task.update")) throw new Error("crash after the server answered");
    };
    await expect(h.run([todo(1, { title: "Edited" })])).rejects.toThrow("crash");
    h.potem.mutateHook = undefined;
    const pending = await h.store.getMeta(`pending:todo-${todoId(1)}`);
    expect(pending).toBeTruthy();
    await h.core.updateListsConfig({ overrides: { [LIST_A]: "excluded" } });
    const before = h.ops().length;
    expect(await h.run([todo(1, { title: "Edited" })])).toMatchObject({ missing: 1, errors: [] });
    expect(h.ops().length).toBe(before);
    expect(await h.store.getMeta(`pending:todo-${todoId(1)}`)).toBe(pending);
    await h.core.updateListsConfig({ overrides: { [LIST_A]: "todo" } });
    expect(await h.run([todo(1, { title: "Edited" })])).toMatchObject({ updated: 1, missing: 0 });
    expect(h.ops().slice(before).map((m) => m.id)).toEqual([`ninety-todo-${todoId(1)}-1`]);
    expect(await h.store.getMeta(`pending:todo-${todoId(1)}`)).toBe("");
    await h.handler.drain();
  });
});

// Ninety's company list marks these to-dos deleted (the admin path): proof
// on its own, so the task goes on this tick.
function deletedInNinety(h: { ninety: Partial<Gone> }, ...ns: number[]) {
  h.ninety.companyTodos = async () =>
    ns.map((n) => ({ id: todoId(n), userId: ME, companyId: COMPANY, title: `To-do ${n}`, deleted: true }));
}

describe("syncInbound: identity and deletions", () => {
  const SOMEONE = "aaaaaaaaaaaaaaaaaaaaaaa8";
  const ten = () => Array.from({ length: 10 }, (_, i) => todo(i + 1));
  const without = (...gone: number[]) => ten().filter((t) => !gone.includes(Number.parseInt(t.id.slice(-4), 16)));
  const deletes = (h: { ops(): Mutation[] }) => h.ops().filter((m) => m.op === "task.delete");

  it("an identity change on a tick stops the sync and deletes nothing", async () => {
    const h = await setup();
    await h.run([todo(1)]);
    const before = h.ops().length;
    h.ninety.usersByEmail = async () => [{ id: SOMEONE, primaryEmail: "owner@example.com", teamIds: [] }];
    const r = await h.run([todo(2, { userId: SOMEONE })]);
    expect(r).toMatchObject({ stopped: "identity_mismatch", errors: ["identity_mismatch"], deleted: 0, created: 0 });
    expect(h.ops().length).toBe(before);
    expect(h.task(createdFor(1))).not.toBeNull();
    expect((await h.store.snapshot(`todo-${todoId(1)}`))?.state).toBe("live");
    await h.handler.drain();
  });

  it("an identity Ninety can't confirm changes nothing and is asked again next tick", async () => {
    const h = await setup();
    await h.run([todo(1)]);
    const before = h.ops().length;
    h.ninety.usersByEmail = async () => {
      throw new NinetyError("network", "stub");
    };
    deletedInNinety(h, ...Array.from({ length: 10 }, (_, i) => i + 1));
    const r = await h.run([todo(2)]);
    expect(r).toMatchObject({ errors: ["identity_unavailable"], deleted: 0, created: 0 });
    expect(r.stopped).toBeUndefined();
    expect(h.ops().length).toBe(before);
    delete h.ninety.usersByEmail;
    expect(await h.run([todo(1), todo(2)])).toMatchObject({ created: 1, errors: [] });
    await h.handler.drain();
  });

  it("a deleted to-do deletes its task, flagged deleted_by_adapter before the delete", async () => {
    const h = await setup();
    await h.run(ten());
    const snapId = `todo-${todoId(10)}`;
    await h.store.putMeta(`rejections:${snapId}`, JSON.stringify({ n: 1 }));
    deletedInNinety(h, 10);
    let stateAtDelete: string | undefined;
    h.potem.mutateHook = async (batch) => {
      if (batch.some((m) => m.op === "task.delete")) stateAtDelete = (await h.store.snapshot(snapId))?.state;
    };
    const r = await h.run(without(10));
    expect(r).toMatchObject({ deleted: 1, owner_deleted: 0, errors: [] });
    expect(stateAtDelete).toBe("deleted_by_adapter");
    expect(deletes(h).map((m) => m.sid)).toEqual([createdFor(10)]);
    expect(h.task(createdFor(10))).toBeNull();
    expect(await h.store.getMeta(`pending:${snapId}`)).toBe("");
    expect(await h.store.getMeta(`rejections:${snapId}`)).toBe("");
    // The feed's deletion record is the adapter's own: nothing more happens.
    expect(await h.run(without(10))).toMatchObject({ deleted: 0, owner_deleted: 0, created: 0 });
    await h.handler.drain();
  });

  it("a delete cut off by a crash is sent again under the same id", async () => {
    const h = await setup();
    await h.run(ten());
    deletedInNinety(h, ...Array.from({ length: 10 }, (_, i) => i + 1));
    h.potem.mutateHook = (batch) => {
      if (batch.some((m) => m.op === "task.delete")) throw new Error("crash after the server answered");
    };
    await expect(h.run(without(10))).rejects.toThrow("crash");
    h.potem.mutateHook = undefined;
    const first = deletes(h).map((m) => m.id);
    expect(await h.run(without(10))).toMatchObject({ deleted: 1, owner_deleted: 0, created: 0 });
    expect(deletes(h).map((m) => m.id)).toEqual([...first, ...first]);
    expect(await h.store.getMeta(`pending:todo-${todoId(10)}`)).toBe("");
    await h.handler.drain();
  });

  it("a reassigned to-do deletes its task (spec rule 5)", async () => {
    const h = await setup();
    await h.run(ten());
    h.ninety.getTodo = async (id) => todo(Number.parseInt(id.slice(-4), 16), { userId: SOMEONE });
    expect(await h.run(without(3))).toMatchObject({ deleted: 1 });
    expect(h.task(createdFor(3))).toBeNull();
    await h.handler.drain();
  });

  it("an archived to-do gone from the results keeps its task", async () => {
    const h = await setup();
    await h.run(ten());
    h.ninety.getTodo = async () => todo(3, { archived: true, completed: true });
    expect(await h.run(without(3))).toMatchObject({ deleted: 0, errors: [] });
    expect(h.task(createdFor(3))).not.toBeNull();
    await h.handler.drain();
  });

  it("stops and deletes nothing past the circuit breaker", async () => {
    const h = await setup();
    await h.run(ten());
    const before = h.ops().length;
    deletedInNinety(h, ...Array.from({ length: 10 }, (_, i) => i + 1));
    // 2 of 10 is more than 10 %. The rest of the sync stops too.
    const r = await h.run(without(9, 10).map((t) => (t.id === todoId(1) ? { ...t, title: "Edited" } : t)));
    expect(r).toMatchObject({ stopped: "deletions_held", pending_deletions: 2, deleted: 0, updated: 0 });
    expect(h.ops().length).toBe(before);
    expect(h.task(createdFor(9))).not.toBeNull();
    expect((await h.store.snapshot(`todo-${todoId(9)}`))?.state).toBe("live");
    await h.handler.drain();
  });

  it("confirm_deletions allows exactly the counted pass", async () => {
    const h = await setup();
    await h.run(ten());
    deletedInNinety(h, ...Array.from({ length: 10 }, (_, i) => i + 1));
    expect(await h.run(without(9, 10))).toMatchObject({ pending_deletions: 2 });
    expect(await confirmDeletions(h.store, 3)).toMatchObject({ status: 422, pending_deletions: 2 });
    expect(await confirmDeletions(h.store, 2)).toEqual({ ok: true });
    // A larger pass on the next tick isn't the confirmed one: held again.
    expect(await h.run(without(8, 9, 10))).toMatchObject({ stopped: "deletions_held", pending_deletions: 3, deleted: 0 });
    expect(await confirmDeletions(h.store, 3)).toEqual({ ok: true });
    expect(await h.run(without(8, 9, 10))).toMatchObject({ deleted: 3, errors: [] });
    expect(deletes(h).map((m) => m.sid).sort()).toEqual([createdFor(8), createdFor(9), createdFor(10)].sort());
    // Used up: the next held pass needs its own confirmation.
    expect(await confirmDeletions(h.store, 3)).toMatchObject({ status: 409 });
    await h.handler.drain();
  });

  it("missing snapshots don't count as live and are never deleted", async () => {
    const h = await setup();
    await h.run([...Array.from({ length: 9 }, (_, i) => todo(i + 1)), todo(10, { teamId: TEAM_B })]);
    await h.core.updateListsConfig({ overrides: { [LIST_B]: "excluded" } });
    deletedInNinety(h, ...Array.from({ length: 10 }, (_, i) => i + 1));
    // To-do 10's task is missing: not a candidate. 1 of the 9 live is more than 10 %.
    const r = await h.run(without(1, 10));
    expect(r).toMatchObject({ stopped: "deletions_held", pending_deletions: 1 });
    await confirmDeletions(h.store, 1);
    expect(await h.run(without(1, 10))).toMatchObject({ deleted: 1 });
    expect(deletes(h).map((m) => m.sid)).toEqual([createdFor(1)]);
    expect((await h.store.snapshot(`todo-${todoId(10)}`))?.state).toBe("live");
    await h.handler.drain();
  });

  it("a personal to-do is created in the personal list and never counts as gone", async () => {
    const h = await setup({ settings: settingsWith({ personal: { todos: LIST_B } }) });
    const own = todo(5, { isPersonal: true, teamId: null });
    expect(await h.run([todo(1), own])).toMatchObject({ created: 2 });
    expect(h.task(createdFor(5))?.list_id).toBe(LIST_B);
    let company = 0;
    h.ninety.companyTodos = async () => {
      company++;
      return [];
    };
    expect(await h.run([todo(1), own])).toMatchObject({ deleted: 0, errors: [] });
    // Nothing was gone, so Ninety wasn't asked why.
    expect(company).toBe(0);
    await h.handler.drain();
  });

  it("a delete interrupted before its snapshot was flagged isn't sent once the to-do is back", async () => {
    const h = await setup();
    await h.run(ten());
    deletedInNinety(h, 10);
    const put = h.store.putSnapshot;
    let failed = false;
    h.store.putSnapshot = async (s) => {
      if (!failed && s.state === "deleted_by_adapter") {
        failed = true;
        throw new Error("crash between the writes");
      }
      return put(s);
    };
    await expect(h.run(without(10))).rejects.toThrow("crash");
    h.store.putSnapshot = put;
    expect(JSON.parse((await h.store.getMeta(`pending:todo-${todoId(10)}`))!)).toMatchObject({ kind: "delete" });
    // The to-do is back in the results (the deletion was a mistake upstream).
    h.ninety.companyTodos = async () => [];
    const r = await h.run(ten().map((t) => (t.id === todoId(10) ? { ...t, title: "Back" } : t)));
    expect(r).toMatchObject({ deleted: 0, updated: 1, errors: [] });
    expect(deletes(h)).toEqual([]);
    expect(h.task(createdFor(10))?.title).toBe("Back");
    expect(await h.store.getMeta(`pending:todo-${todoId(10)}`)).toBe("");
    await h.handler.drain();
  });
});
