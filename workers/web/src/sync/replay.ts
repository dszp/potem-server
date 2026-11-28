import type { Mutation } from "./mutation";
import { insertionIndex, orderBetween, orderedSteps } from "./order-key";
import { applyOptimistic, mutationTask, type OverlayContext, type PendingContext } from "./overlay";
import { compareListOrder, compareMyDayOrder } from "./smart-lists";
import type { MirrorTask } from "./store";

// Replaying the outbox's queue over the mirror's tasks: which task each
// pending mutation edits, and the stand-in order keys that depend on other
// tasks. MirrorStore calls both on every queue or base change.

// The ops whose shown order key depends on other tasks (standIns).
export const STAND_IN_OPS = new Set(["task.create", "myday.add", "task.reorder", "myday.reorder", "step.reorder"]);

/**
 * The key between the neighbours a reorder's position names among `shown`
 * (display order, the moved item left out); undefined when it names none.
 */
export function between<T extends { id: string }>(
  shown: readonly T[], m: Mutation, key: (t: T) => string | null, now: Date,
): string | undefined {
  const i = insertionIndex(shown, m.position);
  if (i === null) return undefined;
  const above = shown[i - 1], below = shown[i];
  return orderBetween(above ? key(above) : null, below ? key(below) : null, now);
}

/** A mutation's own time, for the stand-in keys it gets. */
export const mutationTime = (m: Mutation): Date => new Date(Date.parse(m.at) || 0);

/**
 * The queue grouped by the task each mutation edits, in queue order. A step
 * created by an earlier pending mutation is found through that mutation's
 * task_id; `stepParent` finds the others among the mirror's tasks.
 */
export function groupByTask(
  pending: readonly Mutation[], stepParent: (stepSid: string) => string | undefined,
): Map<string, Mutation[]> {
  const byTask = new Map<string, Mutation[]>();
  const createdSteps = new Map<string, string>();
  for (const m of pending) {
    const sid = mutationTask(m, (s) => createdSteps.get(s) ?? stepParent(s));
    if (sid === undefined) continue;
    if (m.op === "step.create") createdSteps.set(m.sid, sid);
    const list = byTask.get(sid);
    if (list) list.push(m);
    else byTask.set(sid, [m]);
  }
  return byTask;
}

export interface ReplayInput {
  pending: readonly Mutation[];
  tasks: ReadonlyMap<string, MirrorTask>;
  stepParent: (stepSid: string) => string | undefined;
  // Whether the task's list syncs as `reference` (left out of My Day).
  inReferenceList: (t: MirrorTask) => boolean;
}

/**
 * The stand-in order keys of the pending creates, adds and reorders
 * (OverlayContext). Each is computed from the container as the overlay shows
 * it at that point in the queue, so the queue is replayed over the base
 * tasks. A create or add goes above every task (for My Day, every one of
 * today's), across lists, because All and Important sort by `order` across
 * lists. A reorder goes between its new neighbours: for task.reorder the open
 * tasks of its list by `order`, for myday.reorder today's My Day, for
 * step.reorder the task's steps in shown order, where every step gets a key
 * so the order is total. `now` is the mutation's own time.
 */
export function standIns(input: ReplayInput, ctx: PendingContext): OverlayContext {
  const { pending, stepParent, inReferenceList } = input;
  const keys = new Map<string, string>(); // mutation id -> order or committed_order
  const steps = new Map<string, ReadonlyMap<string, string>>(); // step.reorder id -> step sid -> order
  const overlayCtx: OverlayContext = { ...ctx, orderKey: (m) => keys.get(m.id), stepKeys: (m) => steps.get(m.id) };
  if (!pending.some((m) => STAND_IN_OPS.has(m.op))) return overlayCtx;
  const work = new Map(input.tasks);
  const createdSteps = new Map<string, string>();
  const top = (get: (t: MirrorTask) => string | null, holds: (t: MirrorTask) => boolean) => {
    let max: string | null = null;
    for (const t of work.values()) {
      const k = get(t);
      if (k !== null && holds(t) && (max === null || k > max)) max = k;
    }
    return max;
  };
  for (const m of pending) {
    const sid = mutationTask(m, (s) => createdSteps.get(s) ?? stepParent(s));
    if (sid === undefined) continue;
    if (m.op === "step.create") createdSteps.set(m.sid, sid);
    const now = mutationTime(m);
    const t = work.get(sid);
    if (m.op === "task.create") keys.set(m.id, orderBetween(null, top((x) => x.order, () => true), now));
    if (m.op === "myday.add") {
      const max = top((x) => x.my_day.committed_order, (x) => x.my_day.committed_day === ctx.today);
      keys.set(m.id, orderBetween(null, max, now));
    }
    if (m.op === "task.reorder" && t) {
      const shown = [...work.values()]
        .filter((x) => x.id !== sid && x.list_id === t.list_id && x.status !== "completed")
        .sort(compareListOrder);
      const k = between(shown, m, (x) => x.order, now);
      if (k !== undefined) keys.set(m.id, k);
    }
    if (m.op === "myday.reorder" && t) {
      const shown = [...work.values()]
        .filter((x) => x.id !== sid && x.my_day.committed_day === ctx.today && !inReferenceList(x))
        .sort(compareMyDayOrder);
      const k = between(shown, m, (x) => x.my_day.committed_order, now);
      if (k !== undefined) keys.set(m.id, k);
    }
    if (m.op === "step.reorder" && t) {
      const moved = t.steps.find((x) => x.id === m.sid);
      const shown = orderedSteps(t.steps.filter((x) => x.id !== m.sid));
      const i = insertionIndex(shown, m.position);
      if (moved && i !== null) {
        shown.splice(i, 0, moved);
        const stepKeys = new Map<string, string>();
        let prev: string | null = null;
        for (const x of shown) stepKeys.set(x.id, (prev = orderBetween(prev, null, now)));
        steps.set(m.id, stepKeys);
      }
    }
    const r = applyOptimistic(t, m, overlayCtx);
    if (r === null) work.delete(sid);
    else if (r !== undefined) work.set(sid, r);
  }
  return overlayCtx;
}
