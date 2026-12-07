// Lifecycle actions, the sync pass, removal and token warnings against the
// real Node handler, with a stub Ninety. Nothing here reaches Ninety.
import { afterEach, describe, expect, it, vi } from "vitest";
import { NinetyError } from "@potem/ninety/client";
import type { NinetyTodo } from "@potem/ninety/types";
import { INSTALL_ID_META, createdSid } from "./ids";
import { IDENTITY_META } from "./identity";
import { localState, reconcileReport, removeStep, runAction, syncPass } from "./lifecycle";
import { createPotemApi } from "./potem-api";
import { ninetyWorld } from "./lifecycle-harness.test-support";
import { LIST_A, LIST_B, NOW, ORIGIN, TEAM_A, createdFor, settingsWith, setup, sid, todo, todoId } from "./node-harness.test-support";
import { FEED_META } from "./feed";
import { PotemError } from "./potem-api";
import { TOKEN_HOLD_META, readHold } from "./token-hold";

afterEach(() => {
  vi.restoreAllMocks();
});

const DAY = 86_400_000;
const snapId = (n: number) => `todo-${todoId(n)}`;
const warningTasks = (h: Awaited<ReturnType<typeof setup>>) =>
  h.tasksIn(LIST_A).then((ts) => ts.filter((t) => t.source?.external_id?.startsWith("warning-token")));

async function active(todos: NinetyTodo[] = [todo(1)], o: Parameters<typeof setup>[0] = {}) {
  const h = await setup(o);
  const n = ninetyWorld(h, todos);
  await n.enabled("active");
  const first = await syncPass(n.deps());
  expect(first.inbound?.created).toBe(todos.length);
  return { h, n };
}

describe("pause and resume", () => {
  it("pause stops polling and resume compares snapshots", async () => {
    const { h, n } = await active();
    expect(await runAction("pause", {}, n.deps())).toEqual({ status: 200, body: { state: "paused" } });
    expect(await localState(h.store)).toBe("paused");
    // Both sides change while paused; nothing reads either.
    n.todos[0].title = "Edited in Ninety";
    const builds = n.builds.length;
    h.requests.length = 0;
    expect(await syncPass(n.deps())).toEqual({ ran: false, state: "paused" });
    expect(n.builds.length).toBe(builds);
    expect(h.requests).toEqual([]);
    expect(h.task(createdFor(1))?.title).toBe("To-do 1");
    expect(await runAction("resume", {}, n.deps())).toEqual({ status: 200, body: { state: "active" } });
    const r = await syncPass(n.deps());
    expect(r.inbound?.updated).toBe(1);
    expect(h.task(createdFor(1))?.title).toBe("Edited in Ninety");
    await h.handler.drain();
  });

  it("resume while not paused is invalid_state", async () => {
    const { h, n } = await active();
    expect(await runAction("resume", {}, n.deps())).toEqual({ status: 409, body: { error: "invalid_state", state: "active" } });
    await h.handler.drain();
  });

  it("reports state and synced fields to the server when they change", async () => {
    const { h, n } = await active();
    const reports: unknown[] = [];
    const real = h.potem.reportSelf;
    h.potem.reportSelf = async (s) => {
      reports.push(s);
      return real(s);
    };
    await runAction("pause", {}, n.deps());
    expect(reports).toEqual([{ state: "paused", synced_fields: [], problem: null }]);
    await runAction("resume", {}, n.deps());
    await syncPass(n.deps());
    expect(reports).toEqual([
      { state: "paused", synced_fields: [], problem: null },
      { state: "active", synced_fields: [], problem: null },
    ]);
    await h.handler.drain();
  });
});

describe("remove", () => {
  it("remove with wrong confirm is confirmation_mismatch", async () => {
    const { h, n } = await active();
    const r = await runAction("remove", { confirm: "ninety" }, n.deps());
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ error: "confirmation_mismatch" });
    expect(await localState(h.store)).toBe("active");
    await h.handler.drain();
  });

  it("remove previews counts first", async () => {
    const { h, n } = await active([todo(1), todo(2)]);
    const r = await runAction("remove", {}, n.deps());
    expect(r).toEqual({ status: 200, body: { preview: { tasks: 2, lists: 0 } } });
    expect(await localState(h.store)).toBe("active");
    expect(h.task(createdFor(1))).not.toBeNull();
    const go = await runAction("remove", { confirm: "Ninety.io" }, n.deps());
    expect(go).toEqual({ status: 200, body: { state: "removing", preview: { tasks: 2, lists: 0 } } });
    expect(await localState(h.store)).toBe("removing");
    await h.handler.drain();
  });

  it("remove skips unowned tasks and foreign lists", async () => {
    const settings = settingsWith({ unmapped_teams: { new: "Ninety (other teams)" } });
    const { h, n } = await active([todo(1), todo(2, { teamId: "bbbbbbbbbbbbbbbbbbbbbbb7" }), todo(3, { teamId: "bbbbbbbbbbbbbbbbbbbbbbb8" })], { settings });
    const made = h.ops().find((m) => m.op === "list.create")!.sid;
    // The owner's own task in a mapped list, and one in the list the adapter made.
    await h.core.applyStandalone({ op: "task.create", sid: sid(950), list: LIST_A, fields: { title: "Mine" }, order: "a", now_ms: Date.now() });
    expect((await runAction("remove", {}, n.deps())).body).toEqual({ preview: { tasks: 3, lists: 1 } });
    await runAction("remove", { confirm: "Ninety.io" }, n.deps());
    while ((await removeStep(n.deps())) === "more");
    expect(h.task(createdFor(1))).toBeNull();
    expect(h.task(createdFor(2))).toBeNull();
    expect(h.task(sid(950))).not.toBeNull();
    // Its own list went once empty; the owner's lists stay.
    expect(h.ops().some((m) => m.op === "list.delete" && m.sid === made)).toBe(true);
    expect(h.ops().some((m) => m.op === "list.delete" && (m.sid === LIST_A || m.sid === LIST_B))).toBe(false);
    expect(await h.core.taskSource(sid(950))).toBeNull();
    await h.handler.drain();
  });

  it("an adapter-made list that still holds the owner's task stays", async () => {
    const settings = settingsWith({ unmapped_teams: { new: "Ninety (other teams)" } });
    const { h, n } = await active([todo(2, { teamId: "bbbbbbbbbbbbbbbbbbbbbbb7" })], { settings });
    const made = h.ops().find((m) => m.op === "list.create")!.sid;
    await h.core.applyStandalone({ op: "task.create", sid: sid(951), list: made, fields: { title: "Mine" }, order: "a", now_ms: Date.now() });
    await runAction("remove", { confirm: "Ninety.io" }, n.deps());
    while ((await removeStep(n.deps())) === "more");
    expect(h.task(createdFor(2))).toBeNull();
    expect(h.task(sid(951))?.list_id).toBe(made);
    await h.handler.drain();
  });

  it("remove resumes after a crash mid-way", async () => {
    const todos = Array.from({ length: 30 }, (_, i) => todo(i + 1));
    const { h, n } = await active(todos);
    await runAction("remove", { confirm: "Ninety.io" }, n.deps());
    let crashed = false;
    h.potem.mutateHook = (batch) => {
      if (!crashed && batch.some((m) => m.op === "task.delete")) {
        crashed = true;
        throw new Error("crash after the server applied the batch");
      }
    };
    await expect(removeStep(n.deps())).rejects.toThrow("crash");
    h.potem.mutateHook = undefined;
    // The adapter restarts: the same batch goes again, then the rest.
    let steps = 0;
    while ((await removeStep(n.deps())) === "more") steps++;
    expect(steps).toBeGreaterThan(0);
    for (const t of todos) expect(h.task(createdSid(`todo-${t.id}`))).toBeNull();
    const deletes = h.ops().filter((m) => m.op === "task.delete");
    expect(new Set(deletes.map((m) => m.id)).size).toBe(30);
    expect(deletes.every((m) => deletes.filter((d) => d.sid === m.sid).every((d) => d.id === m.id))).toBe(true);
    // Finished: the server forgot the adapter, and the adapter its state.
    expect(await h.core.adapterStates()).toEqual([]);
    expect(await h.store.snapshots()).toEqual([]);
    expect(await h.store.getSecret("token")).toBeNull();
    await h.handler.drain();
  });

  it("remove never calls Ninety", async () => {
    const { h, n } = await active([todo(1), todo(2)]);
    const builds = n.builds.length;
    await runAction("remove", {}, n.deps());
    await runAction("remove", { confirm: "Ninety.io" }, n.deps());
    while ((await removeStep(n.deps())) === "more");
    expect(n.builds.length).toBe(builds);
    await h.handler.drain();
  });

  it("deletes the owned tasks before telling the server it is removed", async () => {
    const { h, n } = await active([todo(1)]);
    const order: string[] = [];
    const real = { mutate: h.potem.mutate, reportSelf: h.potem.reportSelf };
    h.potem.mutate = async (b) => {
      order.push(...b.map((m) => m.op));
      return real.mutate(b);
    };
    h.potem.reportSelf = async (s) => {
      order.push(s.removed ? "removed" : `report ${s.state}`);
      return real.reportSelf(s);
    };
    await runAction("remove", { confirm: "Ninety.io" }, n.deps());
    while ((await removeStep(n.deps())) === "more");
    expect(order.indexOf("task.delete")).toBeLessThan(order.indexOf("removed"));
    expect(order.at(-1)).toBe("removed");
    await h.handler.drain();
  });

  it("removal plans nothing", async () => {
    const { h, n } = await active([todo(1), todo(2)]);
    await n.setWrites("dry_run");
    await syncPass(n.deps());
    await h.core.applyStandalone({ op: "task.update", task: createdFor(1), fields: { title: "Owner title" }, now_ms: Date.now() });
    await h.core.applyStandalone({ op: "task.delete", task: createdFor(2) });
    await syncPass(n.deps());
    expect((await h.store.snapshot(snapId(2)))?.state).toBe("owner_deleted");
    await runAction("remove", { confirm: "Ninety.io" }, n.deps());
    for (const s of await h.store.snapshots()) expect(s.state).toBe("deleted_by_adapter");
    expect((await n.outbound()).planned).toEqual([]);
    expect(await syncPass(n.deps())).toEqual({ ran: false, state: "removing" });
    await h.handler.drain();
  });
});

describe("the Potem credential", () => {
  it("a 401 on the adapter credential stops the pass, sets error and keeps the state", async () => {
    const { h, n } = await active();
    await h.core.deleteAdapter("ninety");
    h.requests.length = 0;
    const r = await syncPass(n.deps());
    expect(r).toMatchObject({ ran: true, stopped: "credential_revoked" });
    expect(h.requests).toHaveLength(1);
    expect(await localState(h.store)).toBe("error");
    // The Ninety token goes with the credential, so an enable can't bring the
    // old token (and a previous owner's data) back; the snapshots and the
    // confirmed identity stay for the removal and for a token of the same account.
    expect(await h.store.getSecret("token")).toBeNull();
    expect(await h.store.getMeta(IDENTITY_META)).not.toBeNull();
    expect(await h.store.snapshot(snapId(1))).not.toBeNull();
    // Stopped: the next pass doesn't try again.
    h.requests.length = 0;
    expect(await syncPass(n.deps())).toEqual({ ran: false, state: "error" });
    expect(h.requests).toEqual([]);
    await h.handler.drain();
  });

  it("a revoked credential found by the report drops the token too", async () => {
    const { h, n } = await active();
    await h.core.deleteAdapter("ninety");
    await h.store.putMeta("reported", "");
    await reconcileReport(n.deps());
    expect(await h.store.getSecret("token")).toBeNull();
    await h.handler.drain();
  });

  it("an enable after a revoked credential needs a fresh token", async () => {
    const { h, n } = await active();
    await h.core.deleteAdapter("ninety");
    await syncPass(n.deps());
    expect(await runAction("enable", {}, n.deps(), { credential: "pad_new" })).toEqual({ status: 422, body: { error: "token_missing" } });
    expect(await localState(h.store)).toBe("error");
    expect(await h.store.getSecret("credential")).toBe(h.token);
    await h.store.putSecret("token", "tok-new");
    expect((await runAction("enable", {}, n.deps(), { credential: "pad_new" })).status).toBe(200);
    await h.handler.drain();
  });

  it("an owner's removal after the server forgot the adapter wipes only the adapter's state", async () => {
    const { h, n } = await active();
    await h.core.deleteAdapter("ninety");
    await runAction("remove", { confirm: "Ninety.io" }, n.deps());
    expect(await removeStep(n.deps())).toBe("done");
    expect(await h.store.getSecret("token")).toBeNull();
    // The task stays: the server no longer knew it as the adapter's.
    expect(h.task(createdFor(1))).not.toBeNull();
    await h.handler.drain();
  });

  it("remove says when the server no longer takes the credential", async () => {
    const { h, n } = await active();
    await h.core.deleteAdapter("ninety");
    expect(await runAction("remove", {}, n.deps())).toEqual({ status: 200, body: { preview: { tasks: 0, lists: 0 }, credential_revoked: true } });
    expect(await runAction("remove", { confirm: "Ninety.io" }, n.deps())).toEqual({
      status: 200,
      body: { state: "removing", preview: { tasks: 0, lists: 0 }, credential_revoked: true },
    });
    await h.handler.drain();
  });
});

describe("the first pass after enable", () => {
  async function enabling() {
    const h = await setup();
    const n = ninetyWorld(h, [todo(1)]);
    await n.enabled("enabling");
    return { h, n };
  }
  const serverStates = async (h: Awaited<ReturnType<typeof setup>>) => (await h.core.adapterStates()).map((a) => a.state);

  it("stays enabling when Ninety can't answer the identity check", async () => {
    const { h, n } = await enabling();
    h.ninety.usersByEmail = async () => {
      throw new NinetyError("server", "unavailable", 503);
    };
    const r = await syncPass(n.deps());
    expect(r.inbound?.errors).toEqual(["identity_unavailable"]);
    expect(await localState(h.store)).toBe("enabling");
    expect(await serverStates(h)).not.toContain("active");
    await h.handler.drain();
  });

  it("stays enabling when the feed answers 503", async () => {
    const { h, n } = await enabling();
    h.potem.changes = async () => {
      throw new PotemError(503, "unavailable");
    };
    const r = await syncPass(n.deps());
    expect(r.inbound?.errors.length).toBeGreaterThan(0);
    expect(await localState(h.store)).toBe("enabling");
    expect(await serverStates(h)).not.toContain("active");
    await h.handler.drain();
  });

  it("a first pass whose only error is sub_resources_unavailable moves to active", async () => {
    const { h, n } = await enabling();
    const info = h.potem.info;
    h.potem.info = async () => ({ ...(await info()), sub_resources: false });
    const r = await syncPass(n.deps());
    expect(r.inbound?.errors).toEqual(["sub_resources_unavailable"]);
    expect(await localState(h.store)).toBe("active");
    expect(await serverStates(h)).toEqual(["active"]);
    await h.handler.drain();
  });

  it("backfill_pending stays enabling until the backfill drains", async () => {
    const { h, n } = await enabling();
    const info = h.potem.info;
    h.potem.info = async () => ({ ...(await info()), backfill_remaining: 99 });
    const r = await syncPass(n.deps());
    expect(r.inbound?.errors).toEqual(["backfill_pending"]);
    expect(await localState(h.store)).toBe("enabling");
    expect(await serverStates(h)).not.toContain("active");
    // Drained: the next pass is clean.
    h.potem.info = info;
    expect(await syncPass(n.deps())).toMatchObject({ ran: true, state: "active" });
    expect(await serverStates(h)).toEqual(["active"]);
    await h.handler.drain();
  });

  it("a clean first pass moves to active and reports it", async () => {
    const { h, n } = await enabling();
    const r = await syncPass(n.deps());
    expect(r).toMatchObject({ ran: true, state: "active" });
    expect(await localState(h.store)).toBe("active");
    expect(await serverStates(h)).toEqual(["active"]);
    await h.handler.drain();
  });
});

describe("remove, then enable again", () => {
  const credentialsFor = (h: Awaited<ReturnType<typeof setup>>, n: ReturnType<typeof ninetyWorld>) => ({
    ...n.deps(),
    potem: (credential: string) => createPotemApi({ origin: ORIGIN, credential, send: (req: Request) => h.handler.adapterApi(req) }),
  });
  // What the server and the owner do to enable: mint and commit a credential, scope, a pasted token.
  async function enableOnServer(h: Awaited<ReturnType<typeof setup>>, n: ReturnType<typeof ninetyWorld>) {
    await h.store.putSecret("token", "tok");
    const begun = await h.core.beginAdapterEnable("ninety");
    if (!begun.ok) throw new Error("enable refused");
    const minted = await h.core.mintAdapterCredential("ninety");
    const deps = credentialsFor(h, n);
    expect((await runAction("enable", {}, deps, { credential: minted.token })).status).toBe(200);
    expect(await h.core.commitAdapterEnable("ninety", minted.pendingHash, begun.startedMs)).toBe(true);
    await h.core.addAdapterScope("ninety", [LIST_A, LIST_B]);
    return deps;
  }
  const titles = async (h: Awaited<ReturnType<typeof setup>>) => {
    const feed = await h.core.syncChanges({ scope: "all" });
    if (!feed.ok) throw new Error("feed");
    return feed.page.changes.flatMap((c) => (c.kind === "task" && !c.deleted ? [(c.data as { title: string }).title] : [])).sort();
  };

  it("creates the to-dos again: the second install's ids are not the first's", async () => {
    const h = await setup({ scope: [] });
    const n = ninetyWorld(h, [todo(1), todo(2)]);
    let deps = await enableOnServer(h, n);
    const first = await h.store.getMeta(INSTALL_ID_META);
    expect(first).toMatch(/^[0-9a-f]{12}$/);
    expect((await syncPass(deps)).inbound?.created).toBe(2);
    expect(await titles(h)).toEqual(["To-do 1", "To-do 2"]);

    // Remove: the tasks go, the server forgets the adapter, the adapter wipes.
    expect((await runAction("remove", { confirm: "Ninety.io" }, deps)).body).toMatchObject({ state: "removing" });
    while ((await removeStep(deps)) === "more");
    expect(await titles(h)).toEqual([]);
    expect(await localState(h.store)).toBe("off");
    // wipe() takes the install id with everything else.
    expect(await h.store.getMeta(INSTALL_ID_META)).toBeNull();

    // The owner maps the lists again: a removal wiped the settings too.
    await h.store.putSettings(settingsWith(), 0);
    deps = await enableOnServer(h, n);
    const second = await h.store.getMeta(INSTALL_ID_META);
    expect(second).toMatch(/^[0-9a-f]{12}$/);
    expect(second).not.toBe(first);
    const pass = await syncPass(deps);
    expect(pass.inbound?.created).toBe(2);
    expect(pass.inbound?.errors).toEqual([]);
    expect(await titles(h)).toEqual(["To-do 1", "To-do 2"]);
    await h.handler.drain();
  });

  it("a retried enable keeps the install id", async () => {
    const h = await setup();
    const n = ninetyWorld(h, []);
    await h.store.putSecret("token", "tok");
    await runAction("enable", {}, n.deps(), { credential: h.token });
    const first = await h.store.getMeta(INSTALL_ID_META);
    await runAction("enable", {}, n.deps(), { credential: h.token });
    expect(await h.store.getMeta(INSTALL_ID_META)).toBe(first);
    await h.handler.drain();
  });

  it("an install that has synced without an install id keeps its ids: enable doesn't add one", async () => {
    const { h, n } = await active([todo(1)]);
    expect(await h.store.getMeta(INSTALL_ID_META)).toBeNull();
    await h.store.putMeta("state", "error");
    expect((await runAction("enable", {}, n.deps(), { credential: h.token })).status).toBe(200);
    expect(await h.store.getMeta(INSTALL_ID_META)).toBeNull();
    // The create id is the old form, so the existing task is still found.
    expect(h.task(createdFor(1))).not.toBeNull();
    await h.handler.drain();
  });
});

describe("a tick's call budget", () => {
  const counted = (h: Awaited<ReturnType<typeof setup>>, n: ReturnType<typeof ninetyWorld>, budget: { potem: number; ninety: number }) => {
    const calls = { n: 0 };
    const deps = {
      ...n.deps(),
      budget,
      potem: (credential: string) =>
        createPotemApi({ origin: ORIGIN, credential, send: (req: Request) => ((calls.n += new URL(req.url).pathname === "/api/v1/adapter/self" && req.method === "POST" ? 0 : 1), h.handler.adapterApi(req)) }),
    };
    return { deps, calls };
  };

  it("a big first import finishes over several passes, none past its share, with no duplicates", async () => {
    const h = await setup({ scope: [LIST_A, LIST_B] });
    const todos = Array.from({ length: 60 }, (_, i) => todo(i + 1));
    const n = ninetyWorld(h, todos);
    await n.enabled("enabling");
    const { deps, calls } = counted(h, n, { potem: 4, ninety: 1000 });
    const stopped: string[][] = [];
    for (let pass = 0; pass < 40; pass++) {
      calls.n = 0;
      const r = await syncPass(deps);
      // The pass's own calls, the closing report excluded, stay inside the share.
      expect(calls.n, `pass ${pass}`).toBeLessThanOrEqual(4 + 2);
      stopped.push(r.inbound?.errors ?? []);
      if (r.state === "active") break;
    }
    expect(await localState(h.store)).toBe("active");
    expect(stopped.length).toBeGreaterThan(2);
    expect(stopped[0]).toContain("budget_exhausted");
    expect(stopped.at(-1)).not.toContain("budget_exhausted");
    const feed = await h.core.syncChanges({ scope: "all" });
    if (!feed.ok) throw new Error("feed");
    const titles = feed.page.changes.flatMap((c) => (c.kind === "task" && !c.deleted ? [(c.data as { title: string }).title] : []));
    expect(titles).toHaveLength(60);
    expect(new Set(titles).size).toBe(60);
    await h.handler.drain();
  });

  it("a pass that is cut off and gets nowhere says so; one that moves forward doesn't", async () => {
    const h = await setup({ scope: [LIST_A, LIST_B] });
    const n = ninetyWorld(h, Array.from({ length: 30 }, (_, i) => todo(i + 1)));
    await n.enabled("enabling");
    const stuck = await syncPass({ ...n.deps(), budget: { potem: 0, ninety: 1000 } });
    expect(stuck.inbound?.errors).toContain("budget_exhausted");
    expect(stuck.progressed).toBe(false);
    const moving = await syncPass({ ...n.deps(), budget: { potem: 4, ninety: 1000 } });
    expect(moving.inbound?.errors).toContain("budget_exhausted");
    expect(moving.progressed).toBe(true);
    const done = await syncPass({ ...n.deps(), budget: { potem: 1000, ninety: 1000 } });
    expect(done.progressed).toBe(true);
    await h.handler.drain();
  });

  it("the Ninety side is cut off by the same budget, through the client's hook", async () => {
    const h = await setup();
    const n = ninetyWorld(h, [todo(1)]);
    await n.enabled("enabling");
    const seen: (() => void)[] = [];
    const deps = { ...n.deps(), budget: { potem: 50, ninety: 3 }, ninety: ((t: string, o?: { beforeRequest?: () => void }) => (o?.beforeRequest && seen.push(o.beforeRequest), n.factory(t, o))) as typeof n.factory };
    await syncPass(deps);
    const spend = seen[0];
    expect(spend).toBeTypeOf("function");
    // Three requests, then the fourth is refused.
    spend();
    spend();
    spend();
    expect(spend).toThrow("budget_exhausted_ninety");
    await h.handler.drain();
  });
});

describe("the state report", () => {
  it("a re-enable after a server-only removal reports active again", async () => {
    const { h, n } = await active();
    await h.core.deleteAdapter("ninety");
    expect((await syncPass(n.deps())).stopped).toBe("credential_revoked");
    // The owner pastes the token again, and enables on the server: it leaves the state enabling.
    await h.store.putSecret("token", "tok");
    const begun = await h.core.beginAdapterEnable("ninety");
    if (!begun.ok) throw new Error("enable refused");
    const minted = await h.core.mintAdapterCredential("ninety");
    expect(await h.core.commitAdapterEnable("ninety", minted.pendingHash, begun.startedMs)).toBe(true);
    await h.core.addAdapterScope("ninety", [LIST_A, LIST_B]);
    // The adapter's own API for whichever credential it holds.
    const deps = { ...n.deps(), potem: (credential: string) => createPotemApi({ origin: ORIGIN, credential, send: (req: Request) => h.handler.adapterApi(req) }) };
    expect((await runAction("enable", {}, deps, { credential: minted.token })).status).toBe(200);
    await syncPass(deps);
    expect(await localState(h.store)).toBe("active");
    expect((await h.core.adapterStates()).map((a) => a.state)).toEqual(["active"]);
    await h.handler.drain();
  });

  it("a refused report is sent again by reconcileReport", async () => {
    const { h, n } = await active();
    const report = h.potem.reportSelf;
    h.potem.reportSelf = async () => {
      throw new PotemError(409, "invalid_state");
    };
    expect(await runAction("pause", {}, n.deps())).toEqual({ status: 200, body: { state: "paused" } });
    expect((await h.core.adapterStates()).map((a) => a.state)).toEqual(["active"]);
    h.potem.reportSelf = report;
    await reconcileReport(n.deps());
    expect((await h.core.adapterStates()).map((a) => a.state)).toEqual(["paused"]);
    await h.handler.drain();
  });

  it("a warning not yet sent is sent by reconcileReport", async () => {
    const { h, n } = await active();
    n.over.queryTodos = async () => {
      throw new NinetyError("unauthorized", "refused", 401);
    };
    const mutate = h.potem.mutate;
    h.potem.mutate = async () => {
      throw new PotemError(503, "unavailable");
    };
    await expect(syncPass(n.deps())).resolves.toMatchObject({ stopped: "token_refused" });
    expect(await localState(h.store)).toBe("active");
    expect(await warningTasks(h)).toHaveLength(0);
    h.potem.mutate = mutate;
    await reconcileReport(n.deps());
    expect(await warningTasks(h)).toHaveLength(1);
    await h.handler.drain();
  });
});

describe("token warnings", () => {
  it("a warning with no lists in the mirror goes to the first mapped list", async () => {
    const { h, n } = await active();
    await h.store.putMeta(FEED_META, JSON.stringify({ cursor: null, tasks: {}, lists: {} }));
    n.over.queryTodos = async () => {
      throw new NinetyError("unauthorized", "refused", 401);
    };
    // Refused in the identity check, before inbound reads the feed: the mirror stays empty.
    await syncPass(n.deps());
    expect(await warningTasks(h)).toHaveLength(1);
    await h.handler.drain();
  });

  it("401 holds an active adapter: it stays active, warns once, and a pass Ninety answers ends the hold", async () => {
    const { h, n } = await active();
    n.over.queryTodos = async () => {
      throw new NinetyError("unauthorized", "refused", 401);
    };
    const r = await syncPass(n.deps());
    expect(r).toMatchObject({ ran: true, state: "active", stopped: "token_refused" });
    expect(await localState(h.store)).toBe("active");
    expect(JSON.parse((await h.store.getMeta(TOKEN_HOLD_META))!)).toMatchObject({ reason: "refused", retry_at: new Date(NOW.getTime() + 6 * 3_600_000).toISOString() });
    const warned = await warningTasks(h);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({ title: "Ninety sync paused: the token was refused", list_id: LIST_A, links: [] });
    // Refused again in the same episode: no second warning.
    await syncPass(n.deps(new Date(NOW.getTime() + 7 * 3_600_000)));
    expect(await warningTasks(h)).toHaveLength(1);
    delete n.over.queryTodos;
    await syncPass(n.deps(new Date(NOW.getTime() + 14 * 3_600_000)));
    expect(await readHold(h.store)).toBeNull();
    await h.handler.drain();
  });

  it("401 while enabling still stops in error", async () => {
    const { h, n } = await active();
    await h.store.putMeta("state", "enabling");
    n.over.queryTodos = async () => {
      throw new NinetyError("unauthorized", "refused", 401);
    };
    expect(await syncPass(n.deps())).toMatchObject({ state: "error", stopped: "token_refused" });
    expect(await localState(h.store)).toBe("error");
    expect(await warningTasks(h)).toHaveLength(1);
    await h.handler.drain();
  });

  it("a 401 when sending to Ninety stops too", async () => {
    const { h, n } = await active();
    await n.setWrites("dry_run");
    await syncPass(n.deps());
    await n.setWrites(["title"]);
    await syncPass(n.deps());
    await h.core.applyStandalone({ op: "task.update", task: createdFor(1), fields: { title: "Owner title" }, now_ms: Date.now() });
    const factory = n.factory;
    const refusing = { ...n.deps(), ninety: (t: string, o?: { allowWrites?: boolean }) => {
      const c = factory(t, o);
      return o?.allowWrites ? { ...c, updateTodo: async () => { throw new NinetyError("unauthorized", "refused", 401); } } : c;
    } };
    expect(await syncPass(refusing)).toMatchObject({ stopped: "token_refused" });
    expect(await warningTasks(h)).toHaveLength(1);
    await h.handler.drain();
  });

  it("one warning task, renamed 14, 7 and 3 days before the expiry date, reopened if done, then the pass holds at the date", async () => {
    const h = await setup({ settings: settingsWith({ token_expires: "2026-12-20" }) });
    const n = ninetyWorld(h, [todo(1)]);
    await n.enabled("active");
    const day = (d: number) => new Date(Date.UTC(2026, 11, d, 12));
    // 17 days ahead: no warning yet.
    await syncPass(n.deps(day(3)));
    expect(await warningTasks(h)).toHaveLength(0);
    await syncPass(n.deps(day(6)));
    let warned = await warningTasks(h);
    expect(warned.map((t) => t.title)).toEqual(["Ninety token expires in 14 days"]);
    expect(JSON.stringify(warned[0].body)).toContain("2026-12-20");
    await syncPass(n.deps(day(7)));
    expect((await warningTasks(h)).map((t) => t.title)).toEqual(["Ninety token expires in 14 days"]);
    // The owner ticks it off; the 7-day stage renames and reopens it.
    await h.core.applyStandalone({ op: "task.update", task: warned[0].sid, fields: { status: "completed" }, now_ms: Date.now() });
    await syncPass(n.deps(day(13)));
    warned = await warningTasks(h);
    expect(warned.map((t) => [t.title, t.status])).toEqual([["Ninety token expires in 7 days", "notStarted"]]);
    await syncPass(n.deps(day(17)));
    expect((await warningTasks(h)).map((t) => t.title)).toEqual(["Ninety token expires in 3 days"]);
    // The date begins: held without a call to Ninety, still active.
    const builds = n.builds.length;
    const r = await syncPass(n.deps(new Date(Date.UTC(2026, 11, 20, 0, 0, 1))));
    expect(r).toMatchObject({ ran: true, state: "active", stopped: "token_expired" });
    expect(n.builds.length).toBe(builds);
    expect(await localState(h.store)).toBe("active");
    expect((await warningTasks(h)).map((t) => t.title)).toEqual(["Ninety sync paused: the token expired"]);
    await h.handler.drain();
  });

  it("a stage whose last warning task the owner deleted makes a new one", async () => {
    const h = await setup({ settings: settingsWith({ token_expires: "2026-12-20" }) });
    const n = ninetyWorld(h, [todo(1)]);
    await n.enabled("active");
    await syncPass(n.deps(new Date(Date.UTC(2026, 11, 6, 12))));
    const [first] = await warningTasks(h);
    await h.core.applyStandalone({ op: "task.delete", task: first.sid });
    await syncPass(n.deps(new Date(Date.UTC(2026, 11, 13, 12))));
    const warned = await warningTasks(h);
    expect(warned.map((t) => t.title)).toEqual(["Ninety token expires in 7 days"]);
    expect(warned[0].sid).not.toBe(first.sid);
    await h.handler.drain();
  });
});

describe("actions", () => {
  it("test_token on 401 answers 422 token_refused", async () => {
    const { h, n } = await active();
    n.over.teams = async () => {
      throw new NinetyError("unauthorized", "refused", 401);
    };
    expect(await runAction("test_token", {}, n.deps())).toEqual({ status: 422, body: { error: "token_refused" } });
    expect((await readHold(h.store))?.reason).toBe("refused");
    n.over.teams = async () => [{ id: TEAM_A, name: "Example Team" }];
    expect(await runAction("test_token", {}, n.deps())).toEqual({ status: 200, body: { ok: true, teams: 1 } });
    expect(await readHold(h.store)).toBeNull();
    await h.handler.drain();
  });

  it("enable only from off, error or enabling", async () => {
    const h = await setup();
    const n = ninetyWorld(h, []);
    await h.store.putSecret("token", "tok");
    expect(await runAction("enable", {}, n.deps(), { credential: h.token })).toEqual({ status: 200, body: { state: "enabling" } });
    expect(await h.store.getSecret("credential")).toBe(h.token);
    await h.store.putMeta("state", "active");
    expect(await runAction("enable", {}, n.deps())).toEqual({ status: 409, body: { error: "invalid_state", state: "active" } });
    await h.handler.drain();
  });

  it("confirm_deletions with the held count resumes the sync", async () => {
    const todos = Array.from({ length: 7 }, (_, i) => todo(i + 1));
    const { h, n } = await active(todos);
    // Every to-do gone (404 on two ticks): more than the circuit breaker allows.
    h.ninety.getTodo = async () => null;
    n.todos.length = 0;
    await syncPass(n.deps());
    const held = await syncPass(n.deps());
    expect(held).toMatchObject({ stopped: "deletions_held" });
    expect(await localState(h.store)).toBe("error");
    expect(await runAction("confirm_deletions", { count: 6 }, n.deps())).toMatchObject({ status: 422, body: { error: "confirmation_mismatch", pending_deletions: 7 } });
    expect(await runAction("confirm_deletions", { count: 7 }, n.deps())).toEqual({ status: 200, body: { state: "active" } });
    expect((await syncPass(n.deps())).inbound?.deleted).toBe(7);
    await h.handler.drain();
  });

  it("an unknown action is 422 unknown_action", async () => {
    const h = await setup();
    const n = ninetyWorld(h, []);
    expect(await runAction("nope" as never, {}, n.deps())).toEqual({ status: 422, body: { error: "unknown_action" } });
    await h.handler.drain();
  });
});
