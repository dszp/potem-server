import { describe, it, expect } from "vitest";
import {
  isIncompleteRow,
  planMyDayMove,
  secondsToCommittedOrder,
  MY_DAY_RESPACE_MAX,
  findMyDayRowById,
  myDayTopSeconds,
} from "@potem/core/ops/my-day-order";

// The reorder neighbor helpers operate on cache rows (TaskRow) returned by
// queryMyDayForDate(day), which has ALREADY filtered to committed_day == day
// AND not postponed. So these helpers do no day-filtering — they only drop the
// mover, drop completed tasks, and read committed_order. Status is Graph-cased
// (lowercase "completed"/"notStarted"), the shape the cache stores.
type Row = { task_id: string; status: string; committed_order: string | null };
const row = (task_id: string, status: string, committed_order: string | null): Row => ({
  task_id,
  status,
  committed_order,
});

describe("isIncompleteRow", () => {
  it("treats Graph-cased completed (any case) as not incomplete", () => {
    expect(isIncompleteRow(row("a", "completed", null))).toBe(false);
    expect(isIncompleteRow(row("a", "Completed", null))).toBe(false);
    expect(isIncompleteRow(row("a", "notStarted", null))).toBe(true);
    expect(isIncompleteRow(row("a", "inProgress", null))).toBe(true);
  });
});

// Seconds since the epoch of 2026-05-27T05:00:SS, for readable fixtures.
const base = Date.parse("2026-05-27T05:00:00Z") / 1000;
const at = (task_id: string, second: number) => ({ task_id, list_id: "L", committed_order: new Date((base + second) * 1000).toISOString() });

describe("planMyDayMove", () => {
  const now = Date.parse("2026-05-27T12:00:00Z");

  it("puts top at now, bottom a minute below the edge, and at now in an empty day", () => {
    const rows = [at("a", 50), at("b", 10)];
    expect(planMyDayMove(rows, { kind: "top" }, now)).toEqual({ ok: true, seconds: now / 1000, respace: [] });
    expect(planMyDayMove(rows, { kind: "bottom" }, now)).toEqual({ ok: true, seconds: base - 50, respace: [] });
    expect(planMyDayMove([], { kind: "at", index: 0 }, now)).toEqual({ ok: true, seconds: now / 1000, respace: [] });
  });

  it("puts top one second above a head already at or past now, so repeated moves don't run ahead of the clock", () => {
    const nowS = now / 1000;
    const ahead = [{ task_id: "a", list_id: "L", committed_order: secondsToCommittedOrder(nowS + 3 * 3600) }, at("b", 10)];
    expect(planMyDayMove(ahead, { kind: "top" }, now)).toEqual({ ok: true, seconds: nowS + 3 * 3600 + 1, respace: [] });
    const tied = [{ task_id: "a", list_id: "L", committed_order: secondsToCommittedOrder(nowS) }];
    expect(planMyDayMove(tied, { kind: "top" }, now)).toEqual({ ok: true, seconds: nowS + 1, respace: [] });
    let head = nowS - 600;
    for (let i = 0; i < 369; i++) {
      const plan = planMyDayMove([{ task_id: "a", list_id: "L", committed_order: secondsToCommittedOrder(head) }], { kind: "top" }, now);
      if (!plan.ok) throw new Error("no plan");
      head = plan.seconds;
    }
    expect(head - nowS).toBeLessThanOrEqual(369);
  });

  it("myDayTopSeconds: now, or one second above a later head", () => {
    expect(myDayTopSeconds(null, now)).toBe(now / 1000);
    expect(myDayTopSeconds(now / 1000 - 5, now)).toBe(now / 1000);
    expect(myDayTopSeconds(now / 1000 + 5, now)).toBe(now / 1000 + 6);
  });

  it("truncates sub-second neighbors to seconds before taking the midpoint", () => {
    const rows = [{ task_id: "a", list_id: "L", committed_order: new Date((base + 3) * 1000 + 900).toISOString() }, at("b", 0)];
    expect(planMyDayMove(rows, { kind: "at", index: 1 }, now)).toEqual({ ok: true, seconds: base + 1, respace: [] });
  });

  it("re-spaces through a tie, furthest neighbor first", () => {
    const rows = [at("a", 9), at("b", 9), at("c", 9), at("d", 9), at("e", 0)];
    expect(planMyDayMove(rows, { kind: "at", index: 1 }, now)).toEqual({
      ok: true,
      seconds: base + 10,
      respace: [{ task_id: "a", list_id: "L", seconds: base + 11 }],
    });
    expect(planMyDayMove(rows, { kind: "at", index: 3 }, now)).toEqual({
      ok: true,
      seconds: base + 8,
      respace: [{ task_id: "d", list_id: "L", seconds: base + 7 }],
    });
  });

  it("stops pushing at the first neighbor that already clears its new value", () => {
    const rows = [at("a", 20), at("b", 6), at("c", 5), at("d", 5), at("e", 4), at("f", 3)];
    // Slot 2 sits between b (6) and c (5): upward moves only b, since a (20) clears 7.
    expect(planMyDayMove(rows, { kind: "at", index: 2 }, now)).toEqual({
      ok: true,
      seconds: base + 6,
      respace: [{ task_id: "b", list_id: "L", seconds: base + 7 }],
    });
  });

  it("refuses when either side would take more than MY_DAY_RESPACE_MAX writes", () => {
    const rows = Array.from({ length: 2 * MY_DAY_RESPACE_MAX + 4 }, (_, i) => at(`t${i}`, 30));
    expect(planMyDayMove(rows, { kind: "at", index: MY_DAY_RESPACE_MAX + 2 }, now)).toEqual({ ok: false, reason: "order_precision_exhausted" });
  });
});

describe("secondsToCommittedOrder", () => {
  it("writes whole seconds the way To Do echoes them", () => {
    expect(secondsToCommittedOrder(base + 49)).toBe("2026-05-27T05:00:49Z");
  });
});

describe("findMyDayRowById", () => {
  const rows = [
    row("ref", "notStarted", "2026-05-27T04:00:00Z"),
    row("other", "completed", "2026-05-27T02:00:00Z"),
  ];
  it("finds a row by task_id", () => {
    expect(findMyDayRowById(rows, "ref")?.committed_order).toBe("2026-05-27T04:00:00Z");
  });
  it("returns null when absent", () => {
    expect(findMyDayRowById(rows, "missing")).toBeNull();
  });
});
