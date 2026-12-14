// Standalone forms of ops/my-day.ts: the same names and signatures, writing the
// index alone. A reorder resolves its slot and value with the Graph form's
// logic (myDaySlot, planMyDayMove), so CommittedOrder keeps whole seconds and
// a later switch back to Microsoft finds values To Do would have written.
import type { SubstrateTask } from "../../graph/substrate-client";
import type { OpsContext } from "../context";
import { myDayDate, todayInTimeZone, type MyDayResult } from "../my-day";
import { findMyDayRowById, isIncompleteRow, myDayAddOrder, myDaySlot, planMyDayMove, secondsToCommittedOrder } from "../my-day-order";
import type { ReorderPosition } from "../position";
import { orderToMs } from "../reorder";
import { err, ok, type ToolResult } from "../result";
import { applyStandalone, rowToSubstrateTask } from "./common";
import { normalizeOrder } from "../../util/order-format";

async function inList(ctx: OpsContext, list_id: string, task_id: string): Promise<boolean> {
  return (await ctx.index.getTaskRow(task_id))?.list_id === list_id;
}

async function storedTask(ctx: OpsContext, task_id: string): Promise<SubstrateTask> {
  const row = await ctx.index.getTaskRow(task_id);
  if (!row) throw new Error(`standalone task ${task_id} missing after its write`);
  return rowToSubstrateTask(row);
}

// On My Day for `date` (default today), at the top: CommittedOrder is now in
// whole seconds, or one second above the day's highest when that is already
// ahead of the clock (myDayAddOrder). PostponedDay is cleared.
export function addToMyDay(
  ctx: OpsContext,
  input: { list_id: string; task_id: string; date?: string },
): Promise<ToolResult<MyDayResult>> {
  const { list_id, task_id } = input;
  return ctx.writes.run(async () => {
    const day = myDayDate(ctx, input.date);
    if (!day.ok) return day;
    if (!(await inList(ctx, list_id, task_id))) return err("task_not_found", { list_id, task_id });
    const r = await applyStandalone(ctx, {
      op: "myday",
      task: task_id,
      committed_day: day.value,
      postponed_day: null,
      committed_order: await myDayAddOrder(ctx.index, day.value, ctx.env.TIMEZONE, todayInTimeZone(ctx.env.TIMEZONE), task_id, Date.now()),
    });
    if (!r.ok) return err("task_not_found", { list_id, task_id });
    return ok({ list_id, task_id, day: day.value, task: await storedTask(ctx, task_id) });
  });
}

// Clears CommittedDay and CommittedOrder. With `postponed_day`, PostponedDay
// is set to it; without, PostponedDay stays as it was (the Graph form mirrors
// Substrate's echo, which carries the existing value).
export function removeFromMyDay(
  ctx: OpsContext,
  input: { list_id: string; task_id: string; postponed_day?: string },
): Promise<ToolResult<{ list_id: string; task_id: string; task: SubstrateTask }>> {
  const { list_id, task_id, postponed_day } = input;
  return ctx.writes.run(async () => {
    if (!(await inList(ctx, list_id, task_id))) return err("task_not_found", { list_id, task_id });
    const r = await applyStandalone(ctx, {
      op: "myday",
      task: task_id,
      committed_day: null,
      committed_order: null,
      ...(postponed_day !== undefined ? { postponed_day } : {}),
    });
    if (!r.ok) return err("task_not_found", { list_id, task_id });
    return ok({ list_id, task_id, task: await storedTask(ctx, task_id) });
  });
}

// See the Graph form for what the set holds and how a position resolves. The
// re-spaced neighbours are written first, each on its own, then the mover.
export function reorderMyDayTask(
  ctx: OpsContext,
  input: { list_id: string; task_id: string; date?: string; position: ReorderPosition },
): Promise<ToolResult<MyDayResult & { committed_order: string; respaced: number }>> {
  const { list_id, task_id, position } = input;
  return ctx.writes.run(async () => {
    const day = myDayDate(ctx, input.date);
    if (!day.ok) return day;
    const write = async (task: string, order: string) => {
      const r = await applyStandalone(ctx, { op: "myday", task, committed_order: order });
      return r.ok;
    };
    if (position.kind === "set") {
      if (orderToMs(position.order) === null) return err("invalid_order", { order: position.order, hint: "Use an ISO 8601 timestamp." });
      if (!(await write(task_id, position.order))) return err("task_not_found", { list_id, task_id });
      return ok({ list_id, task_id, day: day.value, task: await storedTask(ctx, task_id), committed_order: normalizeOrder(position.order), respaced: 0 });
    }
    const today = todayInTimeZone(ctx.env.TIMEZONE);
    const { rows } = await ctx.index.queryMyDayReorderSet(day.value, ctx.env.TIMEZONE, day.value === today);
    if (!findMyDayRowById(rows, task_id)) {
      return err("task_not_on_my_day", {
        task_id,
        date: day.value,
        hint: "Add the task to My Day for this date first (add_to_my_day), or pass the correct `date`. An open task due today counts as on today's My Day.",
      });
    }
    const neighbors = rows.filter((r) => r.task_id !== task_id && isIncompleteRow(r) && orderToMs(r.committed_order) !== null);
    const slot = await myDaySlot(position, rows, neighbors, day.value);
    if (!slot.ok) return slot;
    const plan = planMyDayMove(neighbors, slot.value, Date.now());
    if (!plan.ok) {
      return err(plan.reason, { hint: "Too many My Day tasks share nearly the same order to make room; move one to 'top' or 'bottom' first." });
    }
    for (const n of plan.respace) await write(n.task_id, secondsToCommittedOrder(n.seconds));
    const newOrder = secondsToCommittedOrder(plan.seconds);
    if (!(await write(task_id, newOrder))) return err("task_not_found", { list_id, task_id });
    return ok({ list_id, task_id, day: day.value, task: await storedTask(ctx, task_id), committed_order: normalizeOrder(newOrder), respaced: plan.respace.length });
  });
}
