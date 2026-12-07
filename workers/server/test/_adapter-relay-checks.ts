// The owner's settings relay under /api/v1/adapters/* (core/api/adapters.ts),
// run by both hosts with their own public front and adapter entry. The
// adapter is a stub transport, so every check sees exactly what the server
// sent it and decides exactly what it answers. Returns named facts.
import { vi } from "vitest";
import type { AdapterTransport, AppEnv, IndexBackend } from "@potem/core/ports";
import { adapterAction, callAdapter, ENABLE_STALE_MS, retryPendingForgets } from "@potem/core/api/adapters";
import { ownerIndex } from "@potem/core/owner-index";
import { wipeIdentityScopedState } from "@potem/core/auth/microsoft";
import { oauthClient, stubMicrosoft } from "../test-node/_oauth-client";
import type { AdapterApiHarness } from "./_adapter-checks";

const API_ORIGIN = "https://mcp.test";
const EXAMPLE_ADAPTERS = JSON.stringify([
  { id: "example", name: "Example", icon: "star", link_pattern: "^https://app\\.example\\.com/" },
]);
const TEAM_A = "aaaaaaaaaaaaaaaaaaaaaaa1";
const TEAM_B = "aaaaaaaaaaaaaaaaaaaaaaa2";

// The form an adapter describes: list_ref fields at the top level, inside a
// group, and inside a repeating group keyed by team id.
const SCHEMA = {
  fields: [
    { id: "token", type: "secret", label: "Token" },
    { id: "personal", type: "group", label: "Personal", fields: [{ id: "todos", type: "list_ref", label: "To-dos" }] },
    {
      id: "teams",
      type: "group",
      repeat: true,
      label: "Teams",
      fields: [
        { id: "todos", type: "list_ref", label: "To-dos" },
        { id: "rocks", type: "list_ref", label: "Rocks" },
        { id: "milestones", type: "choice", label: "Milestones" },
      ],
    },
    { id: "unmapped_teams", type: "list_ref", label: "Other teams" },
  ],
};

interface Seen {
  id: string;
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

export async function runAdapterRelayChecks(h: AdapterApiHarness): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  stubMicrosoft("test-owner@example.com");

  // The stub adapter: records each call and answers with `answer`.
  const seen: Seen[] = [];
  let answer: (req: Request) => Response | Promise<Response> = () => Response.json({});
  const transport: AdapterTransport = async (id, req) => {
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => (headers[k] = v));
    seen.push({ id, url: req.url, method: req.method, headers, body: req.body ? await req.clone().text() : "" });
    return answer(req);
  };
  const on: AppEnv = { ...h.env, ADAPTERS: EXAMPLE_ADAPTERS, adapterTransport: transport };
  const index = ownerIndex(h.env);
  await index.deleteAdapter("example");

  // Lists: three the owner can choose and one excluded.
  for (const [id, name] of [["RL1", "Relay one"], ["RL2", "Relay two"], ["RL3", "Relay three"], ["RLX", "Relay excluded"]]) {
    await index.upsertList({ id, displayName: name } as never);
  }
  const feed = await index.syncChanges({ scope: "all" });
  if (!feed.ok) throw new Error("feed");
  const sidOf = (name: string) =>
    feed.page.changes.find((c) => c.kind === "list" && "data" in c && (c.data as { name?: string }).name === name)!.id;
  const L1 = sidOf("Relay one");
  const L2 = sidOf("Relay two");
  const L3 = sidOf("Relay three");
  const LX = sidOf("Relay excluded");
  await index.updateListsConfig({ overrides: { RLX: "excluded" } } as never);

  const owner = oauthClient((r) => h.publicFetch(on, r));
  const { access_token: ownerToken } = await owner.connect(`${API_ORIGIN}/api/v1`);

  const call = (path: string, init: RequestInit = {}, e: AppEnv = on, token: string = ownerToken) => {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    return h.publicFetch(e, new Request(`${API_ORIGIN}/api/v1${path}`, { ...init, headers }));
  };
  const put = (values: unknown, e: AppEnv = on) =>
    call("/adapters/example/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rev: 1, values, sealed_secrets: {} }),
    }, e);
  const body = async (res: Response) => (await res.clone().json().catch(() => null)) as Record<string, unknown> | null;
  const errorOf = async (res: Response) => (await body(res))?.error;
  const scope = async () => (await index.adapterScope("example")).map((s) => s.list_sid).sort();
  const sorted = (...sids: string[]) => sids.map((s) => s.toLowerCase()).sort();
  const headerNames = (res: Response) => [...res.headers.keys()].sort();
  // Only what the server itself sets on an /api/v1 answer.
  const ownHeadersOnly = (res: Response) => headerNames(res).every((k) => k === "content-type" || k === "cache-control");

  // -- GET /adapters -----------------------------------------------------------------
  {
    const empty = await call("/adapters", {}, { ...on, ADAPTERS: "" });
    out["with ADAPTERS empty, GET /adapters is an empty list"] = empty.status === 200 && JSON.stringify(await empty.json()) === "[]";

    const off = await call("/adapters");
    out["lists configured adapters with state"] =
      off.status === 200 &&
      JSON.stringify(await off.json()) ===
        JSON.stringify([{ id: "example", name: "Example", icon: "star", state: "off", synced_fields: [], problem: null }]);
    await index.setAdapterState("example", { state: "paused", synced_fields: ["title"] });
    const paused = (await (await call("/adapters")).json()) as Array<{ state: string; synced_fields: string[] }>;
    out["lists an adapter's stored state and synced fields"] =
      paused.length === 1 && paused[0].state === "paused" && paused[0].synced_fields.join() === "title";
    await index.setAdapterState("example", { state: "off", synced_fields: [] });
  }

  // -- Unknown ids and actions ----------------------------------------------------------
  {
    seen.length = 0;
    const statuses = [
      (await call("/adapters/nope/settings")).status,
      (await call("/adapters/nope/actions/pause", { method: "POST" })).status,
      (await call("/adapters/example/settings", {}, { ...on, ADAPTERS: "" })).status,
    ];
    out["unknown adapter id is 404"] = statuses.every((s) => s === 404) && seen.length === 0;
    const bad = [
      (await call("/adapters/example/actions/explode", { method: "POST" })).status,
      (await call("/adapters/example/actions/Pause", { method: "POST" })).status,
    ];
    out["unknown action is 404"] = bad.every((s) => s === 404) && seen.length === 0;
  }

  // -- Forwarding ---------------------------------------------------------------------
  {
    seen.length = 0;
    answer = () => Response.json({ ok: true });
    const res = await call("/adapters/example/actions/test_token", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "a=b", "x-other": "1" },
      body: '{"probe":1}',
    });
    const s = seen[0];
    out["forwards without the owner token"] =
      res.status === 200 &&
      seen.length === 1 &&
      s.id === "example" &&
      s.url === "https://adapter.internal/actions/test_token" &&
      s.method === "POST" &&
      s.body === '{"probe":1}' &&
      Object.keys(s.headers).sort().join() === "content-type,x-potem-request-id" &&
      s.headers["content-type"] === "application/json" &&
      s.headers["x-potem-request-id"].length > 0 &&
      !JSON.stringify(s.headers).includes(ownerToken);
    const all = ["enable", "pause", "resume", "test_token", "remove", "confirm_deletions"];
    seen.length = 0;
    await index.setAdapterState("example", { state: "paused", synced_fields: [] });
    for (const a of all.slice(1)) await call(`/adapters/example/actions/${a}`, { method: "POST" });
    out["each of the other five actions forwards to /actions/<action>"] =
      seen.map((x) => x.url).join() === all.slice(1).map((a) => `https://adapter.internal/actions/${a}`).join();
    await index.setAdapterState("example", { state: "off", synced_fields: [] });

    seen.length = 0;
    const big = await call("/adapters/example/actions/test_token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(64 * 1024) }),
    });
    out["a body over 64 KiB is 413 and not forwarded"] = big.status === 413 && seen.length === 0;
  }

  // -- GET settings -------------------------------------------------------------------
  {
    seen.length = 0;
    answer = () =>
      Response.json({ schema: SCHEMA, values: {}, rev: 1, list_choices: [{ sid: "made-up", name: "Adapter's own" }] });
    const res = await call("/adapters/example/settings");
    const b = await body(res);
    const choices = (b?.list_choices ?? []) as Array<{ sid: string; name: string }>;
    const bySid = new Map(choices.map((c) => [c.sid, c.name]));
    out["GET settings forwards to /settings"] = seen.length === 1 && seen[0].url === "https://adapter.internal/settings" && seen[0].method === "GET";
    out["GET settings adds list_choices"] =
      res.status === 200 &&
      bySid.get(L1.toLowerCase()) === "Relay one" &&
      bySid.get(L2.toLowerCase()) === "Relay two" &&
      bySid.get(L3.toLowerCase()) === "Relay three" &&
      choices.every((c) => c.sid === c.sid.toLowerCase()) &&
      JSON.stringify(b?.schema) === JSON.stringify(SCHEMA) &&
      b?.rev === 1;
    out["list_choices leaves out excluded lists"] = !bySid.has(LX.toLowerCase());
    out["list_choices replaces whatever the adapter sent"] = !bySid.has("made-up");
  }

  // -- PUT settings and scope -------------------------------------------------------------
  {
    answer = () => Response.json({ rev: 2 });
    seen.length = 0;
    const res = await put({
      personal: { todos: L1.toUpperCase() },
      teams: { [TEAM_A]: { todos: L2, rocks: null, milestones: "tasks" }, [TEAM_B]: { todos: { new: "Fresh list" } } },
      unmapped_teams: null,
    });
    out["PUT settings forwards the owner's body unchanged"] =
      seen.length === 1 && seen[0].method === "PUT" && JSON.parse(seen[0].body).values.personal.todos === L1.toUpperCase();
    out["PUT settings adds scope from the owner's list_ref values"] =
      res.status === 200 && (await body(res))?.rev === 2 && JSON.stringify(await scope()) === JSON.stringify(sorted(L1, L2));

    answer = () => Response.json({ rev: 3, scope: [L3], list_sids: [L3] });
    await put({ personal: { todos: L1 }, teams: { [TEAM_A]: { todos: L2 } } });
    out["an adapter answer carrying scope is ignored"] = JSON.stringify(await scope()) === JSON.stringify(sorted(L1, L2));

    // L3 joins as the adapter's own list (its list.create); the owner then drops L2 and never names L3.
    await index.markListCreatedByAdapter("example", L3);
    answer = () => Response.json({ rev: 4 });
    await put({ personal: { todos: L1 }, teams: {} });
    const rows = await index.adapterScope("example");
    out["a list_ref the owner no longer references leaves scope unless created_by_adapter"] =
      JSON.stringify(rows.map((r) => r.list_sid).sort()) === JSON.stringify(sorted(L1, L3)) &&
      rows.find((r) => r.list_sid === L3.toLowerCase())?.created_by_adapter === true;

    answer = () => new Response(JSON.stringify({ errors: [{ field: "poll_minutes", message: "too low" }] }), { status: 422 });
    const refused = await put({ personal: { todos: L2 } });
    out["an adapter's 422 is relayed; the owner's removals apply and nothing is added"] =
      refused.status === 422 &&
      JSON.stringify((await body(refused))?.errors) === JSON.stringify([{ field: "poll_minutes", message: "too low" }]) &&
      JSON.stringify(await scope()) === JSON.stringify(sorted(L3));

    seen.length = 0;
    const excluded = await put({ personal: { todos: L1 }, teams: { [TEAM_A]: { todos: LX } } });
    const errors = ((await body(excluded))?.errors ?? []) as Array<{ field: string }>;
    out["a list_ref naming an excluded list is 422 naming the field, not forwarded"] =
      excluded.status === 422 && errors.length === 1 && errors[0].field === `teams.${TEAM_A}.todos` && seen.length === 0;
    const unknown = await put({ unmapped_teams: "0190a1b2-c3d4-7e5f-8a9b-00000000ffff" });
    const shape = await put({ unmapped_teams: 5 });
    const named = await put({ unmapped_teams: { new: "" } });
    out["a list_ref that is not one of the owner's lists, or not a sid or { new }, is 422"] =
      [unknown, shape, named].every((r) => r.status === 422) && seen.length === 0;
    out["PUTs the server refuses change no scope"] = JSON.stringify(await scope()) === JSON.stringify(sorted(L3));

    // Two saves at once naming different lists, neither in scope yet: the
    // scope ends as one of them, never both.
    answer = () => Response.json({ rev: 5 });
    await put({ personal: { todos: null } });
    let releasePuts: () => void = () => undefined;
    const putGate = new Promise<void>((r) => (releasePuts = r));
    answer = async () => {
      await putGate;
      return Response.json({ rev: 6 + seen.length });
    };
    // A read of the scope waits (up to 200 ms) for the other save's read, so
    // a scope update made of separate read and write calls interleaves.
    const waiting: Array<() => void> = [];
    const barrier: AppEnv = {
      ...on,
      ownerIndex: () =>
        new Proxy(h.env.ownerIndex(), {
          get(target, key) {
            const member = Reflect.get(target, key) as unknown;
            if (key !== "adapterScope" || typeof member !== "function") return member;
            return async (...args: unknown[]) => {
              const result = await (member as (...a: unknown[]) => Promise<unknown>).apply(target, args);
              await new Promise<void>((resolve) => {
                waiting.push(resolve);
                if (waiting.length >= 2) waiting.splice(0).forEach((f) => f());
                else setTimeout(resolve, 200);
              });
              return result;
            };
          },
        }) as IndexBackend,
    };
    seen.length = 0;
    const putA = put({ personal: { todos: L1 } }, barrier);
    const putB = put({ personal: { todos: L2 } }, barrier);
    for (let i = 0; i < 200 && seen.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    releasePuts();
    const [resA, resB] = await Promise.all([putA, putB]);
    const after = JSON.stringify(await scope());
    out["two concurrent PUTs with disjoint list sets end with exactly one PUT's set"] =
      resA.status === 200 &&
      resB.status === 200 &&
      (after === JSON.stringify(sorted(L1, L3)) || after === JSON.stringify(sorted(L2, L3)));

    // A PUT the server has no schema for (no GET yet since the paths were forgotten).
    await index.deleteAdapter("example");
    seen.length = 0;
    const stale = await put({ personal: { todos: L1 } });
    out["a PUT before any GET settings is 409 stale_settings, not forwarded"] =
      stale.status === 409 && (await errorOf(stale)) === "stale_settings" && seen.length === 0 && (await scope()).length === 0;
  }

  // -- Scope: the owner's set, never the adapter's ------------------------------------------
  // Removals the owner asks for apply at once; additions wait for the adapter
  // to save; nothing the adapter reports can add a list the owner didn't submit.
  {
    await index.deleteAdapter("example");
    const cred = await index.mintAdapterCredential("example");
    await index.commitAdapterCredential("example", cred.pendingHash);
    const pull = (cursor: string | null) =>
      h.adapterFetch(on, new Request(`${API_ORIGIN}/api/v1/sync/changes${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`, {
        headers: { authorization: `Bearer ${cred.token}` },
      }));
    const cursorNow = async () => ((await (await pull(null)).json()) as { cursor: string }).cursor;
    const getForm = (values: unknown, rev?: unknown) => {
      answer = () => Response.json({ schema: SCHEMA, values, ...(rev === undefined ? {} : { rev }) });
      return call("/adapters/example/settings");
    };
    const save = (todos: string | null, reply: () => Response | Promise<Response>, e: AppEnv = on) => {
      answer = reply;
      return put({ personal: { todos } }, e);
    };
    const is = async (...sids: string[]) => JSON.stringify(await scope()) === JSON.stringify(sorted(...sids));
    const saved = () => Response.json({ rev: 1 });
    const down = () => {
      throw new Error("adapter unreachable");
    };
    // The adapter itself made L3: it stays whatever the owner submits.
    await getForm({});
    await save(L1, saved);
    await index.markListCreatedByAdapter("example", L3);

    out["a save the adapter confirms adds the owner's lists"] = await is(L1, L3);
    await save(L2, () => new Response(null, { status: 204 }));
    out["a 204 confirms the save like a 200"] = await is(L2, L3);

    // The adapter can't widen the scope.
    const c0 = await cursorNow();
    await getForm({ personal: { todos: L2 }, teams: { [TEAM_A]: { todos: L1, rocks: L3 } } }, 99);
    out["a GET naming lists the owner didn't submit doesn't widen the scope"] = (await is(L2, L3)) && (await pull(c0)).status === 200;
    await save(L1, () => Response.json({ rev: Number.MAX_SAFE_INTEGER }));
    await save(L2, () => Response.json({ rev: 1 }));
    out["an adapter's huge rev can't block a later owner save"] = await is(L2, L3);
    await getForm({ personal: { todos: L1 } }, Number.MAX_SAFE_INTEGER);
    out["an adapter's huge rev on a GET adds nothing"] = await is(L2, L3);

    // Removals apply whatever the adapter answers; additions need its 2xx.
    for (const [name, reply] of [
      ["a 503 from the relay", () => new Response("down", { status: 503 })],
      ["a timeout or a refused connection", down],
      ["a 409", () => new Response(JSON.stringify({ error: "invalid_state" }), { status: 409 })],
      ["a 422", () => new Response(JSON.stringify({ errors: [] }), { status: 422 })],
    ] as const) {
      await save(L1, saved);
      await save(L2, saved);
      await save(L1, saved);
      const before = await cursorNow();
      await save(L2, reply);
      out[`the owner's removal applies even when the adapter answers ${name}, and its addition doesn't`] =
        (await is(L3)) && (await pull(before)).status === 410;
    }

    // A newer save supersedes an earlier one still waiting on the adapter.
    await save(L1, saved);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    seen.length = 0;
    const slow = save(L2, async () => {
      await gate;
      return Response.json({ rev: 7 });
    });
    for (let i = 0; i < 200 && seen.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
    const mid = await is(L3);
    const newer = await save(null, saved);
    const c1 = await cursorNow();
    release();
    await slow;
    out["a removal applies before the adapter answers"] = mid;
    out["a late confirmation of a superseded save adds nothing, and moves no feed"] =
      newer.status === 200 && (await is(L3)) && (await pull(c1)).status === 200;

    // The relay timed out: the next GET adds only what the owner submitted and the adapter reports.
    await save(L1, saved);
    await save(L2, down);
    await getForm({ personal: { todos: L1 } });
    out["a GET after a timed-out save adds the owner's lists the adapter reports, and only those"] = await is(L3);
    await save(L1, saved);
    await save(L1, down);
    await save(L2, down);
    const c2 = await cursorNow();
    await getForm({ personal: { todos: L2 }, teams: { [TEAM_A]: { todos: L1 } } });
    out["a GET after a timed-out save adds the intersection, never a list outside the owner's set"] =
      (await is(L2, L3)) && (await pull(c2)).status === 410;
    const c3 = await cursorNow();
    await getForm({ personal: { todos: L2 }, teams: { [TEAM_A]: { todos: L1 } } });
    await getForm({ personal: { todos: L2 } });
    out["a GET with no unconfirmed save changes nothing, and moves no feed"] = (await is(L2, L3)) && (await pull(c3)).status === 200;

    // A save the adapter refused stays closed: no later GET adds its lists.
    for (const [name, reply] of [
      ["a 422", () => new Response(JSON.stringify({ errors: [] }), { status: 422 })],
      ["a 409", () => new Response(JSON.stringify({ error: "invalid_state" }), { status: 409 })],
      ["an unreadable answer", () => new Response("<html>", { status: 200, headers: { "set-cookie": "a=b" } })],
      ["a status the relay doesn't allow", () => new Response("{}", { status: 500 })],
    ] as const) {
      await save(L1, saved);
      answer = reply;
      await put({ personal: { todos: L1 }, teams: { [TEAM_A]: { todos: L2 } } });
      const c = await cursorNow();
      await getForm({ personal: { todos: L1 }, teams: { [TEAM_A]: { todos: L2 } } });
      out[`a save the adapter refused with ${name} adds nothing on a later GET`] = (await is(L1, L3)) && (await pull(c)).status === 200;
    }

    // Lists that no longer exist or are excluded drop out of the pending set.
    await save(L1, saved);
    answer = down;
    await put({ personal: { todos: L1 }, teams: { [TEAM_A]: { todos: L2 } } });
    await index.updateListsConfig({ overrides: { RLX: "excluded", RL2: "excluded" } } as never);
    const c7 = await cursorNow();
    await getForm({ personal: { todos: L1 }, teams: { [TEAM_A]: { todos: L2 } } });
    out["a GET adds no scope row for a list excluded since the save, and moves no feed"] = (await is(L1, L3)) && (await pull(c7)).status === 200;
    await getForm({ personal: { todos: L1 }, teams: { [TEAM_A]: { todos: L2 } } });
    await index.updateListsConfig({ overrides: { RLX: "excluded", RL2: "todo" } } as never);
    out["a pending set whose only missing list is dead closes"] = await is(L1, L3);
    await getForm({ personal: { todos: L1 }, teams: { [TEAM_A]: { todos: L2 } } });
    out["a closed set isn't revived when the list returns"] = await is(L1, L3);

    // The pending set stays open while part of it is missing.
    await save(L1, saved);
    answer = down;
    await put({ personal: { todos: L1 }, teams: { [TEAM_A]: { todos: L2 } } });
    await getForm({ personal: { todos: L1 } });
    const partial = await is(L1, L3);
    const c5 = await cursorNow();
    await getForm({ personal: { todos: L1 } });
    const repeated = (await is(L1, L3)) && (await pull(c5)).status === 200;
    await getForm({ personal: { todos: L1 }, teams: { [TEAM_A]: { todos: L2, rocks: LX } } });
    out["a GET reporting part of the pending set adds that part and leaves the rest open"] = partial;
    out["a repeated GET that changes nothing doesn't move the adapter's feed"] = repeated;
    out["a later GET reporting the rest adds it, and only it"] = (await is(L1, L2, L3)) && (await pull(c5)).status === 410;
    const c6 = await cursorNow();
    await getForm({ personal: { todos: L1 }, teams: { [TEAM_A]: { todos: L2 } } });
    out["once the pending set is in scope a GET changes nothing"] = (await is(L1, L2, L3)) && (await pull(c6)).status === 200;

    // An owner save naming what the scope already holds changes nothing.
    await save(L2, saved);
    const c4 = await cursorNow();
    await save(L2, saved);
    out["a save that changes no scope doesn't move the adapter's feed"] = (await is(L2, L3)) && (await pull(c4)).status === 200;

    await index.deleteAdapter("example");
    out["removing the adapter forgets the pending save"] = (await index.adapterScope("example")).length === 0;
  }

  // -- enable -----------------------------------------------------------------------------
  {
    let mints = 0;
    const counting: AppEnv = {
      ...on,
      ownerIndex: () =>
        new Proxy(h.env.ownerIndex(), {
          get(target, key) {
            if (key === "mintAdapterCredential") mints++;
            return Reflect.get(target, key);
          },
        }) as IndexBackend,
    };
    const old = await index.mintAdapterCredential("example");
    await index.commitAdapterCredential("example", old.pendingHash);

    let refusedAll = true;
    for (const state of ["enabling", "active", "paused", "removing"] as const) {
      await index.setAdapterState("example", { state, synced_fields: [] });
      seen.length = 0;
      mints = 0;
      const res = await call("/adapters/example/actions/enable", { method: "POST" }, counting);
      refusedAll &&= res.status === 409 && (await errorOf(res)) === "invalid_state" && seen.length === 0 && mints === 0;
    }
    out["enable outside off/error is invalid_state and mints nothing"] =
      refusedAll && (await index.adapterForCredential(old.token)) === "example";

    await index.setAdapterState("example", { state: "error", synced_fields: ["title"] });
    let failedAll = true;
    for (const fail of [
      () => new Response(JSON.stringify({ error: "token_refused" }), { status: 422 }),
      () => new Response("nope", { status: 500 }),
      () => {
        throw new Error("down");
      },
    ]) {
      answer = fail;
      seen.length = 0;
      const res = await call("/adapters/example/actions/enable", { method: "POST" });
      const sent = seen[0]?.headers["x-potem-adapter-token"] ?? "";
      failedAll &&=
        res.status !== 200 &&
        /^pad_/.test(sent) &&
        (await index.adapterForCredential(sent)) === null &&
        (await index.adapterForCredential(old.token)) === "example";
    }
    out["enable keeps the old credential when the adapter fails"] =
      failedAll && (await index.adapterStates()).find((s) => s.id === "example")?.state === "error";

    answer = () => new Response(null, { status: 204 });
    seen.length = 0;
    const ok = await call("/adapters/example/actions/enable", { method: "POST" });
    const sent = seen[0]?.headers["x-potem-adapter-token"] ?? "";
    const st = (await index.adapterStates()).find((s) => s.id === "example");
    out["enable commits the new credential on the adapter's 2xx and sets enabling"] =
      ok.status === 204 &&
      (await index.adapterForCredential(sent)) === "example" &&
      (await index.adapterForCredential(old.token)) === null &&
      st?.state === "enabling" &&
      st.synced_fields.join() === "title";
    out["enable's credential is not in the answer"] = (await ok.text()) === "" && !JSON.stringify([...ok.headers]).includes(sent);

    seen.length = 0;
    answer = () => Response.json({});
    await index.setAdapterState("example", { state: "paused", synced_fields: [] });
    await call("/adapters/example/actions/resume", { method: "POST" });
    out["only enable carries a credential"] = seen.length === 1 && !("x-potem-adapter-token" in seen[0].headers);

    // Two enables at once: the second finds the adapter already enabling.
    const stateOf = async () => (await index.adapterStates()).find((s) => s.id === "example");
    await index.setAdapterState("example", { state: "off", synced_fields: [] });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    answer = async () => {
      await gate;
      return Response.json({ ok: true });
    };
    seen.length = 0;
    mints = 0;
    const first = call("/adapters/example/actions/enable", { method: "POST" }, counting);
    // Let the first enable reach the adapter before the second starts.
    for (let i = 0; i < 200 && seen.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    const pending = call("/adapters/example/actions/enable", { method: "POST" }, counting);
    // Give the second enable time to reach the adapter too, if it were going to.
    await new Promise((r) => setTimeout(r, 50));
    release();
    const [firstRes, second] = await Promise.all([first, pending]);
    const committed = seen[0]?.headers["x-potem-adapter-token"] ?? "";
    out["two concurrent enables: one is 409 invalid_state and mints nothing"] =
      firstRes.status === 200 &&
      second.status === 409 &&
      (await errorOf(second)) === "invalid_state" &&
      mints === 1 &&
      seen.length === 1 &&
      (await index.adapterForCredential(committed)) === "example" &&
      (await stateOf())?.state === "enabling";

    // A failed enable puts the state back, so the owner can try again.
    let restored = true;
    for (const prior of ["off", "error"] as const) {
      await index.setAdapterState("example", { state: prior, synced_fields: ["due"] });
      answer = () => new Response(JSON.stringify({ error: "token_refused" }), { status: 422 });
      const failed = await call("/adapters/example/actions/enable", { method: "POST" });
      const after = await stateOf();
      restored &&= failed.status === 422 && after?.state === prior && after.synced_fields.join() === "due";
    }
    answer = () => Response.json({ ok: true });
    const retried = await call("/adapters/example/actions/enable", { method: "POST" });
    out["a failed enable restores off/error so enable can be retried"] =
      restored && retried.status === 200 && (await stateOf())?.state === "enabling";

    // A timed-out enable (the 10 s deadline, shortened): the old credential
    // stays, the state goes back, the call is aborted, and a retry works.
    const kept = seen.at(-1)?.headers["x-potem-adapter-token"] ?? "";
    await index.setAdapterState("example", { state: "error", synced_fields: [] });
    let aborted: AbortSignal | null = null;
    const hang: AdapterTransport = (_id, req) => {
      aborted = req.signal;
      return new Promise(() => undefined);
    };
    const owner = { kind: "owner" as const, props: undefined };
    const enableReq = () => new Request(`${API_ORIGIN}/api/v1/adapters/example/actions/enable`, { method: "POST" });
    const slow = await adapterAction(enableReq(), { ...on, adapterTransport: hang }, owner, "example", "enable", { timeoutMs: 20 });
    const afterTimeout = await stateOf();
    out["a timed-out enable leaves the old credential and allows a retry"] =
      slow.status === 503 &&
      (aborted as AbortSignal | null)?.aborted === true &&
      (await index.adapterForCredential(kept)) === "example" &&
      afterTimeout?.state === "error" &&
      (await adapterAction(enableReq(), on, owner, "example", "enable")).status === 200;

    // A failed enable restores the state only: synced_fields the adapter
    // reported meanwhile stay.
    await index.setAdapterState("example", { state: "error", synced_fields: ["due"] });
    answer = async () => {
      await index.setAdapterState("example", { state: "enabling", synced_fields: ["title"] });
      return new Response(JSON.stringify({ error: "token_refused" }), { status: 422 });
    };
    await call("/adapters/example/actions/enable", { method: "POST" });
    const reported = await stateOf();
    out["a failed enable restores only the state"] = reported?.state === "error" && reported.synced_fields.join() === "title";

    // An enable cut off after it began (a cancelled request, a restart): the
    // row stays enabling. Once the relay's deadline has passed with no
    // credential committed, the next enable starts from the state before it.
    const later = async (fn: () => Promise<boolean>) => {
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ENABLE_STALE_MS + 1_000 });
      try {
        return await fn();
      } finally {
        vi.useRealTimers();
      }
    };
    answer = () => Response.json({ ok: true });
    await index.setAdapterState("example", { state: "error", synced_fields: [] });
    const cut = await index.beginAdapterEnable("example");
    const tooSoon = await call("/adapters/example/actions/enable", { method: "POST" });
    out["an enable interrupted after begin is recoverable once the relay deadline has passed"] =
      cut.ok &&
      tooSoon.status === 409 &&
      (await later(async () => {
        const res = await call("/adapters/example/actions/enable", { method: "POST" });
        return res.status === 200 && (await stateOf())?.state === "enabling";
      }));

    // An enable that did commit its credential is a real enabling, however old.
    await index.setAdapterState("example", { state: "off", synced_fields: [] });
    const begun = await index.beginAdapterEnable("example");
    const fresh = await index.mintAdapterCredential("example");
    await index.commitAdapterCredential("example", fresh.pendingHash);
    out["an enabling row whose credential was committed is not treated as stale"] =
      begun.ok &&
      (await later(async () => {
        const res = await call("/adapters/example/actions/enable", { method: "POST" });
        return res.status === 409 && (await errorOf(res)) === "invalid_state";
      })) &&
      (await index.adapterForCredential(fresh.token)) === "example";

    // An enable taken over as stale can't commit afterwards: the takeover's credential stays.
    await index.setAdapterState("example", { state: "off", synced_fields: [] });
    const a = await index.beginAdapterEnable("example", ENABLE_STALE_MS);
    const aCred = await index.mintAdapterCredential("example");
    const takeover = await later(async () => {
      const b = await index.beginAdapterEnable("example", ENABLE_STALE_MS);
      if (!b.ok || !a.ok) return false;
      const bCred = await index.mintAdapterCredential("example");
      const bCommitted = await index.commitAdapterEnable("example", bCred.pendingHash, b.startedMs);
      const aCommitted = await index.commitAdapterEnable("example", aCred.pendingHash, a.startedMs);
      return (
        bCommitted &&
        !aCommitted &&
        (await index.adapterForCredential(bCred.token)) === "example" &&
        (await index.adapterForCredential(aCred.token)) === null
      );
    });
    out["a commit that arrives after a stale takeover writes nothing"] = takeover;

    // A committed enable, and any state the adapter reports after it, carries no enable in progress.
    await index.setAdapterState("example", { state: "off", synced_fields: [] });
    answer = () => Response.json({ ok: true });
    await call("/adapters/example/actions/enable", { method: "POST" });
    const afterCommit = await index.adapterEnableInProgress("example");
    await index.setAdapterState("example", { state: "error", synced_fields: [] });
    const c = await index.beginAdapterEnable("example");
    await index.setAdapterState("example", { state: "active", synced_fields: [] });
    out["a committed enable or a state leaving enabling clears the enable in progress"] =
      afterCommit === null && c.ok && (await index.adapterEnableInProgress("example")) === null;
  }

  // -- Transport failures and answers that aren't allowed -------------------------------------
  {
    answer = () => {
      throw new Error("down");
    };
    const failed = await call("/adapters/example/actions/test_token", { method: "POST" });
    const none = await call("/adapters/example/actions/test_token", { method: "POST" }, { ...on, adapterTransport: undefined });
    out["transport failure is 503 adapter_unavailable with Retry-After"] = [failed, none].every(
      (r) => r.status === 503 && r.headers.get("retry-after") === "30",
    ) && (await errorOf(failed)) === "adapter_unavailable" && (await errorOf(none)) === "adapter_unavailable";

    const bad: Array<[string, () => Response]> = [
      ["401", () => new Response(JSON.stringify({ error: "x" }), { status: 401, headers: { "www-authenticate": "Bearer" } })],
      ["302", () => new Response(null, { status: 302, headers: { location: "https://evil.example.com/" } })],
      ["Set-Cookie", () => new Response("{}", { status: 200, headers: { "set-cookie": "s=1", "content-type": "application/json" } })],
      ["1 MiB", () => new Response(JSON.stringify({ pad: "x".repeat(1024 * 1024) }), { status: 200 })],
      ["non-JSON", () => new Response("<html>", { status: 200, headers: { "x-upstream": "1" } })],
      ["500", () => new Response("{}", { status: 500 })],
    ];
    let all502 = true;
    for (const [label, make] of bad) {
      answer = make;
      const res = await call("/adapters/example/actions/test_token", { method: "POST" });
      const ok = res.status === 502 && (await errorOf(res)) === "adapter_bad_response" && ownHeadersOnly(res);
      if (!ok) out[`502 for an adapter ${label}`] = false;
      all502 &&= ok;
    }
    out["an adapter 401, 3xx, Set-Cookie or 1 MiB body becomes 502 with no upstream headers"] = all502;

    answer = () => new Response(JSON.stringify({ rev: 9 }), { status: 200, headers: { "x-upstream": "1", "content-type": "text/plain" } });
    const rebuilt = await call("/adapters/example/actions/test_token", { method: "POST" });
    out["an allowed answer is rebuilt with only the server's own headers"] =
      rebuilt.status === 200 && ownHeadersOnly(rebuilt) && rebuilt.headers.get("content-type") === "application/json" &&
      (await body(rebuilt))?.rev === 9;

    answer = () => new Response(JSON.stringify({ error: "invalid_state" }), { status: 409 });
    const conflict = await call("/adapters/example/actions/resume", { method: "POST" });
    out["an adapter's 409 is relayed"] = conflict.status === 409 && (await errorOf(conflict)) === "invalid_state";

    answer = () => new Response(JSON.stringify({ no: "schema" }), { status: 200 });
    const noSchema = await call("/adapters/example/settings");
    out["a GET settings answer without a readable schema is 502"] = noSchema.status === 502;

    // The 10 s timeout, shortened.
    let signal: AbortSignal | null = null;
    const never: AdapterTransport = (_id, req) => {
      signal = req.signal;
      return new Promise(() => undefined);
    };
    const timedOut = await callAdapter(never, "example", new Request("https://adapter.internal/settings"), 20);
    out["a transport that doesn't answer in time is 503 adapter_unavailable"] =
      timedOut.kind === "failed" && timedOut.response.status === 503 && timedOut.response.headers.get("retry-after") === "30";
    out["a timed-out call is aborted"] = (signal as AbortSignal | null)?.aborted === true;
  }

  // -- An owner switch makes the adapter forget ---------------------------------------------------
  {
    const seed = async () => {
      await index.addAdapterScope("example", [L1]);
      await index.setAdapterState("example", { state: "active", synced_fields: ["title"] });
      const c = await index.mintAdapterCredential("example");
      await index.commitAdapterCredential("example", c.pendingHash);
    };
    const gone = async () => (await index.adapterScope("example")).length === 0 && (await index.adapterStates()).length === 0;

    // No owner route reaches /forget: the relay's action list is closed. Checked
    // first, since the wipe ends the owner's own grant.
    seen.length = 0;
    answer = () => Response.json({ ok: true });
    const viaOwner = await call("/adapters/example/actions/forget", { method: "POST" });
    out["the owner can't reach forget through the actions"] = viaOwner.status === 404 && seen.length === 0;

    await seed();
    seen.length = 0;
    answer = () => new Response(null, { status: 204 });
    await wipeIdentityScopedState(on);
    out["an identity wipe tells the adapter to forget, through the relay"] =
      seen.length === 1 && seen[0].id === "example" && seen[0].method === "POST" && seen[0].url === "https://adapter.internal/forget";
    out["the forget request carries no owner token and nothing but the request id"] =
      Object.keys(seen[0]?.headers ?? {}).sort().join() === "x-potem-request-id" && !JSON.stringify(seen[0]?.headers).includes(ownerToken);
    out["an identity wipe still deletes the server's adapter rows"] = await gone();

    await seed();
    answer = () => {
      throw new Error("adapter down");
    };
    let threw = false;
    await wipeIdentityScopedState(on).catch(() => (threw = true));
    out["an unreachable adapter never fails the identity wipe"] = !threw && (await gone());

    await seed();
    answer = () => new Response("oops", { status: 500 });
    threw = false;
    await wipeIdentityScopedState(on).catch(() => (threw = true));
    out["a bad answer to forget never fails the identity wipe"] = !threw && (await gone());

    await seed();
    seen.length = 0;
    answer = () => Response.json({ ok: true });
    threw = false;
    await wipeIdentityScopedState({ ...on, ADAPTERS: "{not json" }).catch(() => (threw = true));
    out["an invalid ADAPTERS never fails the identity wipe, and nothing is forgotten"] = !threw && seen.length === 0 && (await gone());

    await seed();
    answer = () => new Promise<Response>(() => undefined);
    const t0 = Date.now();
    await wipeIdentityScopedState(on, { forgetTimeoutMs: 30 });
    out["an adapter that never answers forget holds the wipe only for the timeout"] = Date.now() - t0 < 2_000 && (await gone());

    await index.deleteAdapter("example");
  }

  // -- A forget that fails stays pending and blocks the owner ----------------------------------
  {
    await index.clearAdapterForgetPending("example");
    const seed = async () => {
      await index.addAdapterScope("example", [L1]);
      await index.setAdapterState("example", { state: "active", synced_fields: [] });
      const c = await index.mintAdapterCredential("example");
      await index.commitAdapterCredential("example", c.pendingHash);
    };
    const pending = async () => (await index.adapterForgetPending()).join();
    const isForget = (req: Request) => new URL(req.url).pathname === "/forget";
    const down = () => {
      throw new Error("adapter down");
    };
    const blockedBody = async (res: Response) => {
      const b = await body(res);
      return res.status === 409 && b?.error === "invalid_state" && b?.reason === "forget_pending";
    };

    await seed();
    answer = down;
    await wipeIdentityScopedState(on);
    out["a failed forget stays pending after the wipe"] = (await pending()) === "example" && (await index.adapterStates()).length === 0;
    const tok = (await owner.connect(`${API_ORIGIN}/api/v1`)).access_token;
    const attempts: Array<[string, string]> = [
      ["POST", "/adapters/example/actions/enable"],
      ["POST", "/adapters/example/actions/pause"],
      ["POST", "/adapters/example/actions/remove"],
      ["GET", "/adapters/example/settings"],
      ["PUT", "/adapters/example/settings"],
    ];
    const blockedWith = async () => {
      seen.length = 0;
      let all = true;
      for (const [method, path] of attempts) all &&= await blockedBody(await call(path, { method }, on, tok));
      // The only calls the adapter saw are the retried forgets.
      return all && seen.length === attempts.length && seen.every((x) => x.url === "https://adapter.internal/forget");
    };
    out["a forget that timed out or failed blocks enable, every action and both settings relays"] = await blockedWith();
    answer = () => Response.json({ error: "busy", retry: true }, { status: 409 });
    out["a forget the adapter answers 409 to blocks them too, and stays pending"] = (await blockedWith()) && (await pending()) === "example";
    const list = await call("/adapters", {}, on, tok);
    out["listing the adapters isn't blocked"] = list.status === 200;

    answer = (req) => (isForget(req) ? new Response(null, { status: 204 }) : Response.json({ ok: true }));
    await index.setAdapterState("example", { state: "off", synced_fields: [] });
    const enabled = await call("/adapters/example/actions/enable", { method: "POST" }, on, tok);
    out["a retried forget that succeeds clears the block, and enable works"] = enabled.status === 200 && (await pending()) === "";

    // The heartbeat, with no owner request.
    await index.markAdapterForgetPending(["example"]);
    seen.length = 0;
    const left = await retryPendingForgets(on);
    out["the heartbeat retry clears a pending forget with no owner request"] =
      left?.length === 0 && (await pending()) === "" && seen.length === 1 && isForget(new Request(seen[0].url));

    // The pending state can't be read: the owner's requests fail closed, the heartbeat doesn't crash.
    const unreadable: AppEnv = {
      ...on,
      ownerIndex: () =>
        new Proxy(index, {
          get: (t, k) =>
            k === "adapterForgetPending"
              ? () => Promise.reject(new Error("storage unavailable"))
              : (Reflect.get(t, k) as unknown),
        }) as IndexBackend,
    };
    answer = () => Response.json({ ok: true });
    seen.length = 0;
    const refusedEnable = await call("/adapters/example/actions/enable", { method: "POST" }, unreadable, tok);
    const refusedBody = await body(refusedEnable);
    out["enable is refused with 503 when the pending forget can't be read"] =
      refusedEnable.status === 503 && refusedBody?.error === "adapter_unavailable" && refusedBody?.retry === true && refusedEnable.headers.has("retry-after");
    const refusedSettings = await call("/adapters/example/settings", {}, unreadable, tok);
    out["the settings relay is refused the same way"] = refusedSettings.status === 503 && (await body(refusedSettings))?.error === "adapter_unavailable";
    out["nothing reached the adapter while the pending state was unreadable"] = seen.length === 0;
    let swallowed: string[] | null | undefined;
    let threw = false;
    try {
      swallowed = await retryPendingForgets(unreadable);
    } catch {
      threw = true;
    }
    out["the heartbeat retry reports an unreadable state as null and does not throw"] = !threw && swallowed === null;

    await index.markAdapterForgetPending(["example"]);
    const missing = await retryPendingForgets({ ...on, ADAPTERS: "" });
    out["an adapter missing from ADAPTERS keeps its pending forget"] = missing?.join() === "example" && (await pending()) === "example";
    await index.clearAdapterForgetPending("example");
    await index.deleteAdapter("example");
  }

  // -- Adapter credentials ------------------------------------------------------------------
  {
    const minted = await index.mintAdapterCredential("example");
    await index.commitAdapterCredential("example", minted.pendingHash);
    seen.length = 0;
    const routes: Array<[string, string]> = [
      ["GET", "/adapters"],
      ["GET", "/adapters/example/settings"],
      ["PUT", "/adapters/example/settings"],
      ["POST", "/adapters/example/actions/enable"],
      ["POST", "/adapters/example/actions/remove"],
    ];
    let forbidden = true;
    let publicRefused = true;
    for (const [method, path] of routes) {
      const req = () =>
        new Request(`${API_ORIGIN}/api/v1${path}`, { method, headers: { authorization: `Bearer ${minted.token}` } });
      const viaEntry = await h.adapterFetch(on, req());
      forbidden &&= viaEntry.status === 403 && (await errorOf(viaEntry)) === "adapter_forbidden";
      publicRefused &&= (await h.publicFetch(on, req())).status === 401;
    }
    out["adapter credential on these routes is 403 adapter_forbidden"] = forbidden && seen.length === 0;
    out["adapter credential on these routes through the public door is 401"] = publicRefused && seen.length === 0;
  }

  await index.deleteAdapter("example");
  return out;
}
