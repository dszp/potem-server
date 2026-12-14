// Pure helpers for My Day reordering. My Day is a CROSS-LIST aggregation, so the
// neighbor set for a My Day reorder is every INCOMPLETE task on the target day
// across ALL lists (keyed by CommittedOrder) — unlike reorder_task, whose
// neighbors live in one folder. The reorder op reads that set from the cache
// (queryMyDayReorderSet), which has ALREADY filtered to the day, dropped
// postponed tasks and sorted the rows the way the server shows them; these
// helpers therefore do NO day-filtering or sorting.
//
// To Do keeps CommittedOrder to WHOLE SECONDS (every echoed and scanned value
// ends ":SSZ"; seen live 2026-11-28), unlike a task's OrderDateTime, which
// keeps sub-second digits. A millisecond midpoint is truncated on write, so
// two neighbors one second apart, or tied, leave no value between them, and a
// move there silently becomes a tie the tie-breaker then decides. The planner
// below works in seconds and, when there is no room, re-spaces the neighbors.
import { log } from "../log";
import type { ReorderPosition } from "./position";
import { orderToMs } from "./reorder";
import { err, ok, type ToolResult } from "./result";

export const MY_DAY_EDGE_GAP_S = 60;
// Most neighbor writes one move may add. Each is a Substrate PATCH, and a
// Worker invocation on the free plan has 50 subrequests.
export const MY_DAY_RESPACE_MAX = 20;

export interface MyDaySlotRow {
  task_id: string;
  list_id: string;
  committed_order: string | null;
}

// Where the mover goes in the ordered neighbor list (mover excluded): at an
// edge, or at insertion index `index` (0 = above the first neighbor).
export type MyDaySlot = { kind: "top" } | { kind: "bottom" } | { kind: "at"; index: number };

export type MyDayPlan =
  | {
      ok: true;
      seconds: number;
      // Neighbor writes, in the order to send them. Each keeps the list in its
      // current order, so a failure partway leaves the order as it was.
      respace: Array<{ task_id: string; list_id: string; seconds: number }>;
    }
  | { ok: false; reason: "order_precision_exhausted" };

const toSeconds = (order: string | null): number | null => {
  const ms = orderToMs(order);
  return ms === null ? null : Math.floor(ms / 1000);
};

// CommittedOrder as To Do writes it: whole seconds, no fraction.
export function secondsToCommittedOrder(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
}

// The top of My Day, in seconds: now, or one second above the head when the
// head is already at or past now. To Do itself puts new My Day tasks at now;
// a fixed step above the head instead walks the order ahead of the clock with
// every move to the top (369 moves at a minute each put it hours ahead), and
// any task then added at now lands below all of them.
export function myDayTopSeconds(headSeconds: number | null, nowMs: number): number {
  const nowS = Math.floor(nowMs / 1000);
  return headSeconds === null ? nowS : Math.max(nowS, headSeconds + 1);
}

// The order value for adding `taskId` to My Day for `day`: the top, above the
// day's other incomplete tasks (read from the cache). A failed read falls back
// to now, which is what To Do writes.
export async function myDayAddOrder(
  index: { queryMyDayReorderSet(day: string, timeZone: string, includeDue: boolean): { rows: MyDayOrderRow[] } | Promise<{ rows: MyDayOrderRow[] }> },
  day: string,
  timeZone: string,
  today: string,
  taskId: string,
  nowMs: number,
): Promise<string> {
  let head: number | null = null;
  try {
    const { rows } = await index.queryMyDayReorderSet(day, timeZone, day === today);
    for (const r of rows) {
      if (r.task_id === taskId || !isIncompleteRow(r)) continue;
      const s = toSeconds(r.committed_order);
      if (s !== null && (head === null || s > head)) head = s;
    }
  } catch (e) {
    log.warn("myday_add_order_read_failed", { day, error: String(e) });
    head = null;
  }
  return secondsToCommittedOrder(myDayTopSeconds(head, nowMs));
}

// The mover's new value, in seconds, for `slot` among `rows`: the incomplete
// neighbors with an order, in display order (top first). Between two
// neighbors it takes the midpoint when one whole second lies strictly between
// them. Otherwise it pushes the neighbors on one side outward one second at a
// time, through any ties, until a neighbor already clears its new value, and
// picks the side with fewer writes (upward on a tie).
export function planMyDayMove(rows: MyDaySlotRow[], slot: MyDaySlot, nowMs: number): MyDayPlan {
  const s = rows.map((r) => toSeconds(r.committed_order) as number);
  const n = rows.length;
  const nowS = Math.floor(nowMs / 1000);
  if (slot.kind === "top" || (slot.kind === "at" && slot.index <= 0)) {
    return { ok: true, seconds: myDayTopSeconds(n ? s[0] : null, nowMs), respace: [] };
  }
  if (slot.kind === "bottom" || slot.index >= n) {
    return { ok: true, seconds: n ? s[n - 1] - MY_DAY_EDGE_GAP_S : nowS, respace: [] };
  }
  const i = slot.index;
  const hi = s[i - 1];
  const lo = s[i];
  if (hi - lo >= 2) return { ok: true, seconds: Math.floor((hi + lo) / 2), respace: [] };

  const up: Array<{ j: number; seconds: number }> = [];
  for (let j = i - 1, prev = lo + 1; j >= 0 && s[j] <= prev; j--) up.push({ j, seconds: ++prev });
  const down: Array<{ j: number; seconds: number }> = [];
  for (let j = i, prev = hi - 1; j < n && s[j] >= prev; j++) down.push({ j, seconds: --prev });

  const upward = up.length <= down.length;
  const moves = upward ? up : down;
  if (moves.length > MY_DAY_RESPACE_MAX) return { ok: false, reason: "order_precision_exhausted" };
  // Write the neighbor furthest from the slot first: each write then lands
  // between its unchanged neighbor and its already-moved one.
  const respace = [...moves].reverse().map(({ j, seconds }) => ({ task_id: rows[j].task_id, list_id: rows[j].list_id, seconds }));
  return { ok: true, seconds: upward ? lo + 1 : hi - 1, respace };
}

// We only ever read these three columns, so accept the minimal structural shape
// (a subset of core/index/sql.ts TaskRow) — keeps callers and tests honest without
// fabricating whole rows. Status is Graph-cased ("completed"/"notStarted"/…),
// the value the cache stores from Graph delta.
export interface MyDayOrderRow {
  task_id: string;
  status: string;
  committed_order: string | null;
}

// To Do drops completed My Day items into a separate section, so they must not
// distort positional math. Compare case-insensitively against Graph's
// "completed".
export function isIncompleteRow(row: { status: string }): boolean {
  return (row.status ?? "").toLowerCase() !== "completed";
}

// Locate a row in the day's My Day set by Graph task id — used both to confirm
// the mover is on My Day and to read a before/after reference's committed_order.
// Returns null if absent (i.e. not on My Day for the day, per the cache).
export function findMyDayRowById<T extends { task_id: string }>(
  rows: T[],
  taskId: string,
): T | null {
  return rows.find((r) => r.task_id === taskId) ?? null;
}

// The insertion slot among `neighbors` (display order, mover excluded) for a
// position, shared by both forms of reorderMyDayTask. A reference outside
// `neighbors` (a completed task, still in `rows`) is placed by its value.
export async function myDaySlot(
  position: Exclude<ReorderPosition, { kind: "set" }>,
  rows: Array<{ task_id: string; committed_order: string | null }>,
  neighbors: Array<{ task_id: string; committed_order: string | null }>,
  date: string,
): Promise<ToolResult<MyDaySlot>> {
  switch (position.kind) {
    case "top":
    case "bottom":
      return ok({ kind: position.kind });
    case "index":
      if (position.index <= 1) return ok({ kind: "top" });
      return ok(position.index > neighbors.length ? { kind: "bottom" } : { kind: "at", index: position.index - 1 });
    case "before":
    case "after": {
      const id = position.reference_id;
      const ref = findMyDayRowById(rows, id);
      if (!ref) return err("reference_not_on_my_day", { reference_task_id: id, date });
      const refMs = orderToMs(ref.committed_order);
      if (refMs === null) {
        return err("reference_has_no_committed_order", {
          reference_task_id: id,
          hint: "The reference task has no My Day order; move it first (e.g. position 'top').",
        });
      }
      const at = neighbors.findIndex((r) => r.task_id === id);
      if (at >= 0) return ok({ kind: "at", index: position.kind === "before" ? at : at + 1 });
      const refS = Math.floor(refMs / 1000);
      const seconds = (r: { committed_order: string | null }) => Math.floor((orderToMs(r.committed_order) as number) / 1000);
      const above = neighbors.filter((r) => (position.kind === "before" ? seconds(r) > refS : seconds(r) >= refS)).length;
      return ok({ kind: "at", index: above });
    }
  }
}
