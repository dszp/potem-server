// The adapter's own report (GET|PUT /api/v1/adapter/self) and the owner's
// /sync/info adapter fields, run by both hosts with their own public front
// and adapter entry. Returns named facts.
import type { AdapterTransport, AppEnv } from "@potem/core/ports";
import { ownerIndex } from "@potem/core/owner-index";
import { oauthClient, stubMicrosoft } from "../test-node/_oauth-client";
import type { AdapterApiHarness } from "./_adapter-checks";

const API_ORIGIN = "https://mcp.test";
const EXAMPLE_ADAPTERS = JSON.stringify([
  { id: "example", name: "Example", icon: "star", link_pattern: "^https://app\\.example\\.com/" },
]);

export async function runAdapterSelfChecks(h: AdapterApiHarness): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  stubMicrosoft("test-owner@example.com");
  const seen: Request[] = [];
  let answer: () => Response | Promise<Response> = () => Response.json({ ok: true });
  const transport: AdapterTransport = async (_id, req) => {
    seen.push(req);
    return answer();
  };
  const on: AppEnv = { ...h.env, ADAPTERS: EXAMPLE_ADAPTERS, adapterTransport: transport };
  const index = ownerIndex(h.env);
  await index.deleteAdapter("example");

  // Lists: one in scope, one outside it.
  await index.upsertList({ id: "SL1", displayName: "Self scope" } as never);
  await index.upsertList({ id: "SL2", displayName: "Self outside" } as never);
  const task = (id: string) => ({ id, title: `self ${id}`, status: "notStarted", lastModifiedDateTime: "2026-11-24T10:00:00Z" }) as never;
  const link = (id: string, externalId: string) =>
    ({ id, webUrl: `https://app.example.com/${id}`, displayName: id, applicationName: "Example", externalId }) as never;
  for (const [t, list, ext] of [
    ["ST1", "SL1", "example:1"], // a look-alike: marked, in scope, owned by nobody
    ["ST2", "SL1", "example:2"], // owned below
    ["ST3", "SL2", "example:3"], // marked but outside scope
    ["ST4", "SL1", "other_one:4"], // another adapter's prefix
    ["ST5", "SL1", "examplex:5"], // a longer id that starts the same
    ["ST6", "SL1", "example:6\nx"], // not a mark: the tail holds a newline
  ] as const) {
    await index.upsertTask(task(t), list);
    await index.upsertLinkedResource(t, list, link(`K${t}`, ext));
  }
  const feed = await index.syncChanges({ scope: "all" });
  if (!feed.ok) throw new Error("feed");
  const sidOf = (kind: string, pick: (d: Record<string, unknown>) => boolean) =>
    feed.page.changes.find((c) => c.kind === kind && "data" in c && pick(c.data as unknown as Record<string, unknown>))!.id;
  const L1 = sidOf("list", (d) => d.name === "Self scope");
  const T2 = sidOf("task", (d) => d.title === "self ST2");
  await index.addAdapterScope("example", [L1]);
  await index.claimTaskSource(T2, "example", "2", "ST2");

  const minted = await index.mintAdapterCredential("example");
  await index.commitAdapterCredential("example", minted.pendingHash);
  const asAdapter = (path: string, init: RequestInit = {}, token = minted.token, e: AppEnv = on) => {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    return h.adapterFetch(e, new Request(`${API_ORIGIN}/api/v1${path}`, { ...init, headers }));
  };
  const putSelf = (body: unknown, token = minted.token) =>
    asAdapter("/adapter/self", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, token);
  const owner = oauthClient((r) => h.publicFetch(on, r));
  const { access_token: ownerToken } = await owner.connect(`${API_ORIGIN}/api/v1`);
  const asOwner = (path: string, init: RequestInit = {}, e: AppEnv = on) => {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${ownerToken}`);
    return h.publicFetch(e, new Request(`${API_ORIGIN}/api/v1${path}`, { ...init, headers }));
  };
  const stateOf = async () => (await index.adapterStates()).find((s) => s.id === "example");

  // -- The route is the adapter's only ----------------------------------------------
  {
    const get = await asOwner("/adapter/self");
    const put = await asOwner("/adapter/self", { method: "PUT", headers: { "content-type": "application/json" }, body: '{"state":"active","synced_fields":[]}' });
    out["self route is unreachable for owner callers"] = get.status === 404 && put.status === 404 && (await stateOf()) === undefined;
  }

  // -- GET self ---------------------------------------------------------------------
  {
    await index.setAdapterState("example", { state: "active", synced_fields: ["title", "due"] });
    const res = await asAdapter("/adapter/self");
    const body = (await res.json()) as Record<string, unknown>;
    const page = (await (await asAdapter("/sync/changes")).json()) as { backfill: { remaining: number; failing: number } };
    const info = (await (await asOwner("/sync/info")).json()) as { capabilities: { sub_resources: boolean } };
    out["GET self reports sub_resources, backfill and look_alike"] =
      res.status === 200 &&
      JSON.stringify(Object.keys(body).sort()) ===
        JSON.stringify(["backfill_failing", "backfill_remaining", "look_alike", "state", "sub_resources", "synced_fields"]) &&
      body.state === "active" &&
      JSON.stringify(body.synced_fields) === JSON.stringify(["title", "due"]) &&
      body.sub_resources === info.capabilities.sub_resources &&
      body.backfill_remaining === page.backfill.remaining &&
      (body.backfill_remaining as number) > 0 &&
      body.backfill_failing === 0 &&
      page.backfill.failing === 0 &&
      body.look_alike === 1;
  }

  // -- PUT self -----------------------------------------------------------------------
  {
    const statuses = [
      (await putSelf({ state: "bogus", synced_fields: [] })).status,
      (await putSelf({ state: "active", synced_fields: ["color"] })).status,
      (await putSelf({ state: "active", synced_fields: ["title", "title"] })).status,
      (await putSelf({ state: "active" })).status,
      (await putSelf({ state: "active", synced_fields: [], extra: 1 })).status,
      (await putSelf({ state: "active", synced_fields: [], removed: "yes" })).status,
      (await putSelf("active")).status,
      (await putSelf({ state: "enabling", synced_fields: [] })).status,
    ];
    const st = await stateOf();
    out["self route rejects an unknown state or field"] =
      statuses.every((s) => s === 400) && st?.state === "active" && st.synced_fields.join() === "title,due";

    const ok = await putSelf({ state: "paused", synced_fields: ["status", "body"] });
    const after = await stateOf();
    out["PUT self stores the state and synced_fields"] =
      ok.status === 204 && after?.state === "paused" && after.synced_fields.join() === "status,body" && after.problem === null;

    const badProblems = [
      (await putSelf({ state: "active", synced_fields: [], problem: "Has Spaces" })).status,
      (await putSelf({ state: "active", synced_fields: [], problem: 5 })).status,
      (await putSelf({ state: "active", synced_fields: [], problem: "" })).status,
      (await putSelf({ state: "active", synced_fields: [], problem: "x".repeat(41) })).status,
    ];
    out["self route rejects a problem that isn't a short code"] = badProblems.every((s) => s === 400) && (await stateOf())?.state === "paused";
    const withProblem = await putSelf({ state: "active", synced_fields: [], problem: "token_refused" });
    const stored = await stateOf();
    const cleared = await putSelf({ state: "active", synced_fields: [] });
    out["PUT self stores a problem, and a report without one clears it"] =
      withProblem.status === 204 && stored?.problem === "token_refused" && cleared.status === 204 && (await stateOf())?.problem === null;
  }

  // -- Out of enabling ------------------------------------------------------------------
  {
    await index.setAdapterState("example", { state: "off", synced_fields: [] });
    answer = () => Response.json({ ok: true });
    seen.length = 0;
    const enabled = await asOwner("/adapters/example/actions/enable", { method: "POST" });
    const token = seen[0]?.headers.get("x-potem-adapter-token") ?? "";
    const reported = await putSelf({ state: "active", synced_fields: ["title"] }, token);
    out["adapter self-report moves a committed enable out of enabling"] =
      enabled.status === 200 &&
      reported.status === 204 &&
      (await stateOf())?.state === "active" &&
      (await index.adapterEnableInProgress("example")) === null;

    // A report that arrives while an enable waits on the adapter is refused, and the enable commits.
    await index.setAdapterState("example", { state: "off", synced_fields: [] });
    let during: Response | undefined;
    answer = async () => {
      // The credential the adapter holds from the enable above.
      during = await putSelf({ state: "active", synced_fields: [] }, token);
      return Response.json({ ok: true });
    };
    seen.length = 0;
    const enabledAgain = await asOwner("/adapters/example/actions/enable", { method: "POST" });
    const fresh = seen[0]?.headers.get("x-potem-adapter-token") ?? "";
    answer = () => Response.json({ ok: true });
    out["a self-report during an uncommitted enable is refused and the enable still commits"] =
      during?.status === 409 &&
      ((await during.json()) as { error?: string; state?: string }).state === "enabling" &&
      enabledAgain.status === 200 &&
      (await index.adapterForCredential(fresh)) === "example";

    // The owner's way out of enabling: pause and remove reach the adapter whatever the state.
    await index.setAdapterState("example", { state: "enabling", synced_fields: [] });
    seen.length = 0;
    const paused = await asOwner("/adapters/example/actions/pause", { method: "POST" });
    const removed = await asOwner("/adapters/example/actions/remove", { method: "POST", headers: { "content-type": "application/json" }, body: '{"confirm":"Example"}' });
    out["pause and remove are forwarded while enabling"] =
      paused.status === 200 && removed.status === 200 && seen.map((r) => new URL(r.url).pathname).join() === "/actions/pause,/actions/remove";

    // Restore a credential the remaining checks can use.
    const again = await index.mintAdapterCredential("example");
    await index.commitAdapterCredential("example", again.pendingHash);
    minted.token = again.token;
  }

  // -- /sync/info ------------------------------------------------------------------------
  {
    await index.setAdapterState("example", { state: "active", synced_fields: ["title"] });
    const info = (await (await asOwner("/sync/info")).json()) as { capabilities: { adapters?: boolean }; adapters?: unknown };
    out["sync/info lists adapters and capabilities.adapters"] =
      info.capabilities.adapters === true &&
      JSON.stringify(info.adapters) ===
        JSON.stringify([{ id: "example", name: "Example", icon: "star", state: "active", synced_fields: ["title"], problem: null }]);
    await putSelf({ state: "active", synced_fields: ["title"], problem: "token_expired" });
    const withProblem = (await (await asOwner("/sync/info")).json()) as { adapters: { problem: unknown }[] };
    const listed = (await (await asOwner("/adapters")).json()) as { problem: unknown }[];
    out["sync/info and GET /adapters carry the adapter's problem"] = withProblem.adapters[0]?.problem === "token_expired" && listed[0]?.problem === "token_expired";
    // A state the server sets itself (here, as revoke would) clears the problem.
    await index.setAdapterState("example", { state: "error", synced_fields: ["title"] });
    out["a state the server sets clears the problem"] = (await stateOf())?.problem === null;
    await index.setAdapterState("example", { state: "active", synced_fields: ["title"] });
    for (const [label, e] of [["empty", { ...on, ADAPTERS: "" }], ["invalid", { ...on, ADAPTERS: "not json" }]] as const) {
      const res = await asOwner("/sync/info", {}, e);
      const off = (await res.json()) as { capabilities: { adapters?: boolean }; adapters?: unknown };
      out[`capabilities.adapters is false when ADAPTERS is ${label}`] =
        res.status === 200 && off.capabilities.adapters === false && JSON.stringify(off.adapters) === "[]";
    }
  }

  // -- removed: true ------------------------------------------------------------------------
  {
    await index.rememberAdapterListRefPaths("example", ["personal.todos"]);
    const wrongState = await putSelf({ state: "active", synced_fields: [], removed: true });
    out["removed: true with a state other than off is 400"] =
      wrongState.status === 400 && (await index.adapterScope("example")).length === 1;

    const done = await putSelf({ state: "off", synced_fields: [], removed: true });
    out["self removed:true deletes the adapter's scope, sources and list_refs"] =
      done.status === 204 &&
      (await index.adapterScope("example")).length === 0 &&
      (await index.taskSource(T2)) === null &&
      (await index.adapterListRefPaths("example")) === null &&
      (await index.adapterForCredential(minted.token)) === null &&
      (await stateOf()) === undefined;
  }

  // -- remove when the adapter can't answer ----------------------------------------------
  {
    const seed = async () => {
      await index.addAdapterScope("example", [L1]);
      await index.claimTaskSource(T2, "example", "2", "ST2");
      await index.rememberAdapterListRefPaths("example", ["personal.todos"]);
      await index.setAdapterState("example", { state: "active", synced_fields: ["title"] });
      const c = await index.mintAdapterCredential("example");
      await index.commitAdapterCredential("example", c.pendingHash);
      return c.token;
    };
    const intact = async (token: string) =>
      (await index.adapterScope("example")).length === 1 &&
      (await index.taskSource(T2)) !== null &&
      (await index.adapterListRefPaths("example")) !== null &&
      (await index.adapterForCredential(token)) === "example";
    const cleared = async (token: string) => {
      const all = await index.syncChanges({ scope: "all" });
      const stillThere =
        all.ok &&
        all.page.changes.some((c) => c.id === T2 && !c.deleted) &&
        all.page.changes.some((c) => c.id === L1 && !c.deleted);
      return (
        stillThere &&
        (await index.adapterScope("example")).length === 0 &&
        (await index.taskSource(T2)) === null &&
        (await index.adapterListRefPaths("example")) === null &&
        (await index.adapterForCredential(token)) === null
      );
    };
    const remove = (body?: unknown) =>
      asOwner("/adapters/example/actions/remove", {
        method: "POST",
        ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      });

    let token = await seed();
    const unreachable = () => {
      throw new Error("unreachable");
    };
    answer = unreachable;
    // A plain confirm is only ever forwarded: the adapter's unreachable
    // answer is the owner's answer, with no server-only fallback.
    const statuses = [
      (await remove()).status,
      (await remove({ confirm: "Example" })).status,
      (await remove({ confirm: "Other" })).status,
    ];
    out["remove with the adapter unreachable never falls back to a server-only removal"] =
      statuses.every((s) => s === 503) && (await intact(token));
    answer = () => new Response("oops", { status: 500 });
    const badAnswer = await remove({ confirm: "Example" });
    out["remove with a bad adapter answer is 502 and changes nothing"] = badAnswer.status === 502 && (await intact(token));
    answer = unreachable;

    // server_only: the server's own removal, never forwarded, name required.
    seen.length = 0;
    const refused = [
      await remove({ server_only: true }),
      await remove({ confirm: "Other", server_only: true }),
      await remove({ confirm: "example", server_only: true }),
    ];
    out["server_only without the typed name is 422 confirmation_mismatch and changes nothing"] =
      (await Promise.all(refused.map(async (r) => r.status === 422 && ((await r.json()) as { error?: string }).error === "confirmation_mismatch"))).every(Boolean) &&
      (await intact(token));
    const gone = await remove({ confirm: "Example", server_only: true });
    const goneBody = (await gone.json()) as { removed?: string };
    out["server_only with the typed name clears scope, sources and credential"] =
      gone.status === 200 && goneBody.removed === "server_only" && (await cleared(token));
    out["server_only is never forwarded to the adapter"] = seen.length === 0;

    // server_only must be a boolean: anything else is refused, and false is the same as absent.
    token = await seed();
    seen.length = 0;
    const notBoolean = [
      await remove({ confirm: "Example", server_only: "true" }),
      await remove({ confirm: "Example", server_only: 1 }),
      await remove({ confirm: "Example", server_only: null }),
      await remove({ confirm: "Example", server_only: [true] }),
    ];
    out["server_only that isn't a boolean is 422 invalid_request, changes nothing and isn't forwarded"] =
      (await Promise.all(notBoolean.map(async (r) => r.status === 422 && ((await r.json()) as { error?: string }).error === "invalid_request"))).every(Boolean) &&
      (await intact(token)) &&
      seen.length === 0;
    answer = () => Response.json({ ok: true });
    const falsy = await remove({ confirm: "Example", server_only: false });
    out["server_only false is forwarded like an absent one"] = falsy.status === 200 && seen.length === 1 && (await intact(token));
    answer = unreachable;

    token = await seed();
    seen.length = 0;
    answer = () => Response.json({ ok: true });
    const answered: number[] = [];
    for (const a of [() => Response.json({ ok: true }), () => Response.json({ error: "busy" }, { status: 409 })]) {
      answer = a;
      answered.push((await remove({ confirm: "Example" })).status);
    }
    out["remove with the adapter answering relays its answer and keeps the server's rows"] =
      answered.join() === "200,409" && (await intact(token));
    out["a plain confirm reaches the adapter with its body"] = seen.length === 2 && (await seen[0].clone().text()) === '{"confirm":"Example"}';
    answer = () => Response.json({ ok: true });

    // A server-only removal that lands while an enable waits on the adapter.
    await seed();
    await index.setAdapterState("example", { state: "off", synced_fields: [] });
    let removal: Response | undefined;
    answer = async () => {
      removal = await remove({ confirm: "Example", server_only: true });
      return Response.json({ ok: true });
    };
    seen.length = 0;
    const raced = await asOwner("/adapters/example/actions/enable", { method: "POST" });
    const rowAfter = await stateOf();
    answer = () => Response.json({ ok: true });
    const next = await asOwner("/adapters/example/actions/enable", { method: "POST" });
    out["a server-only removal during an enable leaves no row the next enable trips on"] =
      removal?.status === 200 && raced.status === 409 && rowAfter === undefined && next.status === 200;
  }

  return out;
}
