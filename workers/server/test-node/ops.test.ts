// Unit tests for packages/core/ops called directly, the way the sync mutations
// endpoint will call them: Graph IDs in, typed results out, no MCP envelope.
// The MCP-facing behavior is pinned by write-tools.test.ts; these cover the
// op contract and the paths those snapshots don't reach.
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { openDatabase } from "../src/hosts/node/sqlite-db";
import { buildNodeEnv } from "../src/hosts/node/env";
import { GraphClient } from "@potem/core/graph/client";
import { SubstrateClient } from "@potem/core/graph/substrate-client";
import { LinkRulesConfigSchema } from "@potem/core/config/schemas";
import { storeLinkRules } from "@potem/core/config/loader";
import { opsContext, type OpsContext } from "@potem/core/ops/context";
import { WriteLease } from "@potem/core/ops/write-lease";
import { computeOrder } from "@potem/core/ops/position";
import { err, ok } from "@potem/core/ops/result";
import { createTask, moveTask, updateTask } from "@potem/core/ops/tasks";
import { createList } from "@potem/core/ops/lists";
import { createStep } from "@potem/core/ops/steps";
import { reorderMyDayTask, todayInTimeZone } from "@potem/core/ops/my-day";
import { syncExecutor } from "@potem/core/sync/executor";
import { normalizeOrder } from "@potem/core/util/order-format";

const G = "https://graph.microsoft.com/v1.0/me/todo/lists";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const task = (id: string, extra: object = {}) => ({ id, title: `title ${id}`, status: "notStarted", ...extra });

type Route = (method: string, url: string, body: unknown) => Response | Promise<Response> | undefined;

function setup(opts: { vars?: Record<string, string>; routes: Route[] }) {
  const { env, core } = buildNodeEnv(openDatabase(":memory:"), {
    TIMEZONE: "UTC",
    MS_TENANT_ID: "t",
    MS_CLIENT_ID: "c",
    MS_CLIENT_SECRET: "s",
    OWNER_EMAIL: "o@example.com",
    ...opts.vars,
  });
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url}`);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      for (const r of opts.routes) {
        const res = await r(method, url, body);
        if (res) return res;
      }
      return json({ error: { code: "Unscripted" } }, 418);
    }),
  );
  const ctx = (): OpsContext =>
    opsContext({
      env,
      graph: new GraphClient({ getAccessToken: async () => "t", forceRefresh: async () => "t" }),
      index: env.ownerIndex(),
      substrate: async () => new SubstrateClient({ getSubstrateAccessToken: async () => "s", forceSubstrateRefresh: async () => "s" }, null),
      accessToken: async () => "t",
      source: "graph",
    });
  return { env, core, calls, ctx };
}

const on = (method: string, url: string, res: (body: unknown) => Response | Promise<Response>): Route => (m, u, b) =>
  m === method && u === url ? res(b) : undefined;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ops share one write queue", () => {
  it("a second writer's Graph calls wait for the first writer to finish", async () => {
    let releaseCreate!: () => void;
    const createHeld = new Promise<void>((r) => (releaseCreate = r));
    const h = setup({
      routes: [
        on("POST", `${G}/L1/tasks`, async () => {
          await createHeld;
          return json(task("T1"), 201);
        }),
        on("POST", G, () => json({ id: "L2", displayName: "New" }, 201)),
      ],
    });
    const first = createTask(h.ctx(), { list_id: "L1", title: "x" });
    await vi.waitFor(() => expect(h.calls).toEqual([`POST ${G}/L1/tasks`]));
    const second = createList(h.ctx(), { display_name: "New" });
    await new Promise((r) => setTimeout(r, 50));
    expect(h.calls).toEqual([`POST ${G}/L1/tasks`]);
    releaseCreate();
    expect((await first).ok).toBe(true);
    expect(await second).toEqual(ok({ list: { id: "L2", displayName: "New" } }));
    expect(h.calls).toEqual([`POST ${G}/L1/tasks`, `POST ${G}`]);
  });

  it("an op inside a caller-held lease runs without waiting on itself", async () => {
    const h = setup({ routes: [on("POST", G, () => json({ id: "L2", displayName: "New" }, 201))] });
    const lease = new WriteLease(h.env.ownerIndex(), { waitMs: 200 });
    // A sync batch holds the lease around its mutations.
    const r = await lease.hold((writes) => createList({ ...h.ctx(), writes }, { display_name: "New" }));
    expect(r.ok).toBe(true);
  });
});

describe("task ops", () => {
  it("createTask applies a matching link rule and reports it", async () => {
    const h = setup({
      routes: [
        on("POST", `${G}/L1/tasks`, (b) => json(task("T1", b as object), 201)),
        on("POST", `${G}/L1/tasks/T1/linkedResources`, (b) => json({ id: "k1", ...(b as object) }, 201)),
      ],
    });
    await storeLinkRules(
      h.env,
      LinkRulesConfigSchema.parse({ rules: [{ id: "tix", pattern: "TIX-(\\d+)", url_template: "https://tix.example/$1" }] }),
    );
    const r = await createTask(h.ctx(), { list_id: "L1", title: "Fix TIX-42" });
    expect(r.ok && r.value.link_rules.created.map((m) => m.url)).toEqual(["https://tix.example/42"]);
    expect(h.core.query({} as never).rows.map((t) => t.task_id)).toEqual(["T1"]);
  });

  it("updateTask leaves link_rules out unless title or body changed", async () => {
    const h = setup({ routes: [on("PATCH", `${G}/L1/tasks/T1`, (b) => json(task("T1", b as object)))] });
    const r = await updateTask(h.ctx(), { list_id: "L1", task_id: "T1", importance: "high" });
    expect(r.ok).toBe(true);
    expect(r.ok && "link_rules" in r.value).toBe(false);
  });

  it("updateTask reports an applied PATCH even when the link-rule re-fetch fails", async () => {
    const h = setup({
      routes: [
        on("PATCH", `${G}/L1/tasks/T1`, (b) => json(task("T1", b as object))),
        on("GET", `${G}/L1/tasks/T1?%24expand=linkedResources`, () => json({ error: { code: "ErrorItemNotFound" } }, 404)),
      ],
    });
    const r = await updateTask(h.ctx(), { list_id: "L1", task_id: "T1", title: "renamed" });
    // Not task_not_found: the write committed, so a retry must not be invited.
    expect(r).toMatchObject(ok({ task: { title: "renamed" }, link_rules: { created: [], error: expect.stringContaining("404") } }));
    expect(h.core.query({} as never).rows.map((t) => t.title)).toEqual(["renamed"]);
  });

  it("moveTask reports an orphaned copy when the abort cleanup fails", async () => {
    const h = setup({
      routes: [
        on("GET", `${G}/L1/tasks/T1?%24expand=checklistItems%2ClinkedResources%2Cattachments`, () =>
          json(task("T1", { checklistItems: [{ id: "c1", displayName: "step" }] })),
        ),
        on("POST", `${G}/L2/tasks`, () => json(task("T2"), 201)),
        on("POST", `${G}/L2/tasks/T2/checklistItems`, () => json({ error: { code: "x" } }, 400)),
        on("DELETE", `${G}/L2/tasks/T2`, () => json({ error: { code: "busy" } }, 503)),
      ],
    });
    const r = await moveTask(h.ctx(), { task_id: "T1", from_list_id: "L1", to_list_id: "L2" });
    expect(r).toMatchObject(
      ok({ status: "aborted", error: "checklist_copy_failed", task_id: "T1", cleanup_succeeded: false, orphan_task_id: "T2", checklist_copied: 0 }),
    );
    // The source was never deleted.
    expect(h.calls).not.toContain(`DELETE ${G}/L1/tasks/T1`);
  });

  it("moveTask refuses to drop a reference attachment it can't copy", async () => {
    const h = setup({
      routes: [
        on("GET", `${G}/L1/tasks/T1?%24expand=checklistItems%2ClinkedResources%2Cattachments`, () => json(task("T1", { hasAttachments: true }))),
        on("POST", `${G}/L2/tasks`, () => json(task("T2"), 201)),
        on("GET", `${G}/L1/tasks/T1/attachments`, () =>
          json({ value: [{ "@odata.type": "#microsoft.graph.taskReferenceAttachment", id: "a1", name: "doc" }] }),
        ),
        on("DELETE", `${G}/L2/tasks/T2`, () => new Response(null, { status: 204 })),
      ],
    });
    const r = await moveTask(h.ctx(), { task_id: "T1", from_list_id: "L1", to_list_id: "L2" });
    expect(r).toMatchObject(ok({ status: "aborted", error: "reference_attachment_not_copyable", attachment_id: "a1", cleanup_succeeded: true }));
    expect(r.ok && "orphan_task_id" in r.value).toBe(false);
  });
});

describe("createStep", () => {
  it("writes the step through with the cache off too, and flags the task", async () => {
    const h = setup({
      vars: { ENABLE_CHECKLIST_CACHE: "false" },
      routes: [on("POST", `${G}/L1/tasks/T1/checklistItems`, (b) => json({ id: "c1", ...(b as object) }, 201))],
    });
    h.core.upsertTask(task("T1") as never, "L1");
    const r = await createStep(h.ctx(), { list_id: "L1", task_id: "T1", display_name: "step" });
    expect(r).toEqual(ok({ list_id: "L1", task_id: "T1", item: { id: "c1", displayName: "step" } }));
    // The sync API addresses a step by the sid its mirror row gets.
    expect(h.core.getChecklistItems("T1").map((i) => i.item_id)).toEqual(["c1"]);
    expect(h.core.query({} as never).rows[0]).toMatchObject({ has_checklist: 1 });
  });
});

// To Do's "Show tasks due today in My Day" puts open tasks due today into My
// Day without committing them; dragging one stores only CommittedOrder (seen
// live on a test account, 2026-11-28). myday.reorder accepts them, as mover and
// as reference, and neighbors include them so the order is right whether or not
// a client shows them.
describe("reorderMyDayTask with tasks due today", () => {
  const today = todayInTimeZone("UTC");
  const due = (d: string) => ({ dueDateTime: { dateTime: `${d}T00:00:00.0000000`, timeZone: "UTC" } });
  const at = (hh: string) => `${today}T${hh}:00:00.000Z`;

  function seeded() {
    const patches: unknown[] = [];
    const h = setup({
      routes: [
        (m, u, b) => {
          if (m !== "PATCH" || new URL(u).hostname !== "substrate.office.com") return undefined;
          patches.push(b);
          return json({ Id: "x", ...(b as object) });
        },
      ],
    });
    const seed = (id: string, extra: object, my: { committed_day?: string | null; committed_order?: string | null; postponed_day?: string | null }) => {
      h.core.upsertTask(task(id, extra) as never, "L1");
      h.core.updateMyDayFields(id, { committed_day: null, committed_order: null, postponed_day: null, ...my });
    };
    seed("C1", {}, { committed_day: today, committed_order: at("10") });
    seed("C2", {}, { committed_day: today, committed_order: at("08") });
    seed("D1", due(today), { committed_order: at("09") });
    seed("D2", due(today), {});
    seed("P", due(today), { postponed_day: today });
    seed("X", { ...due(today), status: "completed" }, {});
    seed("F", due("2099-01-01"), {});
    return { h, patches };
  }

  it("moves an uncommitted task due today, writing only CommittedOrder", async () => {
    const { h, patches } = seeded();
    const r = await reorderMyDayTask(h.ctx(), { list_id: "L1", task_id: "D2", position: { kind: "after", reference_id: "C1" } });
    expect(r).toMatchObject({ ok: true, value: { committed_order: `${today}T09:30:00.0000000Z` } });
    expect(patches).toEqual([{ CommittedOrder: `${today}T09:30:00Z` }]);
    expect(h.core.getMyDayFields("D2")).toEqual({ committed_day: null, committed_order: `${today}T09:30:00.0000000Z` });
  });

  it("anchors on an uncommitted task due today", async () => {
    const { h, patches } = seeded();
    const r = await reorderMyDayTask(h.ctx(), { list_id: "L1", task_id: "C2", position: { kind: "before", reference_id: "D1" } });
    expect(r.ok).toBe(true);
    expect(patches).toEqual([{ CommittedOrder: `${today}T09:30:00Z` }]);
  });

  it("still refuses a task postponed today, a completed one, and one due another day", async () => {
    const { h, patches } = seeded();
    for (const id of ["P", "X", "F"]) {
      const r = await reorderMyDayTask(h.ctx(), { list_id: "L1", task_id: id, position: { kind: "top" } });
      expect(r, id).toMatchObject({ ok: false, reason: "task_not_on_my_day" });
    }
    const ref = await reorderMyDayTask(h.ctx(), { list_id: "L1", task_id: "C1", position: { kind: "after", reference_id: "P" } });
    expect(ref).toMatchObject({ ok: false, reason: "reference_not_on_my_day" });
    expect(patches).toEqual([]);
  });

  it("counts due-today tasks only for today, not for another date", async () => {
    const { h } = seeded();
    h.core.upsertTask(task("T2", due("2099-01-01")) as never, "L1");
    const r = await reorderMyDayTask(h.ctx(), { list_id: "L1", task_id: "T2", date: "2099-01-01", position: { kind: "top" } });
    expect(r).toMatchObject({ ok: false, reason: "task_not_on_my_day" });
  });
});

// To Do stores CommittedOrder to whole seconds (seen live on a test account,
// 2026-11-28: every echoed and scanned value ends ":SSZ"). A move between
// neighbors one second apart, or tied, has no value left, so the op re-spaces
// the side of the move that needs fewer writes, keeping the order the server
// shows (committed_order, then order_datetime, then task_id, all descending).
describe("reorderMyDayTask at To Do's one-second precision", () => {
  const today = todayInTimeZone("UTC");
  const sec = (s: number) => `${today}T05:58:${String(s).padStart(2, "0")}Z`;

  function seeded(rows: Array<[id: string, second: number]>) {
    const patches: Array<[string, unknown]> = [];
    const h = setup({
      routes: [
        (m, u, b) => {
          if (m !== "PATCH" || new URL(u).hostname !== "substrate.office.com") return undefined;
          const id = decodeURIComponent(new URL(u).pathname.split("/").pop() ?? "");
          patches.push([id, b]);
          return json({ Id: id, ...(b as object) });
        },
      ],
    });
    // order_datetime falls with the seed index, so tied rows keep seed order.
    rows.forEach(([id, s], i) => {
      h.core.upsertTask(task(id) as never, "L1");
      h.core.updateMyDayFields(id, {
        committed_day: today,
        committed_order: sec(s),
        postponed_day: null,
        order_datetime: new Date(Date.UTC(2026, 0, 1) - i * 1000).toISOString(),
      });
    });
    const order = () => h.core.queryMyDayForDate(today).rows.map((r) => r.task_id);
    return { h, patches, order };
  }

  // The case seen on the test account: A at :50, then B, C, D and the mover M tied at :49.
  const tied: Array<[string, number]> = [["A", 50], ["B", 49], ["C", 49], ["D", 49], ["M", 49], ["E", 39]];

  it("re-spaces upward when that side needs fewer writes", async () => {
    const { h, patches, order } = seeded(tied);
    const r = await reorderMyDayTask(h.ctx(), { list_id: "L1", task_id: "M", position: { kind: "after", reference_id: "A" } });
    expect(r).toMatchObject({ ok: true, value: { committed_order: normalizeOrder(sec(50)) } });
    expect(patches).toEqual([["A", { CommittedOrder: sec(51) }], ["M", { CommittedOrder: sec(50) }]]);
    expect(order()).toEqual(["A", "M", "B", "C", "D", "E"]);
  });

  it("re-spaces downward when that side needs fewer writes", async () => {
    const { h, patches, order } = seeded(tied);
    const r = await reorderMyDayTask(h.ctx(), { list_id: "L1", task_id: "E", position: { kind: "after", reference_id: "C" } });
    expect(r.ok).toBe(true);
    expect(patches).toEqual([
      ["M", { CommittedOrder: sec(46) }],
      ["D", { CommittedOrder: sec(47) }],
      ["E", { CommittedOrder: sec(48) }],
    ]);
    expect(order()).toEqual(["A", "B", "C", "E", "D", "M"]);
  });

  it("places 'before' directly above a tied reference, not above its whole tie", async () => {
    const { h, patches, order } = seeded(tied);
    const r = await reorderMyDayTask(h.ctx(), { list_id: "L1", task_id: "E", position: { kind: "before", reference_id: "C" } });
    expect(r.ok).toBe(true);
    expect(patches).toEqual([
      ["A", { CommittedOrder: sec(52) }],
      ["B", { CommittedOrder: sec(51) }],
      ["E", { CommittedOrder: sec(50) }],
    ]);
    expect(order()).toEqual(["A", "B", "E", "C", "D", "M"]);
  });

  it("writes a whole-second midpoint when there is room", async () => {
    const { h, patches } = seeded([["X", 13], ["Y", 10], ["M", 1]]);
    const r = await reorderMyDayTask(h.ctx(), { list_id: "L1", task_id: "M", position: { kind: "after", reference_id: "X" } });
    expect(r).toMatchObject({ ok: true, value: { committed_order: normalizeOrder(sec(11)) } });
    expect(patches).toEqual([["M", { CommittedOrder: sec(11) }]]);
  });

  it("refuses, writing nothing, when re-spacing would take more than 20 writes", async () => {
    const rows: Array<[string, number]> = Array.from({ length: 45 }, (_, i) => [`T${String(i).padStart(2, "0")}`, 30]);
    const { h, patches } = seeded(rows);
    const r = await reorderMyDayTask(h.ctx(), { list_id: "L1", task_id: "T44", position: { kind: "index", index: 23 } });
    expect(r).toMatchObject({ ok: false, reason: "order_precision_exhausted" });
    expect(patches).toEqual([]);
  });
});

// Taking a task that is only due today out of My Day: To Do clears
// CommittedDay and sets PostponedDay to today, which hides the task from the
// "due today" clause (seen live on a test account, 2026-11-28).
describe("myday.remove with postponed_day", () => {
  const today = todayInTimeZone("UTC");
  const S = "0190a1b2c3d47e5f8a9b0000000000ff";
  function seeded() {
    const patches: unknown[] = [];
    const h = setup({
      vars: { ENABLE_MY_DAY: "true" },
      routes: [
        (m, u, b) => {
          if (m !== "PATCH" || new URL(u).hostname !== "substrate.office.com") return undefined;
          patches.push(b);
          return json({ Id: "x", ...(b as object) });
        },
      ],
    });
    h.core.upsertTask(task("T1", { dueDateTime: { dateTime: `${today}T00:00:00.0000000`, timeZone: "UTC" } }) as never, "L1");
    return { h, patches };
  }
  const remove = (fields: Record<string, unknown>) => ({ op: "myday.remove" as const, sid: S, graphId: "T1", fields, ids: {} });

  it("sets PostponedDay with CommittedDay cleared, and mirrors it", async () => {
    const { h, patches } = seeded();
    expect(await syncExecutor(h.ctx())(remove({ postponed_day: today }))).toMatchObject({ ok: true });
    expect(patches).toEqual([{ CommittedDay: null, PostponedDay: today }]);
    expect(h.core.getMyDayFields("T1")).toMatchObject({ committed_day: null });
    expect((await h.core.queryMyDayReorderSet(today, "UTC", true)).rows.map((r) => r.task_id)).toEqual([]);
  });

  it("without postponed_day sends only CommittedDay, as before", async () => {
    const { h, patches } = seeded();
    expect(await syncExecutor(h.ctx())(remove({}))).toMatchObject({ ok: true });
    expect(patches).toEqual([{ CommittedDay: null }]);
  });

  it.each([["not a date", "tomorrow"], ["a datetime", `${today}T00:00:00Z`], ["null", null], ["a number", 1]])(
    "rejects %s",
    async (_label, v) => {
      const { h, patches } = seeded();
      expect(await syncExecutor(h.ctx())(remove({ postponed_day: v }))).toEqual({
        ok: false, error: "invalid_field:postponed_day", retry: false, rejected: true,
      });
      expect(patches).toEqual([]);
    },
  );

  it("is advertised as my_day_due_today, with My Day", async () => {
    expect((await seeded().h.core.syncInfo()).capabilities.my_day_due_today).toBe(true);
    expect((await setup({ routes: [] }).core.syncInfo()).capabilities.my_day_due_today).toBe(false);
  });
});

describe("reorder positions", () => {
  it("reorderMyDayTask validates a raw 'set' order itself (the sync API path)", async () => {
    const h = setup({ routes: [] });
    const r = await reorderMyDayTask(h.ctx(), { list_id: "L1", task_id: "T1", date: "2026-11-24", position: { kind: "set", order: "soon" } });
    expect(r).toEqual(err("invalid_order", { order: "soon", hint: "Use an ISO 8601 timestamp." }));
    expect(h.calls).toEqual([]);
  });

  it("computeOrder places relative to the reference and reports exhausted precision", async () => {
    const src = (orders: string[], ref: string | null) => ({
      neighbors: () => orders.map((o) => Date.parse(o)),
      reference: async () => ok(ref),
      noOrder: (id: string) => err("no_order", { id }),
    });
    const a = "2026-11-01T00:00:00.000Z";
    const b = "2026-11-03T00:00:00.000Z";
    expect(await computeOrder({ kind: "after", reference_id: "B" }, src([a, b], b))).toEqual(ok("2026-11-02T00:00:00.000Z"));
    expect(await computeOrder({ kind: "before", reference_id: "X" }, src([a], null))).toEqual(err("no_order", { id: "X" }));
    const tight = ["2026-11-01T00:00:00.000Z", "2026-11-01T00:00:00.001Z"];
    expect(await computeOrder({ kind: "before", reference_id: "B" }, src(tight, tight[0]))).toMatchObject({
      ok: false,
      reason: "order_precision_exhausted",
    });
  });

  it("computeOrder never reads neighbors for 'set'", async () => {
    const neighbors = vi.fn(() => []);
    const r = await computeOrder({ kind: "set", order: "2026-12-01T00:00:00.000Z" }, { neighbors, reference: async () => ok(null), noOrder: () => err("x") });
    expect(r).toEqual(ok("2026-12-01T00:00:00.000Z"));
    expect(neighbors).not.toHaveBeenCalled();
  });
});
