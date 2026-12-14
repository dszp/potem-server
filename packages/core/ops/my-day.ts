import type { SubstrateClient, SubstrateTask } from "../graph/substrate-client";
import { bestEffort, type OpsContext } from "./context";
import { findMyDayRowById, isIncompleteRow, myDayAddOrder, myDaySlot, planMyDayMove, secondsToCommittedOrder } from "./my-day-order";
import type { ReorderPosition } from "./position";
import { orderToMs } from "./reorder";
import { err, ok, type ToolResult } from "./result";
import * as standalone from "./standalone/my-day";
import { normalizeOrder } from "../util/order-format";

// myday.add / myday.remove / myday.reorder (docs/SYNC-API.md section 5.2). My
// Day is invisible to Graph: membership is the Substrate task's CommittedDay
// and its order is CommittedOrder. Callers gate on ENABLE_MY_DAY.
//
// The cache write-throughs are best-effort, as for the Graph ops: once
// Substrate accepted the write, an index failure must not report the op as
// failed (a retry would re-apply it); the My Day scan reconciles.

const MY_DAY_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// "Today" as YYYY-MM-DD in the owner's TIMEZONE. CommittedDay is a local
// calendar date and the server runs in UTC. en-CA formats as YYYY-MM-DD.
export function todayInTimeZone(timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

// `date` defaulted to today and validated.
export function myDayDate(ctx: OpsContext, date: string | undefined): ToolResult<string> {
  const day = date ?? todayInTimeZone(ctx.env.TIMEZONE);
  if (!MY_DAY_DATE_RE.test(day)) return err("invalid_date", { date: day, hint: "Use YYYY-MM-DD." });
  return ok(day);
}

// Substrate echoes CommittedDay as a full ISO datetime; membership compares dates.
export function committedDatePart(committed: string | null | undefined): string | null {
  return committed ? committed.slice(0, 10) : null;
}

export type MyDayResult = { list_id: string; task_id: string; day: string; task: SubstrateTask };

// Puts the task on My Day for `date` (default today) at the TOP of My Day:
// CommittedOrder = now, or one second above the day's highest when that is
// already ahead of the clock (myDayAddOrder), so re-adding a task also bumps it
// to the top. Clears PostponedDay, which would otherwise
// hide the task for that day (what the official client does).
export function addToMyDay(
  ctx: OpsContext,
  input: { list_id: string; task_id: string; date?: string },
): Promise<ToolResult<MyDayResult>> {
  if (ctx.source === "standalone") return standalone.addToMyDay(ctx, input);
  const { list_id, task_id } = input;
  return ctx.writes.run(async () => {
    const day = myDayDate(ctx, input.date);
    if (!day.ok) return day;
    const committedOrder = await myDayAddOrder(ctx.index, day.value, ctx.env.TIMEZONE, todayInTimeZone(ctx.env.TIMEZONE), task_id, Date.now());
    const sub = await ctx.substrate();
    const task = await sub.patchTask(list_id, task_id, {
      CommittedDay: day.value,
      PostponedDay: null,
      CommittedOrder: committedOrder,
    });
    // Mirror what Substrate echoed, falling back to what was sent (it
    // occasionally omits an echoed field).
    await bestEffort("index_update_my_day_failed", { task_id }, () =>
      ctx.index.updateMyDayFields(task_id, {
        committed_day: task.CommittedDay ? task.CommittedDay.slice(0, 10) : day.value,
        postponed_day: task.PostponedDay ? task.PostponedDay.slice(0, 10) : null,
        order_datetime: task.OrderDateTime ?? null,
        committed_order: task.CommittedOrder ?? committedOrder,
      }),
    );
    return ok({ list_id, task_id, day: day.value, task });
  });
}

// Clears CommittedDay. The list's manual order (OrderDateTime) is independent
// of My Day and stays; PostponedDay is mirrored from the echo (the app sets it
// to today on removal). With `postponed_day`, PostponedDay is set to it too:
// what To Do does to take a task that is only due today out of My Day, since
// clearing CommittedDay alone leaves it in the "due today" clause.
export function removeFromMyDay(
  ctx: OpsContext,
  input: { list_id: string; task_id: string; postponed_day?: string },
): Promise<ToolResult<{ list_id: string; task_id: string; task: SubstrateTask }>> {
  if (ctx.source === "standalone") return standalone.removeFromMyDay(ctx, input);
  const { list_id, task_id, postponed_day } = input;
  return ctx.writes.run(async () => {
    const sub = await ctx.substrate();
    const task = await sub.patchTask(
      list_id,
      task_id,
      postponed_day === undefined ? { CommittedDay: null } : { CommittedDay: null, PostponedDay: postponed_day },
    );
    await bestEffort("index_update_my_day_failed", { task_id }, () =>
      ctx.index.updateMyDayFields(task_id, {
        committed_day: null,
        committed_order: null,
        postponed_day: task.PostponedDay ? task.PostponedDay.slice(0, 10) : (postponed_day ?? null),
      }),
    );
    return ok({ list_id, task_id, task });
  });
}

// Moves the task within My Day for `date`. My Day spans lists, so neighbors are
// read from the cache and the only Substrate calls are writes. For today they
// are the day's incomplete My Day tasks plus the open tasks due today, which To
// Do shows in My Day when "Show tasks due today in My Day" is on and orders by
// CommittedOrder without committing them (queryMyDayReorderSet). Counting them
// whether or not a client shows them keeps before/after/top/bottom right in
// both views. The task, and any reference, must be in that set — except for
// `set`, which writes the raw value with no membership check. Only
// CommittedOrder is written, so an uncommitted task stays uncommitted.
//
// Positions are resolved against the cache's display order, not by value, so
// "after X" lands directly below X even when X is tied with its neighbors. To
// Do keeps CommittedOrder to whole seconds; when no second is free at the
// slot, neighbors on one side are re-written first (planMyDayMove).
export function reorderMyDayTask(
  ctx: OpsContext,
  input: { list_id: string; task_id: string; date?: string; position: ReorderPosition },
): Promise<ToolResult<MyDayResult & { committed_order: string; respaced: number }>> {
  if (ctx.source === "standalone") return standalone.reorderMyDayTask(ctx, input);
  const { list_id, task_id, position } = input;
  return ctx.writes.run(async () => {
    const day = myDayDate(ctx, input.date);
    if (!day.ok) return day;
    if (position.kind === "set") {
      if (orderToMs(position.order) === null) return err("invalid_order", { order: position.order, hint: "Use an ISO 8601 timestamp." });
      const sub = await ctx.substrate();
      const task = await writeCommittedOrder(ctx, sub, list_id, task_id, position.order);
      return ok({ list_id, task_id, day: day.value, task, committed_order: normalizeOrder(position.order), respaced: 0 });
    }
    const today = todayInTimeZone(ctx.env.TIMEZONE);
    const { rows } = await ctx.index.queryMyDayReorderSet(day.value, ctx.env.TIMEZONE, day.value === today);
    if (!findMyDayRowById(rows, task_id)) {
      return err("task_not_on_my_day", {
        task_id,
        date: day.value,
        hint: "Add the task to My Day for this date first (add_to_my_day), pass the correct `date`, or wait for the My Day cache to warm. An open task due today counts as on today's My Day.",
      });
    }
    const neighbors = rows.filter((r) => r.task_id !== task_id && isIncompleteRow(r) && orderToMs(r.committed_order) !== null);
    const slot = await myDaySlot(position, rows, neighbors, day.value);
    if (!slot.ok) return slot;
    const plan = planMyDayMove(neighbors, slot.value, Date.now());
    if (!plan.ok) {
      return err(plan.reason, { hint: "Too many My Day tasks share nearly the same order to make room; move one to 'top' or 'bottom' first." });
    }
    const sub = await ctx.substrate();
    for (const n of plan.respace) await writeCommittedOrder(ctx, sub, n.list_id, n.task_id, secondsToCommittedOrder(n.seconds));
    const newOrder = secondsToCommittedOrder(plan.seconds);
    const task = await writeCommittedOrder(ctx, sub, list_id, task_id, newOrder);
    return ok({ list_id, task_id, day: day.value, task, committed_order: normalizeOrder(newOrder), respaced: plan.respace.length });
  });
}

// PATCHes CommittedOrder alone and mirrors the echo (falling back to the sent
// value) into the cache.
async function writeCommittedOrder(ctx: OpsContext, sub: SubstrateClient, list_id: string, task_id: string, order: string): Promise<SubstrateTask> {
  const task = await sub.patchTask(list_id, task_id, { CommittedOrder: order });
  await bestEffort("index_update_my_day_failed", { task_id }, () =>
    ctx.index.updateMyDayFields(task_id, { committed_order: task.CommittedOrder ?? order }),
  );
  return task;
}
