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
  return ["adapter_credentials", "adapter_scopes", "adapter_state"]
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
    out["revoke_all_connections keeps scope and state"] =
      (await core.adapterScope("example")).length === 1 && (await core.adapterStates()).length === 1;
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
    await core.removeAdapterScope("example", ["MIXED", "NEW"]);
    const removed = await byList("example");
    out["removeAdapterScope matches sids in any case"] = !("mixed" in removed) && !("new" in removed);

    await core.removeAdapterScope("example", ["l1", "l5", "missing"]);
    out["removeAdapterScope removes only the named lists of that adapter"] =
      JSON.stringify(Object.keys(await byList("example")).sort()) === JSON.stringify(["l2", "l4"]) &&
      (await core.adapterScope("other_one")).length === 1;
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
        { id: "example", state: "active", synced_fields: ["title", "due"] },
        { id: "other_one", state: "paused", synced_fields: [] },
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
    out["every ADAPTER_ROUTES entry but /adapter/self is a router route"] = ADAPTER_ROUTES.every(
      (k) => k.endsWith(" /adapter/self") || routeKeys.has(k),
    );
    const self = [(await adapter("/api/v1/adapter/self")).status, (await adapter("/api/v1/adapter/self", { method: "PUT" })).status];
    out["/adapter/self is 404 until its handler exists"] = self.every((s) => s === 404);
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
    // Task 7 adds the scope-or-owned feed; until then an adapter gets no feed.
    out["GET /sync/changes is adapter_scope for an adapter until the filtered feed exists"] =
      changes.status === 403 && (await errorOf(changes)) === "adapter_scope";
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
    const into = m("task.create", NEW_TASK, { list_id: NEW_LIST, title: "made" });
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

    await index.removeAdapterScope("example", [REPLAY_LIST]);
    const dup = await one(mine);
    const after = (await index.adapterScope("example")).map((s) => s.list_sid);
    out["duplicate never runs the list.create follow-up"] = dup?.status === "duplicate" && !after.includes(REPLAY_LIST);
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
  const lists: Record<string, string> = { "t-owned": "l-in", "t-owned-out": "l-out", "t-other": "l-in" };
  const parents: Record<string, string> = { "s-owned": "t-owned", "k-owned": "t-owned", "s-other": "t-other" };
  const knownSids = new Set(["l-in", "l-in-2", "l-out", "l-own", "t-owned", "t-owned-out", "t-other", "t-theirs", "s-owned", "k-owned", "s-other"]);
  const ctx = {
    adapterId: "example",
    scope: new Set(["l-in", "l-in-2", "l-own"]),
    ownLists: new Set(["l-own"]),
    ownerOf: async (t: string) => (owned.has(t) ? "example" : t === "t-theirs" ? "other_one" : null),
    listOf: async (t: string) => lists[t] ?? null,
    taskOf: async (_kind: "step" | "link", sid: string) => parents[sid] ?? null,
    known: async (_kind: "list" | "task", sid: string) => knownSids.has(sid),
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
  let allOthersRefused = true;
  for (const op of ["list.update", "list.delete", "list.reorder", "list_group.create", "list_group.update", "list_group.delete", "list_group.reorder",
    "myday.add", "myday.remove", "myday.reorder", "settings.update", "theme_image.delete", "attachment.delete"]) {
    allOthersRefused &&= await refuses(op, "l-in");
  }
  out["rules: every other list, group, My Day, settings, theme image and attachment op is refused"] = allOthersRefused;
  return out;
}
