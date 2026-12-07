// Adapter credential, scope and state checks, run on both hosts' SQLite through
// IndexCore. `make` builds an IndexCore over empty storage each call. Returns
// named facts.
import type { IndexCore } from "@potem/core/index/index-core";
import type { AppEnv, SqlDb } from "@potem/core/ports";
import { parseAdapters } from "@potem/core/adapters/registry";
import { ADAPTER_ROUTES } from "@potem/core/adapters/auth";
import { checkAdapterMutation } from "@potem/core/adapters/scope";
import { API_ROUTES } from "@potem/core/api/router";
import { ownerIndex } from "@potem/core/owner-index";
import { oauthClient, stubMicrosoft } from "../test-node/_oauth-client";

type Make = () => Promise<{ core: IndexCore; sql: SqlDb }>;

function throwsNamingAdapters(raw: string): boolean {
  try {
    parseAdapters(raw);
    return false;
  } catch (e) {
    return String(e).includes("ADAPTERS");
  }
}

// Every value in every readable table, as text. Tables the host keeps for
// itself (Cloudflare's _cf_*) and SQLite's own are not readable and hold no
// adapter data.
function everyStoredValue(sql: SqlDb): string[] {
  const tables = sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
    )
    .toArray()
    .map((r) => r.name);
  const out: string[] = [];
  for (const t of tables) {
    for (const row of sql.exec(`SELECT * FROM "${t}"`).toArray()) {
      for (const v of Object.values(row)) if (v !== null) out.push(typeof v === "string" ? v : String(v));
    }
  }
  return out;
}

function adapterRowCount(sql: SqlDb): number {
  return ["adapter_credentials", "adapter_scopes", "adapter_state", "task_source"]
    .map((t) => sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${t}`).one().n)
    .reduce((a, b) => a + b, 0);
}

export async function runAdapterChecks(make: Make): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};

  // -- ADAPTERS ---------------------------------------------------------------
  const parsed = parseAdapters(
    JSON.stringify([{ id: "example", name: "Example", icon: "star", link_pattern: "^https://app\\.example\\.com/" }]),
  );
  out["parseAdapters accepts the documented shape"] =
    parsed.length === 1 &&
    parsed[0].id === "example" &&
    parsed[0].name === "Example" &&
    parsed[0].icon === "star" &&
    parsed[0].linkPattern.test("https://app.example.com/x") &&
    !parsed[0].linkPattern.test("https://other.example.com/");
  out["parseAdapters reads empty as no adapters"] =
    parseAdapters("").length === 0 && parseAdapters(undefined).length === 0 && parseAdapters("  ").length === 0;
  const entry = (id: string) => ({ id, name: "Example", icon: "star", link_pattern: "^https://" });
  out["parseAdapters rejects a bad id"] =
    throwsNamingAdapters(JSON.stringify([entry("Example")])) &&
    throwsNamingAdapters(JSON.stringify([entry("x")])) &&
    throwsNamingAdapters(JSON.stringify([entry("9lives")])) &&
    throwsNamingAdapters(JSON.stringify([entry("a".repeat(33))]));
  out["parseAdapters rejects malformed values"] =
    throwsNamingAdapters("not json") &&
    throwsNamingAdapters("{}") &&
    throwsNamingAdapters(JSON.stringify([{ id: "example", name: "Example", icon: "star" }])) &&
    throwsNamingAdapters(JSON.stringify([{ ...entry("example"), link_pattern: "(" }])) &&
    throwsNamingAdapters(JSON.stringify([{ ...entry("example"), extra: 1 }])) &&
    throwsNamingAdapters(JSON.stringify([{ ...entry("example"), name: "" }])) &&
    throwsNamingAdapters(JSON.stringify([entry("example"), entry("example")]));

  // -- The pending-forget set: a mark is never lost to a concurrent clear ------------
  {
    const { core } = await make();
    await core.markAdapterForgetPending(["bb"]);
    await Promise.all([core.markAdapterForgetPending(["aa"]), core.clearAdapterForgetPending("bb")]);
    out["a mark racing a clear is kept"] = (await core.adapterForgetPending()).join() === "aa";
    await Promise.all([core.clearAdapterForgetPending("aa"), core.markAdapterForgetPending(["cc"]), core.markAdapterForgetPending(["dd"])]);
    out["marks and a clear issued together all land"] = (await core.adapterForgetPending()).join() === "cc,dd";
    const ids = Array.from({ length: 12 }, (_, i) => `ad${i.toString().padStart(2, "0")}`);
    await Promise.all(ids.map((id) => core.markAdapterForgetPending([id])));
    await Promise.all(ids.filter((_, i) => i % 2).map((id) => core.clearAdapterForgetPending(id)));
    out["twelve marks and six clears interleaved leave exactly the six"] =
      (await core.adapterForgetPending()).filter((x) => x.startsWith("ad")).join() === ids.filter((_, i) => i % 2 === 0).join();
  }

  // -- Credentials -------------------------------------------------------------
  {
    const { core, sql } = await make();
    const before = adapterRowCount(sql);
    const { token, pendingHash } = await core.mintAdapterCredential("example");
    out["mint returns a pad_ token of 32 random bytes"] = /^pad_[A-Za-z0-9_-]{43}$/.test(token);
    out["mint stores nothing until commit"] =
      before === 0 && adapterRowCount(sql) === 0 && (await core.adapterForCredential(token)) === null;

    await core.commitAdapterCredential("example", pendingHash);
    const values = everyStoredValue(sql);
    out["commit stores only a hash"] =
      values.includes(pendingHash) && !values.some((v) => v.includes(token) || v.includes(token.slice(4)));
    out["adapterForCredential returns the id"] = (await core.adapterForCredential(token)) === "example";
    out["adapterForCredential refuses another token"] =
      (await core.adapterForCredential(`${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`)) === null &&
      (await core.adapterForCredential(pendingHash)) === null &&
      (await core.adapterForCredential("")) === null;

    const second = await core.mintAdapterCredential("example");
    out["a minted credential leaves the committed one working"] = (await core.adapterForCredential(token)) === "example";
    await core.commitAdapterCredential("example", second.pendingHash);
    out["committing again invalidates the previous credential"] =
      (await core.adapterForCredential(token)) === null && (await core.adapterForCredential(second.token)) === "example";

    await core.deleteAdapterCredential("example");
    out["adapterForCredential returns null after delete"] = (await core.adapterForCredential(second.token)) === null;

    let refused = 0;
    for (const bad of [() => core.commitAdapterCredential("example", second.token), () => core.mintAdapterCredential("Bad Id")]) {
      try {
        await bad();
      } catch {
        refused++;
      }
    }
    out["commit refuses anything but a hash, and mint a bad id"] = refused === 2;
  }

  {
    const { core } = await make();
    const a = await core.mintAdapterCredential("example");
    await core.commitAdapterCredential("example", a.pendingHash);
    const b = await core.mintAdapterCredential("other_one");
    await core.commitAdapterCredential("other_one", b.pendingHash);
    out["credentials are per adapter"] =
      (await core.adapterForCredential(a.token)) === "example" && (await core.adapterForCredential(b.token)) === "other_one";

    await core.addAdapterScope("example", ["L1"]);
    await core.setAdapterState("example", { state: "active", synced_fields: ["title"] });
    await core.revokeAllGrants(); // what revoke_all_connections runs
    out["revoke_all_connections deletes adapter credentials"] =
      (await core.adapterForCredential(a.token)) === null && (await core.adapterForCredential(b.token)) === null;
    out["revoke_all_connections keeps scope"] = (await core.adapterScope("example")).length === 1;
    // Its credential is gone, so the adapter can only be enabled again, and
    // enable starts only from off or error.
    out["revoke_all_connections puts an adapter that was not off into error, keeping its synced fields"] =
      JSON.stringify(await core.adapterStates()) === JSON.stringify([{ id: "example", state: "error", synced_fields: ["title"], problem: null }]);
    const again = await core.beginAdapterEnable("example");
    out["after revoke_all_connections an enable begins, with the scope intact"] =
      again.ok && again.prior === "error" && (await core.adapterScope("example")).length === 1;
  }

  {
    const { core } = await make();
    for (const state of ["enabling", "active", "paused", "removing"] as const) {
      await core.setAdapterState("example", { state, synced_fields: [] });
      await core.revokeAllGrants();
      const row = (await core.adapterStates()).find((r) => r.id === "example");
      out[`revoke_all_connections puts ${state} into error`] = row?.state === "error";
    }
    await core.setAdapterState("example", { state: "off", synced_fields: [] });
    await core.revokeAllGrants();
    out["revoke_all_connections leaves an off adapter off"] = (await core.adapterStates()).find((r) => r.id === "example")?.state === "off";
  }

  // -- Scope ---------------------------------------------------------------------
  {
    const { core } = await make();
    await core.addAdapterScope("example", ["l1", "l2"]);
    await core.addAdapterScope("other_one", ["l3"]);
    const byList = async (id: string) =>
      Object.fromEntries((await core.adapterScope(id)).map((r) => [r.list_sid, r.created_by_adapter]));
    out["scope is per adapter"] =
      JSON.stringify(await byList("example")) === JSON.stringify({ l1: false, l2: false }) &&
      JSON.stringify(await byList("other_one")) === JSON.stringify({ l3: false });

    await core.markListCreatedByAdapter("example", "l4");
    await core.addAdapterScope("example", ["l1", "l4", "l5"]);
    const s = await byList("example");
    out["addAdapterScope never sets created_by_adapter"] = s.l5 === false && s.l2 === false;
    out["addAdapterScope leaves existing rows untouched"] = s.l1 === false && s.l4 === true;

    await core.markListCreatedByAdapter("example", "l2");
    out["markListCreatedByAdapter never upgrades an existing row"] = (await byList("example")).l2 === false;
    await core.addAdapterScope("example", ["MiXeD"]);
    await core.markListCreatedByAdapter("example", "NeW");
    const lower = await byList("example");
    out["scope writes store sids lowercase"] = lower.mixed === false && lower.new === true && !("MiXeD" in lower) && !("NeW" in lower);
  }

  // -- State -----------------------------------------------------------------------
  {
    const { core } = await make();
    out["no adapter has a state at first"] = (await core.adapterStates()).length === 0;
    await core.setAdapterState("example", { state: "enabling", synced_fields: [] });
    await core.setAdapterState("example", { state: "active", synced_fields: ["title", "due"] });
    await core.setAdapterState("other_one", { state: "paused", synced_fields: [] });
    const states = (await core.adapterStates()).sort((x, y) => x.id.localeCompare(y.id));
    out["setAdapterState replaces the adapter's state"] =
      JSON.stringify(states) ===
      JSON.stringify([
        { id: "example", state: "active", synced_fields: ["title", "due"], problem: null },
        { id: "other_one", state: "paused", synced_fields: [], problem: null },
      ]);
    let refused = false;
    try {
      await core.setAdapterState("example", { state: "running" as never, synced_fields: [] });
    } catch {
      refused = true;
    }
    out["setAdapterState refuses an unknown state"] = refused;
  }

  // -- deleteAdapter and resetIdentity ------------------------------------------
  {
    const { core, sql } = await make();
    for (const id of ["example", "other_one"]) {
      const c = await core.mintAdapterCredential(id);
      await core.commitAdapterCredential(id, c.pendingHash);
      await core.addAdapterScope(id, ["L1"]);
      await core.setAdapterState(id, { state: "active", synced_fields: [] });
    }
    await core.deleteAdapter("example");
    out["deleteAdapter clears that adapter's credential, scope and state only"] =
      (await core.adapterScope("example")).length === 0 &&
      (await core.adapterStates()).map((s) => s.id).join() === "other_one" &&
      (await core.adapterScope("other_one")).length === 1 &&
      sql.exec<{ n: number }>("SELECT count(*) AS n FROM adapter_credentials").one().n === 1;

    // A row whose adapter has no credential or state (as left by an adapter
    // taken out of ADAPTERS) is cleared too.
    await core.addAdapterScope("stale_one", ["L9"]);
    await core.resetIdentity();
    out["resetIdentity clears every adapter table"] = adapterRowCount(sql) === 0;
  }

  // -- task_source -------------------------------------------------------------
  {
    const { core } = await make();
    await core.upsertList({ id: "L1", displayName: "One" } as never);
    const task = (id: string) => ({ id, title: `title ${id}`, status: "notStarted", lastModifiedDateTime: "2026-11-24T10:00:00Z" }) as never;
    core.upsertTask(task("T1"), "L1");
    core.upsertTask(task("T2"), "L1");
    // A link that looks like an adapter's mark, as delta brings it in.
    core.upsertLinkedResource("T2", "L1", { id: "K2", webUrl: "https://app.example.com/2", externalId: "example:2" } as never);
    const sids = core.syncTaskSids(["T1", "T2"]);
    out["a delta-ingested example: link creates no row"] = (await core.taskSource(sids.T2)) === null && (await core.taskOwner("T2")) === null;

    out["claimTaskSource writes one row per task and per upstream id"] =
      (await core.claimTaskSource(sids.T1, "example", "1", "T1")) === "ok" &&
      (await core.claimTaskSource(sids.T1, "example", "1", "T1")) === "ok" &&
      (await core.claimTaskSource(sids.T1, "other_one", "1", "T1")) === "owned" &&
      (await core.claimTaskSource(sids.T2, "example", "1", "T2")) === "duplicate" &&
      (await core.taskOwner("T1")) === "example" && (await core.taskSource(sids.T1.toUpperCase()))?.external_id === "1";

    core.moveTask("T1", "L1", "T1-copy");
    out["copy-move keeps task_source on the new sid"] =
      (await core.taskOwner("T1-copy")) === "example" && core.syncTaskSids(["T1-copy"])["T1-copy"] === sids.T1;

    out["claimTaskSource refuses a sid that doesn't name the task"] =
      (await core.claimTaskSource(sids.T2, "example", "2", "T1-copy")) === "unmapped" && (await core.taskSource(sids.T2)) === null;
    await core.forgetCreatedTask(sids.T1, "not-this-task", { adapter_id: "example", external_id: "1" });
    out["forgetCreatedTask leaves a sid that names another task"] = core.syncTaskSids(["T1-copy"])["T1-copy"] === sids.T1;
    await core.claimTaskSource(sids.T1, "example", "1", "T1-copy");

    core.deleteTask("T1-copy");
    out["task_source outlives its task's delete"] = (await core.taskSource(sids.T1))?.adapter_id === "example";

    await core.deleteAdapter("example");
    out["deleteAdapter clears the adapter's task_source rows"] = (await core.taskSource(sids.T1)) === null;
  }

  // -- A change of a task's owner is a change to the task ---------------------------
  {
    const { core, sql } = await make();
    await core.upsertList({ id: "OL1", displayName: "In scope" } as never);
    await core.upsertList({ id: "OL2", displayName: "Outside" } as never);
    const task = (id: string) => ({ id, title: `title ${id}`, status: "notStarted", lastModifiedDateTime: "2026-11-24T10:00:00Z" }) as never;
    core.upsertTask(task("OA"), "OL1");
    core.upsertTask(task("OB"), "OL2");
    core.upsertTask(task("OC"), "OL1");
    const sids = core.syncTaskSids(["OA", "OB", "OC"]);
    const first = await core.syncChanges({ scope: "all" });
    if (!first.ok) throw new Error("feed");
    const listSid = first.page.changes.find((c) => c.kind === "list" && !c.deleted && c.data.name === "In scope")!.id;
    await core.addAdapterScope("example", [listSid]);

    type Change = { kind: string; id: string; deleted: boolean; data?: { source: { adapter: string; external_id: string } | null } };
    let ownerAt = first.page.cursor;
    let adapterAt: string | null = null;
    // What changed since the last call, for the owner and for the adapter.
    const delta = async (): Promise<{ owner: Change[]; adapter: Change[] | "reset" }> => {
      const o = await core.syncChanges({ cursor: ownerAt, scope: "all" });
      if (!o.ok) throw new Error("owner feed");
      ownerAt = o.page.cursor;
      const a = await core.syncChanges({ cursor: adapterAt, scope: "all", adapter: "example" });
      if (!a.ok) {
        const fresh = await core.syncChanges({ scope: "all", adapter: "example" });
        if (!fresh.ok) throw new Error("adapter feed");
        adapterAt = fresh.page.cursor;
        return { owner: o.page.changes as Change[], adapter: "reset" };
      }
      adapterAt = a.page.cursor;
      return { owner: o.page.changes as Change[], adapter: a.page.changes as Change[] };
    };
    const tasksOf = (changes: Change[] | "reset", sid: string) => (changes === "reset" ? [] : changes.filter((c) => c.kind === "task" && c.id === sid));
    const sourceOf = (changes: Change[] | "reset", sid: string) => {
      const found = tasksOf(changes, sid);
      return found.length === 1 && !found[0].deleted ? (found[0].data?.source?.adapter ?? null) : undefined;
    };
    await delta();
    await delta();

    await core.claimTaskSource(sids.OA, "example", "a", "OA");
    let d = await delta();
    out["a claim logs the task with its new source (owner's feed)"] =
      sourceOf(d.owner, sids.OA) === "example" && (d.owner as Change[]).find((c) => c.id === sids.OA)?.data?.source?.external_id === "a";
    out["a claim logs the task in the adapter's feed"] = sourceOf(d.adapter, sids.OA) === "example";
    await core.claimTaskSource(sids.OB, "example", "b", "OB");
    d = await delta();
    out["a claim of a task outside the adapter's scope reaches the owner and the adapter that owns it"] =
      sourceOf(d.owner, sids.OB) === "example" && sourceOf(d.adapter, sids.OB) === "example";

    out["re-claiming the same owner logs nothing"] =
      (await core.claimTaskSource(sids.OA, "example", "a", "OA")) === "ok" &&
      (await core.claimTaskSource(sids.OA, "other_one", "a", "OA")) === "owned" &&
      (await core.claimTaskSource(sids.OC, "example", "a", "OC")) === "duplicate" &&
      (await core.claimTaskSource(sids.OC, "example", "c", "not-this-task")) === "unmapped" &&
      JSON.stringify(await delta()) === JSON.stringify({ owner: [], adapter: [] });
    await core.setTaskSourcePriorStatus(sids.OA, "notStarted");
    out["a change to a field of the row other than its owner logs nothing"] = JSON.stringify(await delta()) === JSON.stringify({ owner: [], adapter: [] });

    // A release: the row goes, the task stays (a graph id that doesn't name the task keeps its mapping).
    await core.forgetCreatedTask(sids.OB, "not-this-task", { adapter_id: "example", external_id: "b" });
    d = await delta();
    out["a release logs the task with source null (owner's feed)"] = sourceOf(d.owner, sids.OB) === null;
    out["after a release the adapter, which no longer owns a task outside its scope, sees nothing more of it"] =
      tasksOf(d.adapter, sids.OB).length === 0;
    await core.forgetCreatedTask(sids.OA, "not-this-task", { adapter_id: "example", external_id: "a" });
    d = await delta();
    out["after a release the adapter still sees the task in its scope, with source null"] =
      sourceOf(d.owner, sids.OA) === null && sourceOf(d.adapter, sids.OA) === null;

    // A task another adapter takes over, by a direct change of the row.
    await core.claimTaskSource(sids.OA, "example", "a", "OA");
    await delta();
    sql.exec("UPDATE task_source SET adapter_id = 'other_one' WHERE task_sid = ?", sids.OA);
    d = await delta();
    out["a change of the row's adapter logs the task with the new source"] = sourceOf(d.owner, sids.OA) === "other_one";
    sql.exec("UPDATE task_source SET adapter_id = 'example' WHERE task_sid = ?", sids.OA);
    await delta();

    // A deleted task stays as logged: its row going doesn't bring it back.
    await core.claimTaskSource(sids.OC, "example", "c", "OC");
    await delta();
    core.deleteTask("OC");
    await delta();
    await core.forgetCreatedTask(sids.OC, "not-this-task", { adapter_id: "example", external_id: "c" });
    d = await delta();
    out["a release of a deleted task's row logs nothing, and the deletion stays"] =
      (d.owner as Change[]).every((c) => c.id !== sids.OC) &&
      ((await core.syncChanges({ cursor: first.page.cursor, scope: "all" })) as { ok: boolean; page: { changes: Change[] } }).page.changes.some((c) => c.id === sids.OC && c.deleted);

    // Removing the adapter releases each of its tasks.
    await core.claimTaskSource(sids.OB, "example", "b", "OB");
    await delta();
    await core.deleteAdapter("example");
    const afterRemoval = await core.syncChanges({ cursor: ownerAt, scope: "all" });
    out["removing an adapter logs each of its tasks with source null (owner's feed)"] =
      afterRemoval.ok &&
      sourceOf(afterRemoval.page.changes as Change[], sids.OA) === null &&
      sourceOf(afterRemoval.page.changes as Change[], sids.OB) === null;
  }

  return out;
}

// -- The adapter entry and the public /api/v1 ------------------------------------
// The two doors (core/adapters/auth.ts): the public front refuses pad_ tokens,
// and only the adapter entry accepts them, with its route allowlist and the
// per-mutation scope rules. Run by both hosts with their own front and entry.

const G = "https://graph.microsoft.com/v1.0/me/todo/lists";
const API_ORIGIN = "https://mcp.test";
const EXAMPLE_ADAPTERS = JSON.stringify([
  { id: "example", name: "Example", icon: "star", link_pattern: "^https://app\\.example\\.com/" },
]);
// Made-up sids the adapter chooses.
const NEW_LIST = "0190a1b2-c3d4-7e5f-8a9b-0000000000a1";
const OWNER_LIST = "0190a1b2-c3d4-7e5f-8a9b-0000000000b1";
const REPLAY_LIST = "0190a1b2-c3d4-7e5f-8a9b-0000000000b2";
const NEW_TASK = "0190a1b2-c3d4-7e5f-8a9b-0000000000a2";
const OTHER = "0190a1b2-c3d4-7e5f-8a9b-0000000000a3";
// The shape of a credential that was never minted.
const UNKNOWN_CREDENTIAL = `pad_${"A".repeat(43)}`;

export interface AdapterApiHarness {
  // A fresh index, ADAPTERS empty, My Day off.
  env: AppEnv;
  // The host's whole public handler over `env`.
  publicFetch: (env: AppEnv, req: Request) => Promise<Response>;
  // The host's adapter entry over `env` (handleAdapterApi as the host reaches it).
  adapterFetch: (env: AppEnv, req: Request) => Promise<Response>;
  // The principal stored for a mutation id.
  principalOf: (mutationId: string) => Promise<string | null>;
}

type MutationResultOut = { id: string; status: string; error?: string; sid?: string };

export async function runAdapterApiChecks(h: AdapterApiHarness): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  let indexCalls = 0;
  const counted = (e: AppEnv): AppEnv => ({
    ...e,
    ownerIndex: () => {
      indexCalls++;
      return e.ownerIndex();
    },
  });
  const on: AppEnv = { ...h.env, ADAPTERS: EXAMPLE_ADAPTERS };
  const withAccess = (e: AppEnv): AppEnv => ({ ...e, ACCESS_TEAM_DOMAIN: "team.example.com", ACCESS_AUD: "a".repeat(32) });
  const req = (path: string, token: string | null, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (token !== null) headers.set("authorization", `Bearer ${token}`);
    return new Request(`${API_ORIGIN}${path}`, { ...init, headers });
  };
  const errorOf = async (res: Response) => ((await res.clone().json().catch(() => ({}))) as { error?: string }).error;

  // Graph: list and task creates the adapter's mutations reach.
  stubMicrosoft("test-owner@example.com", async (url, init) => {
    if (!url.startsWith(G)) return undefined;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    const now = new Date().toISOString();
    if (method === "POST" && url === G) {
      const id = body.displayName === "Adapter list" ? "L-adapter" : `L-${body.displayName.replace(/\W/g, "")}`;
      return Response.json({ id, displayName: body.displayName }, { status: 201 });
    }
    if (method === "POST" && url === `${G}/L-adapter/tasks`) {
      return Response.json({ id: "T-adapter", status: "notStarted", lastModifiedDateTime: now, ...body }, { status: 201 });
    }
    if (method === "GET" && url.startsWith(`${G}/L-adapter/tasks/T-adapter`)) {
      return Response.json({ id: "T-adapter", title: "made", status: "notStarted", lastModifiedDateTime: now });
    }
    return undefined;
  });

  const index = ownerIndex(h.env);
  await index.upsertList({ id: "L1", displayName: "One" } as never);
  await index.upsertList({ id: "L2", displayName: "Two" } as never);
  const task = (id: string) => ({ id, title: `title ${id}`, status: "notStarted", lastModifiedDateTime: "2026-11-24T10:00:00Z" }) as never;
  await index.upsertTask(task("T1"), "L1");
  await index.upsertTask(task("T2"), "L2");
  const feed = await index.syncChanges({ scope: "all" });
  if (!feed.ok) throw new Error("feed");
  const sidOf = (kind: string, pick: (d: Record<string, unknown>) => boolean) =>
    feed.page.changes.find((c) => c.kind === kind && "data" in c && pick(c.data as unknown as Record<string, unknown>))!.id;
  const L1 = sidOf("list", (d) => d.name === "One");
  const L2 = sidOf("list", (d) => d.name === "Two");
  const T1 = sidOf("task", (d) => d.title === "title T1");
  const T2 = sidOf("task", (d) => d.title === "title T2");

  // The owner signs in through the public front (this also stores the
  // Microsoft tokens the adapter's Graph writes use).
  const owner = oauthClient((r) => h.publicFetch(h.env, r));
  const { access_token: ownerToken } = await owner.connect(`${API_ORIGIN}/api/v1`);

  // -- ADAPTERS empty: nothing changes ------------------------------------------------
  {
    const e = counted(h.env);
    indexCalls = 0;
    const res = await h.adapterFetch(e, req("/api/v1/sync/changes", UNKNOWN_CREDENTIAL));
    out["AdapterApi with ADAPTERS empty is 404 without an index call"] = res.status === 404 && indexCalls === 0;

    indexCalls = 0;
    let all401 = true;
    for (const path of ["/api/v1/sync/info", "/api/v1/sync/changes", "/api/v1/sync/mutations", "/api/v1/sync/socket"]) {
      const r = await h.publicFetch(e, req(path, UNKNOWN_CREDENTIAL));
      all401 &&= r.status === 401;
    }
    out["with ADAPTERS empty, a pad_ token on the public /api/v1 is 401 without an index call"] = all401 && indexCalls === 0;

    const info = await h.publicFetch(h.env, req("/api/v1/sync/info", ownerToken));
    out["with ADAPTERS empty, an owner request to /sync/info is 200"] = info.status === 200;
  }

  // -- The public door refuses every pad_ token -----------------------------------
  const minted = await index.mintAdapterCredential("example");
  await index.commitAdapterCredential("example", minted.pendingHash);
  const pad = minted.token;
  {
    const e = counted(withAccess(on));
    indexCalls = 0;
    const res = await h.publicFetch(e, req("/api/v1/sync/changes", pad));
    const socket = await h.publicFetch(e, req("/api/v1/sync/socket", pad, { headers: { upgrade: "websocket" } }));
    out["a pad_ token on the public /api/v1 is 401"] = res.status === 401 && socket.status === 401;
    // Access would answer 403 to this request; the 401 comes first, and the index is never asked.
    out["the public pad_ refusal comes before Access and the index"] = indexCalls === 0;
    const lower = await h.publicFetch(on, req("/api/v1/sync/info", null, { headers: { authorization: `bearer ${pad}` } }));
    out["the public pad_ refusal ignores the scheme's case"] = lower.status === 401;
  }

  // -- The adapter door ----------------------------------------------------------------
  const adapter = (path: string, init: RequestInit = {}, token: string | null = pad, e: AppEnv = on) =>
    h.adapterFetch(e, req(path, token, init));
  const mutate = async (mutations: unknown[], e: AppEnv = on) => {
    const res = await adapter("/api/v1/sync/mutations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "adapter-example", mutations }),
    }, pad, e);
    return { status: res.status, results: res.status === 200 ? ((await res.json()) as { results: MutationResultOut[] }).results : [] };
  };
  let n = 0;
  const m = (op: string, sid: string, fields?: Record<string, unknown>, position?: unknown) => ({
    id: `adapter-m-${++n}`,
    at: new Date().toISOString(),
    op,
    sid,
    ...(fields ? { fields } : {}),
    ...(position ? { position } : {}),
  });
  const one = async (mutation: ReturnType<typeof m>) => (await mutate([mutation])).results[0];
  const scoped = async (mutation: ReturnType<typeof m>) => {
    const r = await one(mutation);
    return r?.status === "rejected" && r.error === "adapter_scope";
  };

  {
    const r = await mutate([], withAccess(on));
    out["AdapterApi accepts a committed credential and skips Access"] = r.status === 200;
  }
  {
    const statuses = [
      (await adapter("/api/v1/sync/changes", {}, UNKNOWN_CREDENTIAL)).status,
      (await adapter("/api/v1/sync/changes", {}, null)).status,
      (await adapter("/api/v1/sync/changes", {}, ownerToken)).status,
      (await adapter("/api/v1/sync/changes", {}, `${pad.slice(0, -1)}${pad.endsWith("A") ? "B" : "A"}`)).status,
    ];
    out["a pad_ token that doesn't match is 401"] = statuses.every((s) => s === 401);

    const other = await index.mintAdapterCredential("other_one");
    await index.commitAdapterCredential("other_one", other.pendingHash);
    out["a credential of an adapter not in ADAPTERS is 401"] = (await adapter("/api/v1/sync/changes", {}, other.token)).status === 401;
    await index.deleteAdapter("other_one");
  }
  {
    const bad = await adapter("/api/v1/sync/changes", {}, pad, { ...on, ADAPTERS: "not json" });
    out["AdapterApi with ADAPTERS invalid answers 500 naming the variable"] =
      bad.status === 500 && JSON.stringify(await bad.json()).includes("ADAPTERS");
  }

  // Every route the router has: only the allowlist answers an adapter.
  {
    const allowed = new Set<string>(ADAPTER_ROUTES);
    for (const route of API_ROUTES) {
      const key = `${route.method} ${route.path}`;
      const path = `/api/v1${route.path.replace(/\{[a-z_]+\}/g, OTHER)}`;
      const res = await adapter(path, { method: route.method });
      const forbidden = res.status === 403 && (await errorOf(res)) === "adapter_forbidden";
      out[`route walk: ${key} ${allowed.has(key) ? "answers" : "is adapter_forbidden"} for an adapter`] = allowed.has(key)
        ? !forbidden
        : forbidden;
    }
    for (const [method, path] of [
      ["GET", "/sync/socket"],
      ["GET", "/adapters/example"],
      ["POST", "/adapters/example/action"],
      ["GET", "/nope"],
      ["POST", "/sync/changes"],
      ["GET", "/sync/mutations"],
      ["DELETE", "/tasks/x"],
    ]) {
      const res = await adapter(`/api/v1${path}`, { method });
      out[`route walk: ${method} ${path} is adapter_forbidden for an adapter`] =
        res.status === 403 && (await errorOf(res)) === "adapter_forbidden";
    }
    const outside = await adapter("/mcp");
    out["route walk: a path outside /api/v1 is adapter_forbidden for an adapter"] =
      outside.status === 403 && (await errorOf(outside)) === "adapter_forbidden";
    const routeKeys = new Set(API_ROUTES.map((r) => `${r.method} ${r.path}`));
    out["ADAPTER_ROUTES are the five documented routes"] =
      JSON.stringify([...ADAPTER_ROUTES]) ===
      JSON.stringify(["GET /sync/changes", "POST /sync/mutations", "GET /tasks/{sid}", "GET /adapter/self", "PUT /adapter/self"]);
    out["every ADAPTER_ROUTES entry is a router route"] = ADAPTER_ROUTES.every((k) => routeKeys.has(k));
    const self = await adapter("/api/v1/adapter/self");
    out["/adapter/self answers an adapter"] = self.status === 200;
  }

  // Reads.
  // Written in another case than the feed's: sids compare without case.
  await index.addAdapterScope("example", [L1.toUpperCase()]);
  {
    const inScope = await adapter(`/api/v1/tasks/${T1}`);
    const outOfScope = await adapter(`/api/v1/tasks/${T2}`);
    out["GET /tasks/{sid} answers an adapter for a task in its scope"] =
      inScope.status === 200 && ((await inScope.json()) as { id: string }).id === T1;
    out["GET /tasks/{sid} is 404 to an adapter for a task outside its scope"] = outOfScope.status === 404;
    const changes = await adapter("/api/v1/sync/changes");
    const ids = changes.status === 200 ? ((await changes.json()) as { changes: Array<{ id: string }> }).changes.map((c) => c.id) : [];
    // runAdapterFeedChecks holds the rest of the adapter's feed.
    out["GET /sync/changes answers an adapter with its scope lists and their tasks"] =
      ids.includes(L1) && ids.includes(T1) && !ids.includes(L2) && !ids.includes(T2);
  }

  // Mutations.
  out["task.create outside scope is adapter_scope"] = await scoped(m("task.create", NEW_TASK, { list_id: L2, title: "x" }));
  out["task.create without a list is adapter_scope"] = await scoped(m("task.create", NEW_TASK, { title: "x" }));
  out["task.update on a task with no task_source row is adapter_scope"] = await scoped(m("task.update", T1, { title: "y" }));
  out["task.delete on a task with no task_source row is adapter_scope"] = await scoped(m("task.delete", T1));
  out["task.move of a task it doesn't own is adapter_scope"] = await scoped(m("task.move", T2, { list_id: L1 }));
  out["step.create on a task it doesn't own is adapter_scope"] = await scoped(m("step.create", OTHER, { task_id: T1, title: "s" }));
  out["link.create on a task it doesn't own is adapter_scope"] = await scoped(
    m("link.create", OTHER, { task_id: T1, url: "https://app.example.com/1" }),
  );
  out["list.update by an adapter is rejected"] = await scoped(m("list.update", L1, { name: "renamed" }));
  out["list.delete by an adapter is rejected"] = await scoped(m("list.delete", L1));
  out["list.reorder by an adapter is rejected"] = await scoped(m("list.reorder", L1, undefined, { top: true }));
  out["list_group.create by an adapter is rejected"] = await scoped(m("list_group.create", OTHER, { name: "g" }));
  out["myday.add by an adapter is rejected"] = await scoped(m("myday.add", T1));
  out["settings.update by an adapter is rejected"] = await scoped(m("settings.update", OTHER, {}));
  out["theme_image.delete by an adapter is rejected"] = await scoped(m("theme_image.delete", OTHER));
  out["attachment.delete by an adapter is rejected"] = await scoped(m("attachment.delete", OTHER));
  {
    const ids = Object.fromEntries((await index.adapterScope("example")).map((r) => [r.list_sid, r.created_by_adapter]));
    out["refused mutations change nothing"] = JSON.stringify(ids) === JSON.stringify({ [L1]: false });
  }

  // list.create joins the list to the adapter's scope as its own, and a
  // task.create into it later in the same batch passes the scope check.
  {
    const create = m("list.create", NEW_LIST, { name: "Adapter list" });
    const into = m("task.create", NEW_TASK, { list_id: NEW_LIST, title: "made", source_external_id: "example:made-1" });
    const r = await mutate([create, into]);
    const scope = Object.fromEntries((await index.adapterScope("example")).map((s) => [s.list_sid, s.created_by_adapter]));
    out["list.create adds the list to scope as created_by_adapter"] =
      r.results[0]?.status === "applied" && scope[NEW_LIST] === true && scope[L1] === false;
    out["a task.create into the list it created passes the scope check"] = r.results[1]?.status === "applied";
    out["an adapter's mutations are recorded under adapter:<id>"] = (await h.principalOf(create.id)) === "adapter:example";
  }

  // list.create can't take over a list that already exists.
  {
    const own = await scoped(m("list.create", L1, { name: "One again" }));
    const outside = await scoped(m("list.create", L2, { name: "Two again" }));
    const scope = Object.fromEntries((await index.adapterScope("example")).map((s) => [s.list_sid, s.created_by_adapter]));
    out["list.create naming an existing owner list doesn't take it over"] = own && scope[L1] === false;
    out["list.create naming a list outside scope doesn't add it to scope"] = outside && !(L2 in scope);
    const again = await one(m("list.create", NEW_LIST, { name: "Adapter list" }));
    out["a retried own list.create still answers applied"] = again?.status === "applied";
  }

  // A mutation id belongs to the caller that first sent it, for that op and sid.
  {
    const ownerSend = async (mutations: unknown[]) => {
      const res = await h.publicFetch(
        h.env,
        req("/api/v1/sync/mutations", ownerToken, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ client_id: "owner-device", mutations }),
        }),
      );
      return ((await res.json()) as { results: MutationResultOut[] }).results;
    };
    const ownerCreate = { id: "owner-m-1", at: new Date().toISOString(), op: "list.create", sid: OWNER_LIST, fields: { name: "Owner list" } };
    const first = (await ownerSend([ownerCreate]))[0];
    const replay = (await mutate([ownerCreate])).results[0];
    const scope = (await index.adapterScope("example")).map((s) => s.list_sid);
    out["an adapter replaying an owner's mutation id is rejected"] =
      first?.status === "applied" && replay?.status === "rejected" && replay.error === "mutation_id_conflict" && !scope.includes(OWNER_LIST);
    const ownerAgain = (await ownerSend([ownerCreate]))[0];
    out["a same-principal same-op replay is still duplicate"] = ownerAgain?.status === "duplicate";

    const mine = m("list.create", REPLAY_LIST, { name: "Replay list" });
    const made = await one(mine);
    const otherSid = (await mutate([{ ...mine, sid: OTHER }])).results[0];
    const otherOp = (await mutate([{ ...mine, op: "task.create", fields: { list_id: REPLAY_LIST } }])).results[0];
    out["a replay with a different op or sid is rejected"] =
      made?.status === "applied" &&
      otherSid?.status === "rejected" && otherSid.error === "mutation_id_conflict" &&
      otherOp?.status === "rejected" && otherOp.error === "mutation_id_conflict";

    const scopeBefore = JSON.stringify(await index.adapterScope("example"));
    const dup = await one(mine);
    out["duplicate never runs the list.create follow-up"] = dup?.status === "duplicate" && JSON.stringify(await index.adapterScope("example")) === scopeBefore;
  }

  // No answer tells an adapter whether a task outside its scope exists.
  {
    const shape = (r: MutationResultOut | undefined) => JSON.stringify({ ...r, id: undefined });
    const outsideList = (await mutate([m("task.create", OTHER, { list_id: L2, title: "x" })])).results[0];
    const besideOutside = (await mutate([m("task.create", OTHER, { list_id: L1, title: "x" }, { before: T2 })])).results[0];
    const takenSid = (await mutate([m("task.create", T2, { list_id: L1, title: "x" })])).results[0];
    const refused = (r: MutationResultOut | undefined) => r?.status === "rejected" && r.error === "adapter_scope";
    out["task.create positioned next to a task outside scope is adapter_scope"] = refused(besideOutside);
    out["task.create with the sid of a task outside scope is adapter_scope"] = refused(takenSid);
    out["the two refusals are indistinguishable from an out-of-scope list refusal"] =
      refused(outsideList) && shape(besideOutside) === shape(outsideList) && shape(takenSid) === shape(outsideList);
  }

  // A position names a neighbour; only ops whose neighbour is checked may carry one.
  {
    const shape = (r: MutationResultOut | undefined) => JSON.stringify({ ...r, id: undefined });
    const outsideList = (await mutate([m("task.create", OTHER, { list_id: L2, title: "x" })])).results[0];
    const adapterCreate = (await mutate([m("list.create", OTHER, { name: "Positioned" }, { after: L1 })])).results[0];
    const ownerCreate = (
      (await (
        await h.publicFetch(
          h.env,
          req("/api/v1/sync/mutations", ownerToken, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              client_id: "owner-device",
              mutations: [{ id: "owner-pos-1", at: new Date().toISOString(), op: "list.create", sid: OTHER, fields: { name: "P" }, position: { top: true } }],
            }),
          }),
        )
      ).json()) as { results: MutationResultOut[] }
    ).results[0];
    out["a position on list.create is refused"] =
      adapterCreate?.status === "rejected" && adapterCreate.error === "bad_position" &&
      ownerCreate?.status === "rejected" && ownerCreate.error === "bad_position";
    const group = (await mutate([m("list_group.reorder", OTHER, undefined, { before: L2 })])).results[0];
    const groupCreate = (await mutate([m("list_group.create", OTHER, { name: "g" }, { after: L1 })])).results[0];
    out["a position on a list_group op is refused for an adapter"] =
      group?.status === "rejected" && group.error === "adapter_scope" && groupCreate?.status === "rejected" && groupCreate.error === "adapter_scope";
    out["the position refusals are indistinguishable from an out-of-scope refusal"] =
      shape(group) === shape(outsideList) && shape(groupCreate) === shape(outsideList);
  }

  // A pending Microsoft re-auth stops adapters as it stops owners. Last: nothing here clears it.
  {
    await index.markReauthRequired("test");
    const res = await adapter("/api/v1/sync/changes");
    out["a pending re-auth refuses an adapter with 503 reauth_required"] =
      res.status === 503 && (await errorOf(res)) === "reauth_required";
  }

  return out;
}

// checkAdapterMutation on its own, with ownership injected (task_source arrives in Task 6).
export async function runAdapterScopeRuleChecks(): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  const owned = new Set(["t-owned", "t-owned-out"]);
  const lists: Record<string, string> = { "t-owned": "l-in", "t-owned-out": "l-out", "t-other": "l-in", "t-theirs": "l-in", "t-out": "l-out" };
  const parents: Record<string, string> = {
    "s-owned": "t-owned", "k-owned": "t-owned", "s-other": "t-other", "k-other": "t-other", "k-theirs": "t-theirs", "k-out": "t-out",
    "k-owned-out": "t-owned-out",
  };
  const knownSids = new Set([
    "l-in", "l-in-2", "l-out", "l-own", "t-owned", "t-owned-out", "t-other", "t-theirs", "t-out", "s-owned", "k-owned", "s-other", "k-other", "k-theirs", "k-out", "k-owned-out",
  ]);
  const ctx = {
    adapterId: "example",
    scope: new Set(["l-in", "l-in-2", "l-own"]),
    ownLists: new Set(["l-own"]),
    ownerOf: async (t: string) => (owned.has(t) ? "example" : t === "t-theirs" ? "other_one" : null),
    listOf: async (t: string) => lists[t] ?? null,
    taskOf: async (_kind: "step" | "link", sid: string) => parents[sid] ?? null,
    known: async (_kind: string, sid: string) => knownSids.has(sid),
    live: async (t: string) => t !== "t-owned-out",
  };
  const mut = (op: string, sid: string, fields: Record<string, unknown> = {}, position?: unknown) =>
    ({ id: "x", at: "2026-12-03T00:00:00Z", op, sid, fields, ...(position ? { position } : {}) }) as Parameters<typeof checkAdapterMutation>[0];
  const allows = async (op: string, sid: string, fields?: Record<string, unknown>, position?: unknown, retry = false) =>
    (await checkAdapterMutation(mut(op, sid, fields, position), ctx, { retry })) === null;
  const refuses = async (op: string, sid: string, fields?: Record<string, unknown>, position?: unknown, retry = false) =>
    (await checkAdapterMutation(mut(op, sid, fields, position), ctx, { retry }))?.error === "adapter_scope";

  out["rules: list.create of a sid already in use is refused"] =
    (await refuses("list.create", "l-in", { name: "n" })) && (await refuses("list.create", "l-out", { name: "n" }));
  out["rules: list.create of the adapter's own list, or a retry of its own create, is allowed"] =
    (await allows("list.create", "l-own", { name: "n" })) && (await allows("list.create", "l-in", { name: "n" }, undefined, true));
  out["rules: task.create with a sid already in use is refused"] = await refuses("task.create", "t-other", { list_id: "l-in" });
  out["rules: task.create retrying its own earlier attempt is allowed"] = await allows("task.create", "t-new-2", { list_id: "l-in" }, undefined, true);
  out["rules: a task position next to a task in a scope list is allowed"] =
    (await allows("task.create", "t-new", { list_id: "l-in" }, { before: "t-other" })) &&
    (await allows("task.reorder", "t-owned", undefined, { after: "t-other" }));
  out["rules: a task position next to a task outside scope, or unknown, is refused"] =
    (await refuses("task.create", "t-new", { list_id: "l-in" }, { before: "t-owned-out-x" })) &&
    (await refuses("task.reorder", "t-owned", undefined, { after: "t-unknown" }));
  out["rules: a position on list.create is refused for an adapter"] =
    (await refuses("list.create", "l-new", { name: "n" }, { top: true })) && (await refuses("list.create", "l-new", { name: "n" }, { after: "l-in" }));
  out["rules: an unknown op kind with a position is refused for an adapter"] =
    (await refuses("future.reorder", "l-in", undefined, { top: true })) && (await refuses("future.reorder", "l-in", undefined, { after: "l-in" }));
  out["rules: a position on an op that takes none is refused for an adapter"] =
    (await refuses("step.update", "s-owned", { checked: true }, { top: true })) && (await refuses("link.create", "k-new", { task_id: "t-owned", url: "https://app.example.com/1" }, { top: true }));
  out["rules: a position refusal is the same answer as any other"] =
    JSON.stringify(await checkAdapterMutation(mut("future.reorder", "x", {}, { top: true }), ctx)) ===
    JSON.stringify(await checkAdapterMutation(mut("task.create", "t-new", { list_id: "l-out" }), ctx));
  out["rules: a step position next to another task's step is refused"] =
    (await refuses("step.reorder", "s-owned", undefined, { before: "s-other" })) &&
    (await allows("step.reorder", "s-owned", undefined, { top: true }));

  out["rules: task.create into a scope list is allowed"] = await allows("task.create", "t-new", { list_id: "l-in" });
  out["rules: task.create outside scope is refused"] = await refuses("task.create", "t-new", { list_id: "l-out" });
  out["rules: task.update/delete/reorder on an owned task are allowed"] =
    (await allows("task.update", "t-owned", { title: "x" })) && (await allows("task.delete", "t-owned")) && (await allows("task.reorder", "t-owned"));
  out["rules: task ops on an unowned task are refused"] =
    (await refuses("task.update", "t-other", { title: "x" })) && (await refuses("task.delete", "t-theirs"));
  out["rules: task.move of an owned task between scope lists is allowed"] = await allows("task.move", "t-owned", { list_id: "l-in-2" });
  out["rules: task.move out of scope is refused"] = await refuses("task.move", "t-owned", { list_id: "l-out" });
  out["rules: task.move from outside scope is refused"] = await refuses("task.move", "t-owned-out", { list_id: "l-in" });
  out["rules: task.move of an unowned task is refused"] = await refuses("task.move", "t-other", { list_id: "l-in-2" });
  out["rules: step.create and link.create on an owned task are allowed"] =
    (await allows("step.create", "s-new", { task_id: "t-owned", title: "s" })) &&
    (await allows("link.create", "k-new", { task_id: "t-owned", url: "https://app.example.com/1" }));
  out["rules: step.create on an unowned task is refused"] = await refuses("step.create", "s-new", { task_id: "t-other", title: "s" });
  out["rules: step and link edits on an owned task's items are allowed"] =
    (await allows("step.update", "s-owned", { checked: true })) && (await allows("step.delete", "s-owned")) &&
    (await allows("step.reorder", "s-owned")) && (await allows("link.update", "k-owned", { title: "t" })) && (await allows("link.delete", "k-owned"));
  out["rules: step edits on another task's items, or an unknown item, are refused"] =
    (await refuses("step.update", "s-other", { checked: true })) && (await refuses("link.delete", "k-unknown"));
  out["rules: list.create is allowed"] = await allows("list.create", "l-new", { name: "n" });
  out["rules: step.create or link.create with a sid issued elsewhere is refused, unless a retry"] =
    (await refuses("step.create", "s-other", { task_id: "t-owned", title: "s" })) &&
    (await refuses("link.create", "k-other", { task_id: "t-owned", url: "https://app.example.com/1" })) &&
    (await allows("step.create", "s-other", { task_id: "t-owned", title: "s" }, undefined, true)) &&
    JSON.stringify(await checkAdapterMutation(mut("step.create", "s-other", { task_id: "t-owned", title: "s" }), ctx)) ===
      JSON.stringify(await checkAdapterMutation(mut("task.create", "t-other", { list_id: "l-in" }), ctx));
  out["rules: step.create or link.create with the sid of its own task's item is allowed"] =
    (await allows("step.create", "s-owned", { task_id: "t-owned", title: "s" })) &&
    (await allows("link.create", "k-owned", { task_id: "t-owned", url: "https://app.example.com/1" }));
  out["rules: task.create with the sid of its own task answers sid_in_use or deleted"] =
    (await checkAdapterMutation(mut("task.create", "t-owned", { list_id: "l-in" }), ctx))?.error === "sid_in_use" &&
    (await checkAdapterMutation(mut("task.create", "t-owned-out", { list_id: "l-in" }), ctx))?.error === "deleted";
  out["rules: adoption link.update on an unowned task in scope is allowed"] =
    await allows("link.update", "k-other", { external_id: "example:abc", url: "https://app.example.com/1" });
  out["rules: adoption link.update on another adapter's task, or outside scope, is refused"] =
    (await refuses("link.update", "k-theirs", { external_id: "example:abc", url: "https://app.example.com/1" })) &&
    (await refuses("link.update", "k-out", { external_id: "example:abc", url: "https://app.example.com/1" })) &&
    (await refuses("link.update", "k-unknown", { external_id: "example:abc", url: "https://app.example.com/1" }));
  out["rules: link.update with external_id on its own task outside scope is allowed"] =
    await allows("link.update", "k-owned-out", { external_id: "example:abc", url: "https://app.example.com/1" });
  out["rules: link.update without external_id on an unowned task is refused"] = await refuses("link.update", "k-other", { title: "t" });
  out["rules: list.delete of a list the adapter made is allowed"] = await allows("list.delete", "l-own");
  let allOthersRefused = true;
  for (const op of ["list.update", "list.delete", "list.reorder", "list_group.create", "list_group.update", "list_group.delete", "list_group.reorder",
    "myday.add", "myday.remove", "myday.reorder", "settings.update", "theme_image.delete", "attachment.delete"]) {
    allOthersRefused &&= await refuses(op, "l-in");
  }
  out["rules: every other list, group, My Day, settings, theme image and attachment op is refused"] = allOthersRefused;
  return out;
}

// ---- Adapter writes and ownership (plan Task 6) ------------------------------------
//
// Graph is a small in-memory fake: lists hold tasks, tasks hold linked
// resources. `failLinks` makes every linked-resource POST answer 500.
type FakeLink = { id: string; webUrl?: string; applicationName?: string; displayName?: string; externalId?: string };
type FakeTask = { id: string; title?: string; status?: string; lastModifiedDateTime: string; links: FakeLink[]; [k: string]: unknown };

function fakeGraph() {
  const lists = new Map<string, Map<string, FakeTask>>();
  const state = { failLinks: false, n: 0 };
  const now = () => new Date().toISOString();
  const shape = (t: FakeTask, expand: boolean) => {
    const { links, ...rest } = t;
    return expand ? { ...rest, linkedResources: links, checklistItems: [] } : rest;
  };
  const handler = (url: string, init?: RequestInit): Response | undefined => {
    if (!url.startsWith(G)) return undefined;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    const [path, query = ""] = url.slice(G.length).split("?");
    const seg = path.split("/").filter(Boolean).map(decodeURIComponent);
    if (seg.length === 0 && method === "POST") {
      const id = `L-made-${++state.n}`;
      lists.set(id, new Map());
      return Response.json({ id, displayName: body.displayName }, { status: 201 });
    }
    const list = lists.get(seg[0]);
    if (!list) return new Response("{}", { status: 404 });
    if (seg.length === 1 && method === "DELETE") {
      lists.delete(seg[0]);
      return new Response(null, { status: 204 });
    }
    if (seg.length === 2 && method === "GET") return Response.json({ value: [...list.values()].map((t) => shape(t, false)) });
    if (seg.length === 2 && method === "POST") {
      const t: FakeTask = { id: `T-made-${++state.n}`, status: "notStarted", ...body, createdDateTime: now(), lastModifiedDateTime: now(), links: [] };
      list.set(t.id, t);
      return Response.json(shape(t, false), { status: 201 });
    }
    const task = list.get(seg[2]);
    if (!task) return new Response("{}", { status: 404 });
    if (seg.length === 3) {
      if (method === "DELETE") {
        list.delete(task.id);
        return new Response(null, { status: 204 });
      }
      if (method === "PATCH") Object.assign(task, body, { lastModifiedDateTime: now() });
      return Response.json(shape(task, query.includes("expand")));
    }
    if (seg[3] === "linkedResources") {
      if (seg.length === 4 && method === "POST") {
        if (state.failLinks) return new Response("{}", { status: 500 });
        const link = { id: `K-made-${++state.n}`, ...body };
        task.links.push(link);
        return Response.json(link, { status: 201 });
      }
      if (seg.length === 4) return Response.json({ value: task.links });
      const link = task.links.find((l) => l.id === seg[4]);
      if (!link) return new Response("{}", { status: 404 });
      if (method === "DELETE") {
        task.links = task.links.filter((l) => l !== link);
        return new Response(null, { status: 204 });
      }
      if (method === "PATCH") Object.assign(link, body);
      return Response.json(link);
    }
    if (seg.length === 4) return Response.json({ value: [] });
    return undefined;
  };
  return { lists, state, handler };
}

export async function runAdapterWriteChecks(h: AdapterApiHarness): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  const on: AppEnv = { ...h.env, ADAPTERS: EXAMPLE_ADAPTERS };
  const req = (path: string, token: string, body: unknown) =>
    new Request(`${API_ORIGIN}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const graph = fakeGraph();
  stubMicrosoft("test-owner@example.com", async (url, init) => graph.handler(url, init));

  const index = ownerIndex(h.env);
  const seed = async (listId: string, name: string, tasks: Array<{ id: string; title: string; link?: FakeLink }>) => {
    graph.lists.set(listId, new Map());
    await index.upsertList({ id: listId, displayName: name } as never);
    for (const t of tasks) {
      const fake: FakeTask = { id: t.id, title: t.title, status: "notStarted", lastModifiedDateTime: "2026-11-24T10:00:00Z", links: t.link ? [{ ...t.link }] : [] };
      graph.lists.get(listId)!.set(t.id, fake);
      await index.upsertTask({ id: t.id, title: t.title, status: "notStarted", lastModifiedDateTime: fake.lastModifiedDateTime } as never, listId);
      if (t.link) await index.upsertLinkedResource(t.id, listId, t.link as never);
    }
  };
  await seed("L-in", "Scope", [
    { id: "T-plain", title: "Plain" },
    { id: "T-adopt", title: "Adopt me", link: { id: "K-adopt", webUrl: "https://app.example.com/r/9", applicationName: "Example", displayName: "R9", externalId: "R-9" } },
    { id: "T-foreign", title: "Foreign link", link: { id: "K-foreign", webUrl: "https://elsewhere.example.org/9", applicationName: "Other", externalId: "E-9" } },
    { id: "T-adopt2", title: "Adopt two", link: { id: "K-adopt2", webUrl: "https://app.example.com/r/12", applicationName: "Example", externalId: "R-12" } },
    { id: "T-gone", title: "Link gone", link: { id: "K-gone", webUrl: "https://app.example.com/r/10", applicationName: "Example", externalId: "R-10" } },
  ]);
  await seed("L-out", "Outside", [
    { id: "T-out", title: "Outside", link: { id: "K-out", webUrl: "https://app.example.com/r/11", applicationName: "Example", externalId: "R-11" } },
  ]);
  // Graph no longer has T-gone's link: the replace branch must make it again.
  graph.lists.get("L-in")!.get("T-gone")!.links = [];

  const feed = await index.syncChanges({ scope: "all" });
  if (!feed.ok) throw new Error("feed");
  const changeOf = (kind: string, pick: (d: Record<string, unknown>) => boolean) =>
    feed.page.changes.find((c) => c.kind === kind && "data" in c && pick(c.data as unknown as Record<string, unknown>));
  const sidOf = (kind: string, pick: (d: Record<string, unknown>) => boolean) => changeOf(kind, pick)!.id;
  const LIN = sidOf("list", (d) => d.name === "Scope");
  const LOUT = sidOf("list", (d) => d.name === "Outside");
  const taskSid = (title: string) => sidOf("task", (d) => d.title === title);
  const linkSid = (title: string) => ((changeOf("task", (d) => d.title === title) as { data: { links: Array<{ id: string }> } }).data.links[0].id);

  const owner = oauthClient((r) => h.publicFetch(h.env, r));
  const { access_token: ownerToken } = await owner.connect(`${API_ORIGIN}/api/v1`);
  const minted = await index.mintAdapterCredential("example");
  await index.commitAdapterCredential("example", minted.pendingHash);
  await index.addAdapterScope("example", [LIN]);

  let n = 0;
  const mut = (op: string, sid: string, fields: Record<string, unknown>) => ({ id: `write-m-${++n}`, at: new Date().toISOString(), op, sid, fields });
  const send = async (fetcher: (r: Request) => Promise<Response>, token: string, client: string, ms: unknown[]) => {
    const res = await fetcher(req("/api/v1/sync/mutations", token, { client_id: client, mutations: ms }));
    return res.status === 200 ? ((await res.json()) as { results: MutationResultOut[] }).results : [];
  };
  const adapter = async (op: string, sid: string, fields: Record<string, unknown>) =>
    (await send((r) => h.adapterFetch(on, r), minted.token, "adapter-example", [mut(op, sid, fields)]))[0];
  const ownerAs = async (e: AppEnv, op: string, sid: string, fields: Record<string, unknown>) =>
    (await send((r) => h.publicFetch(e, r), ownerToken, "owner-device", [mut(op, sid, fields)]))[0];
  const isRejected = (r: MutationResultOut | undefined, error: string) => r?.status === "rejected" && r.error === error;
  const graphTask = (title: string) => [...graph.lists.values()].flatMap((l) => [...l.values()]).find((t) => t.title === title);
  const sid = (k: number) => `0190a1b2-c3d4-7e5f-8a9b-00000000c${String(k).padStart(3, "0")}`;
  const mark = (id: string) => `example:${id}`;
  const link = (id: string, url = `https://app.example.com/r/${id}`) => ({ url, title: `Record ${id}`, external_id: mark(id) });
  // Removal (Task 8) deletes every task the adapter owns: none of these may be one.
  const unowned = async (s: string) => (await index.taskSource(s)) === null;

  // -- Adapter task.create ---------------------------------------------------------
  {
    const { storeLinkRules } = await import("@potem/core/config/loader");
    await storeLinkRules(h.env, {
      rules: [{ id: "tickets", pattern: "TKT-(\\d+)", flags: "", url_template: "https://tickets.example.com/$1", application_name: "Tickets" }],
    } as never);
    const r = await adapter("task.create", sid(1), { list_id: LIN, title: "Fix TKT-42", source_external_id: mark("a1"), link: link("a1") });
    const row = await index.taskSource(sid(1));
    const g = graphTask("Fix TKT-42");
    out["adapter task.create writes task_source and the link before link rules run"] =
      r?.status === "applied" && row?.adapter_id === "example" && row.external_id === "a1" &&
      g?.links.length === 1 && g.links[0].externalId === "example:a1" && g.links[0].applicationName === "Example" &&
      g.links[0].webUrl === "https://app.example.com/r/a1";
    await storeLinkRules(h.env, { rules: [] } as never);
  }
  {
    graph.state.failLinks = true;
    const before = graph.lists.get("L-in")?.size;
    const r = await adapter("task.create", sid(2), { list_id: LIN, title: "Link fails", source_external_id: mark("a2"), link: link("a2") });
    graph.state.failLinks = false;
    const left = graphTask("Link fails");
    out["a failed link write deletes the new task"] =
      r?.status !== "applied" && left === undefined && graph.lists.get("L-in")?.size === before && (await unowned(sid(2)));
    const again = await adapter("task.create", sid(2), { list_id: LIN, title: "Link fails", source_external_id: mark("a2"), link: link("a2") });
    out["after a failed link write the same sid creates afresh"] =
      again?.status === "applied" && (await index.taskSource(sid(2)))?.external_id === "a2" && graphTask("Link fails")?.links.length === 1;
  }
  {
    const sameUrl = await adapter("task.create", sid(3), { list_id: LIN, title: "Dup url", source_external_id: mark("a3"), link: link("a3", "https://app.example.com/r/a1") });
    const sameMark = await adapter("task.create", sid(4), { list_id: LIN, title: "Dup mark", source_external_id: mark("a1"), link: null });
    out["adapter task.create with a link already on a live task is duplicate_link"] =
      isRejected(sameUrl, "duplicate_link") && isRejected(sameMark, "duplicate_link") &&
      graphTask("Dup url") === undefined && graphTask("Dup mark") === undefined;
  }
  {
    const r = await adapter("task.create", sid(5), { list_id: LIN, title: "No link", source_external_id: mark("a5"), link: null });
    out["adapter task.create with link null is allowed and owned"] =
      r?.status === "applied" && (await index.taskSource(sid(5)))?.external_id === "a5" && graphTask("No link")?.links.length === 0;
  }
  {
    const noMark = await adapter("task.create", sid(6), { list_id: LIN, title: "x" });
    const wrongPrefix = await adapter("task.create", sid(6), { list_id: LIN, title: "x", source_external_id: "other:1" });
    const badUrl = await adapter("task.create", sid(6), { list_id: LIN, title: "x", source_external_id: mark("a6"), link: link("a6", "https://elsewhere.example.org/a6") });
    const mismatch = await adapter("task.create", sid(6), { list_id: LIN, title: "x", source_external_id: mark("a6"), link: link("a7") });
    out["adapter task.create without its mark, or with a link that isn't its record, is invalid"] =
      isRejected(noMark, "invalid_field:source_external_id") && isRejected(wrongPrefix, "invalid_field:source_external_id") &&
      isRejected(badUrl, "invalid_field:link") && isRejected(mismatch, "invalid_field:link") && graphTask("x") === undefined;
    const own = await adapter("task.create", sid(1), { list_id: LIN, title: "again", source_external_id: mark("a99") });
    out["adapter task.create with the sid of its own live task is sid_in_use"] = isRejected(own, "sid_in_use");
  }
  {
    const ownerLink = await ownerAs(h.env, "task.create", sid(7), { list_id: LIN, title: "Owner", link: link("o1") });
    out["the owner can't send the adapter-only fields"] = isRejected(ownerLink, "unknown_fields:link") && graphTask("Owner") === undefined;
  }

  // -- Reserved prefixes and owned links, from the owner -----------------------------
  const plain = taskSid("Plain");
  {
    // The sync API never took an external_id from the owner (the server sets
    // it to the link's sid); the MCP tools that do take one are checked in
    // test-node/write-tools.test.ts.
    const create = await ownerAs(on, "link.create", sid(8), { task_id: plain, url: "https://app.example.com/r/x", external_id: "example:x" });
    const ok = await ownerAs(on, "link.create", sid(9), { task_id: plain, url: "https://app.example.com/r/x" });
    const k = (await index.syncTask(plain))?.data.links[0]?.id ?? "";
    const update = await ownerAs(on, "link.update", k, { external_id: "example:x" });
    out["owner link.create or link.update with an external_id is refused and makes no row"] =
      isRejected(create, "unknown_fields:external_id") && isRejected(update, "unknown_fields:external_id") &&
      ok?.status === "applied" && graphTask("Plain")?.links.length === 1 && graphTask("Plain")?.links[0].externalId !== "example:x" &&
      (await unowned(plain));
  }
  {
    const ownedLink = (await index.syncTask(sid(1)))?.data.links[0]?.id ?? "";
    const upd = await ownerAs(on, "link.update", ownedLink, { title: "renamed" });
    const del = await ownerAs(on, "link.delete", ownedLink, {});
    out["owner link.update on an owned task is adapter_owned_link"] = isRejected(upd, "adapter_owned_link");
    out["owner link.delete on an owned task is adapter_owned_link"] =
      isRejected(del, "adapter_owned_link") && graphTask("Fix TKT-42")?.links.length === 1;
  }

  // -- Adoption ----------------------------------------------------------------------
  {
    const adopt = taskSid("Adopt me");
    const k = linkSid("Adopt me");
    const r = await adapter("link.update", k, { external_id: mark("r9"), url: "https://app.example.com/r/9" });
    const links = graphTask("Adopt me")?.links ?? [];
    const feedLinks = (await index.syncTask(adopt))?.data.links ?? [];
    out["adoption writes the row and the mark"] =
      r?.status === "applied" && (await index.taskSource(adopt))?.external_id === "r9" &&
      links.length === 1 && links[0].externalId === "example:r9" && links[0].webUrl === "https://app.example.com/r/9" &&
      feedLinks.length === 1 && feedLinks[0].id === k;
  }
  {
    const r = await adapter("link.update", linkSid("Foreign link"), { external_id: mark("f1"), url: "https://elsewhere.example.org/9" });
    out["adoption refuses a URL outside link_pattern"] = isRejected(r, "adapter_scope") && (await unowned(taskSid("Foreign link")));
    const named = await adapter("link.update", linkSid("Foreign link"), { external_id: mark("f1"), url: "https://app.example.com/r/f1" });
    out["adoption refuses a url that isn't the task's link"] = isRejected(named, "adapter_scope") && (await unowned(taskSid("Foreign link")));
  }
  {
    const r = await adapter("link.update", linkSid("Outside"), { external_id: mark("r11"), url: "https://app.example.com/r/11" });
    out["adoption refuses a task outside scope"] = isRejected(r, "adapter_scope") && (await unowned(taskSid("Outside")));
  }
  {
    const gone = taskSid("Link gone");
    const r = await adapter("link.update", linkSid("Link gone"), { external_id: mark("r10"), url: "https://app.example.com/r/10" });
    const links = graphTask("Link gone")?.links ?? [];
    out["adoption replace branch recreates a missing link from the carried url"] =
      r?.status === "applied" && links.length === 1 && links[0].webUrl === "https://app.example.com/r/10" &&
      links[0].externalId === "example:r10" && (await index.taskSource(gone))?.external_id === "r10";
  }
  {
    // sid(1) holds example:a1.
    const r = await adapter("link.update", linkSid("Adopt two"), { external_id: mark("a1"), url: "https://app.example.com/r/12" });
    out["adoption with a mark another task holds is refused"] =
      isRejected(r, "duplicate_link") && (await unowned(taskSid("Adopt two"))) && graphTask("Adopt two")?.links[0].externalId === "R-12";
  }

  // -- Retries of an adapter create ------------------------------------------------------
  // The first attempt fails after Graph may have written (a 500 on the link),
  // so the resend of the same mutation looks for what it made.
  const sendAgain = async (m: ReturnType<typeof mut>) =>
    (await send((r) => h.adapterFetch(on, r), minted.token, "adapter-example", [m]))[0];
  const failedFirst = async (k: number, title: string, id: string) => {
    const first = mut("task.create", sid(k), { list_id: LIN, title, source_external_id: mark(id), link: link(id) });
    graph.state.failLinks = true;
    await sendAgain(first);
    graph.state.failLinks = false;
    return first;
  };
  const handMade = (id: string, title: string, links: FakeLink[] = []) =>
    graph.lists.get("L-in")!.set(id, { id, title, status: "notStarted", createdDateTime: new Date(Date.now() + 1000).toISOString(), lastModifiedDateTime: new Date().toISOString(), links });
  {
    const first = await failedFirst(30, "Same title", "h1");
    // The owner types the same to-do by hand before the retry.
    handMade("T-hand", "Same title");
    const again = await sendAgain(first);
    out["a retried adapter create never claims a hand-made task with the same title"] =
      isRejected(again, "ambiguous_create") && (await index.taskOwner("T-hand")) === null &&
      (await unowned(sid(30))) && graphTask("Same title")?.links.length === 0;
  }
  {
    const first = await failedFirst(31, "Marked retry", "h2");
    handMade("T-marked", "Marked retry", [{ id: "K-marked", webUrl: "https://app.example.com/r/h2", applicationName: "Example", externalId: mark("h2") }]);
    const again = await sendAgain(first);
    out["a retried create whose task already carries the mark finishes as applied"] =
      again?.status === "applied" && (await index.taskSource(sid(31)))?.external_id === "h2" &&
      (await index.taskOwner("T-marked")) === "example" && graphTask("Marked retry")?.links.length === 1;
  }
  {
    // The earlier attempt claimed the mark and posted the link, then lost the
    // sid's mapping and its response.
    const first = await failedFirst(32, "Claimed retry", "h3");
    handMade("T-claimed", "Claimed retry", [{ id: "K-claimed", webUrl: "https://app.example.com/r/h3", applicationName: "Example", externalId: mark("h3") }]);
    await index.reserveSid("task", sid(32), "T-claimed");
    await index.claimTaskSource(sid(32), "example", "h3", "T-claimed");
    await index.forgetCreatedTask(sid(32), "T-claimed");
    const again = await sendAgain(first);
    out["a retry after the claim and link succeeded answers applied"] =
      again?.status === "applied" && (await index.taskOwner("T-claimed")) === "example" && graphTask("Claimed retry")?.links.length === 1;
  }
  {
    const r = await adapter("task.update", sid(5), { completed_at: "2026-11-30" });
    const clear = await adapter("task.update", sid(5), { completed_at: null });
    out["adapter completed_at is refused"] = isRejected(r, "invalid_field:completed_at") && isRejected(clear, "invalid_field:completed_at");
    const k = await adapter("link.create", sid(40), { task_id: sid(5), url: "https://elsewhere.example.org/x" });
    out["adapter link.create outside link_pattern is invalid"] = isRejected(k, "invalid_field:url") && graphTask("No link")?.links.length === 0;
  }

  // -- Comments ----------------------------------------------------------------------
  {
    const at = (i: number) => new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString();
    const comments = Array.from({ length: 60 }, (_, i) => ({ author: "Ann", at: at(i), edited_at: null, text: `c${i}` }));
    const before = await index.syncChanges({ scope: "all" });
    const cursor = before.ok ? before.page.cursor : null;
    const r = await adapter("task.update", sid(5), { source_comments: comments });
    const row = await index.taskSource(sid(5));
    const kept = row?.comments ?? [];
    out["source_comments keeps the newest 50 and counts the rest"] =
      r?.status === "applied" && kept.length === 50 && kept[0].text === "c10" && kept[49].text === "c59" && row?.comments_dropped === 10;
    const after = await index.syncChanges({ cursor, scope: "all" });
    out["a comments change writes a sync_log entry"] = after.ok && after.page.changes.some((c) => c.id === sid(5));
    const big = "x".repeat(15 * 1024);
    await adapter("task.update", sid(5), { source_comments: [0, 1, 2].map((i) => ({ author: "Ann", at: at(i), edited_at: null, text: `${i}${big}` })) });
    const trimmed = await index.taskSource(sid(5));
    const keptBig = trimmed?.comments ?? [];
    out["source_comments trims oldest past 32 KiB"] = keptBig.length === 2 && keptBig[0].text.startsWith("1") && trimmed?.comments_dropped === 1;
    const longAuthor = await adapter("task.update", sid(5), { source_comments: [{ author: "a".repeat(201), at: at(0), edited_at: null, text: "t" }] });
    out["source_comments with an author over 200 characters is refused"] =
      isRejected(longAuthor, "invalid_field:source_comments") && (await index.taskSource(sid(5)))?.comments.length === 2;
    const ownerComments = await ownerAs(on, "task.update", sid(5), { source_comments: comments });
    out["the owner can't send source_comments"] = isRejected(ownerComments, "unknown_fields:source_comments");
  }

  // -- Statuses ----------------------------------------------------------------------
  {
    await ownerAs(on, "task.update", sid(5), { status: "inProgress" });
    const done = await adapter("task.update", sid(5), { status: "completed" });
    const doneStatus = graphTask("No link")?.status;
    const reopen = await adapter("task.update", sid(5), { status: "reopen" });
    out["reopen restores the prior status"] =
      done?.status === "applied" && doneStatus === "completed" && reopen?.status === "applied" && graphTask("No link")?.status === "inProgress";
    await ownerAs(on, "task.update", sid(5), { status: "waitingOnOthers" });
    const edit = await adapter("task.update", sid(5), { title: "No link" });
    const reopenOpen = await adapter("task.update", sid(5), { status: "reopen" });
    const inProgress = await adapter("task.update", sid(5), { status: "inProgress" });
    out["adapter never overwrites waitingOnOthers on a non-completion update"] =
      edit?.status === "applied" && reopenOpen?.status === "applied" && graphTask("No link")?.status === "waitingOnOthers" &&
      isRejected(inProgress, "invalid_field:status");
    const ownerReopen = await ownerAs(on, "task.update", sid(5), { status: "reopen" });
    out["status reopen from the owner is invalid"] = isRejected(ownerReopen, "invalid_field:status");
  }

  // -- list.delete -------------------------------------------------------------------
  {
    const made = sid(20);
    const created = await adapter("list.create", made, { name: "Adapter made" });
    const graphId = [...graph.lists.keys()].find((k) => k.startsWith("L-made-"))!;
    graph.lists.get(graphId)!.set("T-stray", { id: "T-stray", title: "Unmarked", lastModifiedDateTime: "2026-11-24T10:00:00Z", links: [] });
    const holding = await adapter("list.delete", made, {});
    out["adapter list.delete of a list holding one unmarked task is rejected"] =
      created?.status === "applied" && isRejected(holding, "adapter_scope") && graph.lists.has(graphId);
    graph.lists.get(graphId)!.delete("T-stray");
    await index.updateListsConfig({ overrides: { [graphId]: "excluded" } });
    const excluded = await adapter("list.delete", made, {});
    out["adapter list.delete of an excluded list is rejected"] = isRejected(excluded, "adapter_scope") && graph.lists.has(graphId);
    await index.updateListsConfig({ overrides: { [graphId]: "todo" } });
    const notMine = await adapter("list.delete", LIN, {});
    out["adapter list.delete of a list it didn't create is rejected"] = isRejected(notMine, "adapter_scope") && graph.lists.has("L-in");
    const empty = await adapter("list.delete", made, {});
    out["adapter list.delete of its own empty list is applied"] = empty?.status === "applied" && !graph.lists.has(graphId);
  }

  return out;
}

// ---- The feed's source, the adapter's feed, comments in the Graph body (plan Task 7)
export async function runAdapterFeedChecks(h: AdapterApiHarness): Promise<Record<string, boolean>> {
  const { composeGraphBody } = await import("@potem/core/adapters/comments-body");
  const out: Record<string, boolean> = {};
  const on: AppEnv = { ...h.env, ADAPTERS: EXAMPLE_ADAPTERS };
  const graph = fakeGraph();
  stubMicrosoft("test-owner@example.com", async (url, init) => graph.handler(url, init));
  const index = ownerIndex(h.env);
  const SEP = "⸻ Comments (from Example) · managed by Potem ⸻";

  type Task = { title: string; list_id: string; body: { type: string; content: string } | null; source: Record<string, unknown> | null };
  type Page = { cursor: string; has_more: boolean; changes: Array<{ kind: string; id: string; deleted: boolean; data?: Task }> };
  const get = (fetcher: (r: Request) => Promise<Response>, token: string, path: string) =>
    fetcher(new Request(`${API_ORIGIN}${path}`, { headers: { authorization: `Bearer ${token}` } }));
  // Every page from `cursor` on; the status when one isn't 200.
  const pull = async (fetcher: (r: Request) => Promise<Response>, token: string, cursor: string | null) => {
    const changes: Page["changes"] = [];
    let at = cursor;
    for (;;) {
      const res = await get(fetcher, token, `/api/v1/sync/changes${at ? `?cursor=${encodeURIComponent(at)}` : ""}`);
      if (res.status !== 200) return { status: res.status, error: ((await res.json()) as { error?: string }).error, cursor: at, changes };
      const page = (await res.json()) as Page;
      changes.push(...page.changes);
      at = page.cursor;
      if (!page.has_more) return { status: 200, error: undefined, cursor: at, changes };
    }
  };

  // Seed: a scope list with a plain task and one whose link only looks like
  // the adapter's mark, a list outside scope, and a task whose To Do body
  // already holds a separator line.
  const seed = async (listId: string, name: string, tasks: Array<{ id: string; title: string; body?: string; link?: FakeLink }>) => {
    graph.lists.set(listId, new Map());
    await index.upsertList({ id: listId, displayName: name } as never);
    for (const t of tasks) {
      const body = t.body === undefined ? undefined : { content: t.body, contentType: "text" };
      graph.lists.get(listId)!.set(t.id, { id: t.id, title: t.title, status: "notStarted", ...(body ? { body } : {}), lastModifiedDateTime: "2026-11-24T10:00:00Z", links: t.link ? [{ ...t.link }] : [] });
      await index.upsertTask({ id: t.id, title: t.title, status: "notStarted", ...(body ? { body } : {}), lastModifiedDateTime: "2026-11-24T10:00:00Z" } as never, listId);
      if (t.link) await index.upsertLinkedResource(t.id, listId, t.link as never);
    }
  };
  const preexisting = `Owner's own text\r\n\r\n${SEP}  \r\n**Someone** · 2026-11-01 10:00 UTC\r\nwritten by hand`;
  await seed("L-in", "Scope", [
    { id: "T-plain", title: "Plain" },
    { id: "T-look", title: "Look-alike", link: { id: "K-look", webUrl: "https://app.example.com/r/zz", applicationName: "Example", externalId: "example:zz" } },
    { id: "T-sep", title: "Has separator", body: preexisting },
  ]);
  await seed("L-out", "Outside", [{ id: "T-out", title: "Outside" }]);

  const owner = oauthClient((r) => h.publicFetch(h.env, r));
  const { access_token: ownerToken } = await owner.connect(`${API_ORIGIN}/api/v1`);
  const ownerPull = (e: AppEnv, cursor: string | null = null) => pull((r) => h.publicFetch(e, r), ownerToken, cursor);
  const first = await ownerPull(h.env);
  const live = (changes: Page["changes"]) => new Map(changes.filter((c) => !c.deleted).map((c) => [c.id, c]));
  const sidOf = (kind: string, title: string) =>
    first.changes.find((c) => c.kind === kind && ((c.data as unknown as { name?: string; title?: string })?.name ?? c.data?.title) === title)!.id;
  const LIN = sidOf("list", "Scope");
  const LOUT = sidOf("list", "Outside");
  const PLAIN = sidOf("task", "Plain");
  const LOOK = sidOf("task", "Look-alike");
  const SEPT = sidOf("task", "Has separator");
  const OUT = sidOf("task", "Outside");

  // -- ADAPTERS empty: nothing changes ----------------------------------------------
  {
    const tasks = first.changes.filter((c) => c.kind === "task" && !c.deleted);
    out["with ADAPTERS empty, the owner feed has source null everywhere"] =
      first.status === 200 && tasks.length === 4 && tasks.every((c) => c.data?.source === null);
    const sep = live(first.changes).get(SEPT)?.data;
    out["with ADAPTERS empty, a Graph body holding the separator line is served byte for byte"] =
      sep?.body?.content === preexisting && (await index.syncTask(SEPT))?.data.body?.content === preexisting;
  }

  // -- An adapter and its tasks -------------------------------------------------------
  const minted = await index.mintAdapterCredential("example");
  await index.commitAdapterCredential("example", minted.pendingHash);
  await index.addAdapterScope("example", [LIN]);
  const adapterPull = (cursor: string | null = null) => pull((r) => h.adapterFetch(on, r), minted.token, cursor);
  const adapterGet = (path: string) => get((r) => h.adapterFetch(on, r), minted.token, path);
  let n = 0;
  const send = async (fetcher: (r: Request) => Promise<Response>, token: string, op: string, sid: string, fields: Record<string, unknown>) => {
    const res = await fetcher(
      new Request(`${API_ORIGIN}/api/v1/sync/mutations`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ client_id: "feed-checks", mutations: [{ id: `feed-m-${++n}`, at: new Date().toISOString(), op, sid, fields }] }),
      }),
    );
    return res.status === 200 ? ((await res.json()) as { results: MutationResultOut[] }).results[0] : undefined;
  };
  const adapter = (op: string, sid: string, fields: Record<string, unknown>) => send((r) => h.adapterFetch(on, r), minted.token, op, sid, fields);
  const ownerSend = (op: string, sid: string, fields: Record<string, unknown>) => send((r) => h.publicFetch(on, r), ownerToken, op, sid, fields);
  const S1 = "0190a1b2-c3d4-7e5f-8a9b-00000000e001";
  const S2 = "0190a1b2-c3d4-7e5f-8a9b-00000000e002";
  const created = await adapter("task.create", S1, {
    list_id: LIN, title: "Owned", body: "Desc", source_external_id: "example:s1",
    link: { url: "https://app.example.com/r/s1", title: "S1", external_id: "example:s1" },
  });
  const graphTask = (title: string) => [...graph.lists.values()].flatMap((l) => [...l.values()]).find((t) => t.title === title)!;
  const graphBody = (title: string) => (graphTask(title).body as { content?: string } | undefined)?.content;
  const feedTask = async (sid: string) => (await index.syncTask(sid))?.data;

  {
    const owned = live((await ownerPull(on)).changes).get(S1)?.data;
    out["feed carries source for an owned task and null otherwise"] =
      created?.status === "applied" &&
      JSON.stringify(owned?.source) === JSON.stringify({
        adapter: "example", external_id: "s1", url: "https://app.example.com/r/s1", name: "Example",
        comments: [], comments_dropped: 0, body_unreadable: false,
      }) &&
      live((await ownerPull(on)).changes).get(PLAIN)?.data?.source === null;
    out["a look-alike link gives source null"] = live((await ownerPull(on)).changes).get(LOOK)?.data?.source === null;
    const gone = JSON.parse(EXAMPLE_ADAPTERS.replace("example", "other_one")) as unknown[];
    const unnamed = live((await ownerPull({ ...h.env, ADAPTERS: JSON.stringify(gone) })).changes).get(S1)?.data?.source;
    out["an adapter no longer configured is named by its id"] = unnamed?.name === "example" && unnamed.adapter === "example";
  }

  // -- Comments in the Graph body -------------------------------------------------
  const c = (i: number) => ({ author: `Pat ${i}`, at: new Date(Date.UTC(2026, 10, 30, 10, i)).toISOString(), edited_at: null, text: `comment ${i}` });
  {
    const r = await adapter("task.update", S1, { source_comments: [c(1)] });
    const t = await feedTask(S1);
    out["a comments update writes the description, the separator and the comments to Graph"] =
      r?.status === "applied" && graphBody("Owned") === composeGraphBody("Desc", "Example", [c(1)]) &&
      t?.body?.content === "Desc" && JSON.stringify(t?.source?.comments) === JSON.stringify([c(1)]);
  }
  {
    // Delta brings the body back as To Do keeps it: CRLF, trailing spaces.
    const g = graphTask("Owned");
    const content = composeGraphBody("Desc", "Example", [c(1)]).replaceAll("\n", " \r\n");
    await index.upsertTask({ ...g, links: undefined, body: { content, contentType: "text" }, lastModifiedDateTime: new Date().toISOString() } as never, "L-in");
    out["a Graph read-back of an owned task yields the description only"] = (await feedTask(S1))?.body?.content === "Desc";
  }
  {
    (graphTask("Owned").body as { content: string }).content = `${composeGraphBody("Desc", "Example", [c(1)])}\n\nedited below in To Do`;
    const r = await adapter("task.update", S1, { source_comments: [c(1), c(2)] });
    out["an edit below the separator in To Do is discarded on the next write"] =
      r?.status === "applied" && graphBody("Owned") === composeGraphBody("Desc", "Example", [c(1), c(2)]);
  }
  {
    // The owner edits the note in To Do; delta hasn't brought it yet.
    (graphTask("Owned").body as { content: string }).content = composeGraphBody("Desc edited in To Do", "Example", [c(1), c(2)]);
    const r = await adapter("task.update", S1, { source_comments: [c(1), c(2), c(3)] });
    out["a comments update keeps an owner edit delta hasn't applied"] =
      r?.status === "applied" && graphBody("Owned") === composeGraphBody("Desc edited in To Do", "Example", [c(1), c(2), c(3)]) &&
      (await feedTask(S1))?.body?.content === "Desc edited in To Do";
  }
  {
    const r = await ownerSend("task.update", S1, { body: "Owner note" });
    out["an owner note edit on an owned task keeps the comments in Graph"] =
      r?.status === "applied" && graphBody("Owned") === composeGraphBody("Owner note", "Example", [c(1), c(2), c(3)]) &&
      (await feedTask(S1))?.body?.content === "Owner note";
  }
  {
    const r = await adapter("task.update", S1, { body: "From upstream" });
    out["an adapter description update keeps the stored comments"] =
      r?.status === "applied" && graphBody("Owned") === composeGraphBody("From upstream", "Example", [c(1), c(2), c(3)]) &&
      (await feedTask(S1))?.body?.content === "From upstream";
  }
  {
    const r = await adapter("task.update", S1, { source_comments: [c(1), c(2), c(3)] });
    out["an unchanged comments list writes nothing to Graph"] = r?.status === "applied" && graphBody("Owned") === composeGraphBody("From upstream", "Example", [c(1), c(2), c(3)]);
  }
  {
    // The separator token inside markup: the server can't tell where the description ends.
    const unreadable = `<p>From upstream</p><p>${SEP}</p>`;
    const g = graphTask("Owned");
    (g.body as { content: string }).content = unreadable;
    const before = await index.syncChanges({ scope: "all" });
    await index.upsertTask({ ...g, links: undefined, lastModifiedDateTime: new Date().toISOString() } as never, "L-in");
    const t = await feedTask(S1);
    const after = await index.syncChanges({ cursor: before.ok ? before.page.cursor : null, scope: "all" });
    out["an unreadable read-back keeps the description and sets source.body_unreadable"] =
      t?.body?.content === "From upstream" && t?.source?.body_unreadable === true &&
      after.ok && after.page.changes.some((x) => x.id === S1);
    const r = await adapter("task.update", S1, { source_comments: [c(1), c(2), c(3), c(4)] });
    out["a comments update leaves an unreadable Graph body alone"] =
      r?.status === "applied" && graphBody("Owned") === unreadable && (await index.taskSource(S1))?.comments.length === 4;
    (g.body as { content: string }).content = composeGraphBody("Readable again", "Example", [c(1)]);
    await index.upsertTask({ ...g, links: undefined, lastModifiedDateTime: new Date().toISOString() } as never, "L-in");
    const back = await feedTask(S1);
    out["a readable read-back clears body_unreadable"] = back?.body?.content === "Readable again" && back?.source?.body_unreadable === false;
  }

  {
    const S3 = "0190a1b2-c3d4-7e5f-8a9b-00000000e003";
    const description = `Intro\n${SEP}\nMore`;
    const r = await adapter("task.create", S3, { list_id: LIN, title: "Escaped", body: description, source_external_id: "example:s3", link: null });
    out["an adapter create escapes a description line that reads as the separator"] =
      r?.status === "applied" && graphBody("Escaped") === `Intro\n\\${SEP}\nMore` && (await feedTask(S3))?.body?.content === description;
  }

  // -- The adapter's feed ---------------------------------------------------------
  const full = await adapterPull();
  {
    const ids = new Set(full.changes.map((x) => x.id));
    out["adapter feed excludes unowned tasks and lists outside scope"] =
      full.status === 200 && ids.has(LIN) && ids.has(S1) && ids.has(PLAIN) && ids.has(LOOK) && ids.has(SEPT) &&
      !ids.has(LOUT) && !ids.has(OUT) && full.changes.every((x) => x.kind === "task" || x.kind === "list");
  }
  {
    // To Do moves the owned task to a list outside scope (delta), and changes the outside task.
    await index.upsertTask({ ...graphTask("Owned"), links: undefined, lastModifiedDateTime: new Date().toISOString() } as never, "L-out");
    await index.upsertTask({ id: "T-out", title: "Outside, renamed", status: "notStarted", lastModifiedDateTime: new Date().toISOString() } as never, "L-out");
    const next = await adapterPull(full.cursor);
    const moved = live(next.changes).get(S1)?.data;
    out["adapter feed includes an owned task moved to an unscoped list"] =
      next.status === 200 && moved?.list_id === LOUT && !next.changes.some((x) => x.id === OUT || x.id === LOUT);
  }
  {
    const made = await adapter("task.create", S2, { list_id: LIN, title: "Owned two", source_external_id: "example:s2", link: null });
    const before = await adapterPull(full.cursor);
    await index.deleteTask(graphTask("Owned two").id);
    await index.deleteTask("T-out");
    const next = await adapterPull(before.cursor);
    out["adapter feed includes the deletion of an owned task"] =
      made?.status === "applied" && next.status === 200 &&
      next.changes.some((x) => x.id === S2 && x.deleted) && !next.changes.some((x) => x.id === OUT);
  }
  {
    const owned = await adapterGet(`/api/v1/tasks/${S1}`);
    const inScope = await adapterGet(`/api/v1/tasks/${PLAIN}`);
    await index.upsertTask({ id: "T-out2", title: "Outside two", status: "notStarted", lastModifiedDateTime: new Date().toISOString() } as never, "L-out");
    const outside = (await ownerPull(h.env)).changes.find((x) => x.data?.title === "Outside two")!.id;
    const notMine = await adapterGet(`/api/v1/tasks/${outside}`);
    out["GET /tasks/{sid} for an adapter follows the same rule"] =
      owned.status === 200 && ((await owned.json()) as { data: Task }).data.source?.adapter === "example" &&
      inScope.status === 200 && notMine.status === 404;
  }
  {
    const at = await adapterPull();
    const ownerAt = await ownerPull(h.env);
    await index.addAdapterScope("example", [LIN]);
    const same = await adapterPull(at.cursor);
    await index.addAdapterScope("example", [LOUT]);
    const added = await adapterPull(at.cursor);
    const ownerAfter = await ownerPull(h.env, ownerAt.cursor);
    const restart = await adapterPull();
    await index.beginAdapterScopeUpdate("example", [LIN]);
    const removed = await adapterPull(restart.cursor);
    out["a scope change answers 410 to the adapter's next pull"] =
      same.status === 200 && added.status === 410 && added.error === "cursor_reset" &&
      restart.status === 200 && restart.changes.some((x) => x.id === LOUT) &&
      removed.status === 410 && ownerAfter.status === 200;
    const ownerCursor = ownerAt.cursor ?? "";
    out["an owner's cursor is refused to an adapter, and an adapter's to the owner"] =
      (await adapterPull(ownerCursor)).status === 410 && (await ownerPull(h.env, restart.cursor)).status === 400;
  }

  // -- An HTML note on an owned task ---------------------------------------------
  {
    const S5 = "0190a1b2-c3d4-7e5f-8a9b-00000000e005";
    const made = await adapter("task.create", S5, { list_id: LIN, title: "Html note", body: "Plain first", source_external_id: "example:s5", link: null });
    const g = graphTask("Html note");
    const html = "<p>Written <b>in</b> To Do</p>";
    g.body = { content: html, contentType: "html" };
    await index.upsertTask({ ...g, links: undefined, lastModifiedDateTime: new Date().toISOString() } as never, "L-in");
    out["an owned task with an HTML note is reported body_unreadable"] =
      made?.status === "applied" && (await feedTask(S5))?.source?.body_unreadable === true;
    const r = await adapter("task.update", S5, { source_comments: [c(1)] });
    const after = graphTask("Html note").body as { content: string; contentType: string };
    out["a comments update on an owned task with an HTML note leaves the note untouched"] =
      r?.status === "applied" && after.content === html && after.contentType === "html" && (await index.taskSource(S5))?.comments.length === 1;
  }

  // -- Groups aren't in an adapter's feed, so its lists name none -------------------
  {
    await index.applyListAppearance(
      [{ Id: "L-in", ParentFolderGroupId: "G-1", OrderDateTime: null } as never],
      [{ Id: "G-1", Name: "Group", OrderDateTime: null } as never],
      ["L-in"],
    );
    const ownerList = live((await ownerPull(h.env)).changes).get(LIN)?.data as unknown as { group_id: string | null } | undefined;
    const adapterList = live((await adapterPull()).changes).get(LIN)?.data as unknown as { group_id: string | null } | undefined;
    out["a list served to an adapter has group_id null"] =
      typeof ownerList?.group_id === "string" && adapterList !== undefined && adapterList.group_id === null;
  }

  // -- Ownership is the live task_source row --------------------------------------
  {
    // S1 is owned and sits in L-out, outside scope.
    const before = await adapterPull();
    await index.forgetCreatedTask(S1, "not-this-task", { adapter_id: "example", external_id: "s1" });
    const fresh = await adapterPull();
    await index.upsertTask({ ...graphTask("Owned"), links: undefined, title: "Owned, renamed", lastModifiedDateTime: new Date().toISOString() } as never, "L-out");
    const next = await adapterPull(before.cursor);
    out["a forgotten task_source row stops the task appearing in the adapter feed"] =
      before.changes.some((x) => x.id === S1) && fresh.status === 200 && !fresh.changes.some((x) => x.id === S1) &&
      next.status === 200 && !next.changes.some((x) => x.id === S1 && !x.deleted);
  }
  {
    const S6 = "0190a1b2-c3d4-7e5f-8a9b-00000000e006";
    await adapter("task.create", S6, { list_id: LIN, title: "Leaves scope", source_external_id: "example:s6", link: null });
    await index.upsertTask({ ...graphTask("Leaves scope"), links: undefined, lastModifiedDateTime: new Date().toISOString() } as never, "L-out");
    const at = await adapterPull();
    await index.deleteTask(graphTask("Leaves scope").id);
    const next = await adapterPull(at.cursor);
    out["a deletion record of a task the adapter owned is still delivered"] =
      at.changes.some((x) => x.id === S6) && next.status === 200 && next.changes.some((x) => x.id === S6 && x.deleted);
  }
  {
    const S3 = "0190a1b2-c3d4-7e5f-8a9b-00000000e003";
    // An owned task already outside scope when the adapter is removed.
    const S7 = "0190a1b2-c3d4-7e5f-8a9b-00000000e007";
    await adapter("task.create", S7, { list_id: LIN, title: "Out before removal", source_external_id: "example:s7", link: null });
    await index.upsertTask({ ...graphTask("Out before removal"), links: undefined, lastModifiedDateTime: new Date().toISOString() } as never, "L-out");
    const at = await adapterPull();
    await index.deleteAdapter("example");
    const again = await index.mintAdapterCredential("example");
    await index.commitAdapterCredential("example", again.pendingHash);
    const pullAgain = (cursor: string | null = null) => pull((r) => h.adapterFetch(on, r), again.token, cursor);
    const stale = await pullAgain(at.cursor);
    out["deleteAdapter moves the scope generation: the next pull is 410"] = stale.status === 410 && stale.error === "cursor_reset";

    await index.addAdapterScope("example", [LIN]);
    // A task the old adapter created, moved out of scope after the adapter was removed.
    await index.upsertTask({ ...graphTask("Escaped"), links: undefined, lastModifiedDateTime: new Date().toISOString() } as never, "L-out");
    const fresh = await pullAgain();
    const tasks = fresh.changes.filter((x) => x.kind === "task");
    out["after deleteAdapter a re-enabled adapter with the same id sees none of the old tasks"] =
      at.changes.some((x) => x.id === S7) &&
      fresh.status === 200 && tasks.length > 0 && !tasks.some((x) => x.id === S3 || x.id === S1 || x.id === S7) &&
      tasks.every((x) => x.data?.list_id === LIN && x.data?.source === null);
  }
  return out;
}
