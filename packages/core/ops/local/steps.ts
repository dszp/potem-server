// Local forms of ops/steps.ts: the same names and signatures, writing the index
// alone. In local mode checklist_items is the only copy of a task's steps,
// order included.
import { compareOrderDateTimeDesc } from "../../graph/substrate-client";
import type { ChecklistItem } from "../../graph/types";
import { epochToIso, type ChecklistItemRow } from "../../index/sql";
import type { OpsContext } from "../context";
import { computeOrder, orderValues, type ReorderPosition } from "../position";
import { msToOrder, ORDER_NUDGE_MS, orderToMs } from "../reorder";
import { err, ok, type ToolResult } from "../result";
import type { OrderedStep, StepResult } from "../steps";
import { applyLocal, mintSid } from "./common";

type StepRow = ChecklistItemRow & { order_datetime?: string | null };

const rowToItem = (r: StepRow): ChecklistItem => ({
  id: r.item_id,
  displayName: r.display_name ?? undefined,
  isChecked: !!r.is_checked,
  createdDateTime: epochToIso(r.created_at),
  checkedDateTime: epochToIso(r.checked_at) ?? null,
});

const stepsOf = async (ctx: OpsContext, task_id: string) => (await ctx.index.getChecklistItems(task_id)) as StepRow[];

// The step, when it belongs to that task in that list.
async function stepIn(ctx: OpsContext, list_id: string, task_id: string, item_id: string): Promise<StepRow | null> {
  const parent = await ctx.index.findParentOf("step", item_id);
  if (!parent || parent.task_id !== task_id || parent.list_id !== list_id) return null;
  return (await stepsOf(ctx, task_id)).find((s) => s.item_id === item_id) ?? null;
}

async function storedItem(ctx: OpsContext, task_id: string, item_id: string): Promise<ChecklistItem> {
  const row = (await stepsOf(ctx, task_id)).find((s) => s.item_id === item_id);
  if (!row) throw new Error(`local step ${item_id} missing after its write`);
  return rowToItem(row);
}

export function createStep(
  ctx: OpsContext,
  input: { list_id: string; task_id: string; display_name: string; is_checked?: boolean; sid?: string },
): Promise<ToolResult<StepResult>> {
  const { list_id, task_id } = input;
  return ctx.writes.run(async () => {
    const task = await ctx.index.getTaskRow(task_id);
    if (!task || task.list_id !== list_id) return err("task_not_found", { list_id, task_id });
    const r = await applyLocal(ctx, {
      op: "step.create", sid: input.sid ?? mintSid(), task: task_id, title: input.display_name, checked: input.is_checked ?? false, now_ms: Date.now(),
    });
    if (!r.ok) return r.reason === "sid_in_use" ? err("sid_in_use", { list_id, task_id }) : err("task_not_found", { list_id, task_id });
    return ok({ list_id, task_id, item: await storedItem(ctx, task_id, r.key) });
  });
}

export function updateStep(
  ctx: OpsContext,
  input: { list_id: string; task_id: string; item_id: string; display_name?: string; is_checked?: boolean },
): Promise<ToolResult<StepResult>> {
  const { list_id, task_id, item_id } = input;
  return ctx.writes.run(async () => {
    if (!(await stepIn(ctx, list_id, task_id, item_id))) return err("checklist_item_not_found", { list_id, task_id, item_id });
    const r = await applyLocal(ctx, {
      op: "step.update",
      step: item_id,
      ...(input.display_name !== undefined ? { title: input.display_name } : {}),
      ...(input.is_checked !== undefined ? { checked: input.is_checked } : {}),
      now_ms: Date.now(),
    });
    if (!r.ok) return err("checklist_item_not_found", { list_id, task_id, item_id });
    return ok({ list_id, task_id, item: await storedItem(ctx, task_id, item_id) });
  });
}

export function deleteStep(
  ctx: OpsContext,
  input: { list_id: string; task_id: string; item_id: string },
): Promise<ToolResult<{ list_id: string; task_id: string; item_id: string }>> {
  const { list_id, task_id, item_id } = input;
  return ctx.writes.run(async () => {
    if (!(await stepIn(ctx, list_id, task_id, item_id))) return err("checklist_item_not_found", { list_id, task_id, item_id });
    const r = await applyLocal(ctx, { op: "step.delete", step: item_id });
    return r.ok ? ok({ list_id, task_id, item_id }) : err("checklist_item_not_found", { list_id, task_id, item_id });
  });
}

// As the Graph form: steps nobody has ordered are first given values below the
// ordered ones, in the order they show (oldest first), so every position has
// neighbours; then the step's own value is written. Returns every step in its
// new order.
export function reorderStep(
  ctx: OpsContext,
  input: { list_id: string; task_id: string; item_id: string; position: ReorderPosition },
): Promise<ToolResult<{ list_id: string; task_id: string; item_id: string; order_datetime: string; ordered_items: OrderedStep[] }>> {
  const { list_id, task_id, item_id, position } = input;
  return ctx.writes.run(async () => {
    if (!(await stepIn(ctx, list_id, task_id, item_id))) return err("checklist_item_not_found", { list_id, task_id, item_id });
    const steps = await stepsOf(ctx, task_id);
    if (position.kind !== "set") {
      const unordered = steps
        .filter((s) => s.item_id !== item_id && orderToMs(s.order_datetime) === null)
        .sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0) || (a.item_id < b.item_id ? -1 : 1));
      const ordered = orderValues(steps.filter((s) => s.item_id !== item_id).map((s) => s.order_datetime));
      let next = (ordered.length ? Math.min(...ordered) : Date.now()) - ORDER_NUDGE_MS;
      for (const s of unordered) {
        const order = msToOrder(next);
        await applyLocal(ctx, { op: "step.order", step: s.item_id, order });
        s.order_datetime = order;
        next -= ORDER_NUDGE_MS;
      }
    }
    const others = steps.filter((s) => s.item_id !== item_id);
    const computed = await computeOrder(position, {
      neighbors: () => orderValues(others.map((s) => s.order_datetime)),
      reference: async (id) => {
        const ref = others.find((s) => s.item_id === id);
        return ref ? ok(ref.order_datetime ?? null) : err("reference_not_found", { task_id, reference_item_id: id });
      },
      noOrder: (id) =>
        err("reference_has_no_order", {
          reference_item_id: id,
          hint: "The reference item has no manual-order value; move it first (e.g. position 'top').",
        }),
    });
    if (!computed.ok) return computed;
    const newOrder = computed.value;
    const r = await applyLocal(ctx, { op: "step.order", step: item_id, order: newOrder });
    if (!r.ok) return err("checklist_item_not_found", { list_id, task_id, item_id });
    const ordered_items = steps
      .map((s) => ({
        item_id: s.item_id,
        display_name: s.display_name,
        order_datetime: s.item_id === item_id ? newOrder : (s.order_datetime ?? null),
        is_checked: !!s.is_checked,
      }))
      .sort((a, b) => compareOrderDateTimeDesc(a.order_datetime, b.order_datetime));
    return ok({ list_id, task_id, item_id, order_datetime: newOrder, ordered_items });
  });
}
