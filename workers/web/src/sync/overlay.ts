import type { FeedStep, FeedTask } from "./feed";
import type { Mutation } from "./mutation";
import { orderBetween } from "./order-key";
import type { MirrorTask } from "./store";

// Optimistic edits: what a pending mutation looks like on screen before the
// server answers. The overlay only displays; the server decides the real
// values, and a pull replaces them (SYNC-API §5, §6).

export interface PendingContext {
  // The owner's today (loader.today(), the server's TIMEZONE), never the device date.
  today: string;
  // Where a task.create without a list_id goes.
  defaultListId: string;
  // Whether My Day also shows open tasks due today (SYNC-API 4.10), which sets
  // the neighbours a pending myday.reorder is placed among. Off when absent.
  dueTodayInMyDay?: boolean;
}

export interface OverlayContext extends PendingContext {
  // The stand-in order key the store computed for this mutation: the task's
  // `order` (task.create, task.reorder) or its `committed_order` (myday.add,
  // myday.reorder). The store supplies it, because only it sees the
  // neighbours. Without it a create or add shows at `now` (orderBetween with
  // no neighbours) and a reorder shows nothing.
  orderKey?: (m: Mutation) => string | undefined;
  // For step.reorder: a stand-in `order` for every step of the task, by step
  // sid, so the steps' shown order is total.
  stepKeys?: (m: Mutation) => ReadonlyMap<string, string> | undefined;
}

// The task, step and attachment-delete ops the overlay shows. List and group
// ops are shown by overlay-lists.ts; the link, theme image and settings ops
// are left to the server's answer. An upload isn't a mutation (SYNC-API 5.6):
// the page lists it beside the task's files (app/uploads.ts).
const TASK_OPS = new Set([
  "task.create", "task.update", "task.delete", "task.move", "task.reorder", "myday.add", "myday.remove", "myday.reorder",
]);
const STEP_OPS = new Set(["step.create", "step.update", "step.delete", "step.reorder"]);

/**
 * The task a mutation edits, when the overlay shows that op; else undefined.
 * `childParent` finds the task holding a step or attachment sid (sids are
 * unique across kinds, so one index serves both).
 */
export function mutationTask(m: Mutation, childParent: (sid: string) => string | undefined): string | undefined {
  if (TASK_OPS.has(m.op)) return m.sid;
  if (m.op === "step.create") return str(m.fields?.["task_id"]);
  if (STEP_OPS.has(m.op) || m.op === "attachment.delete") return childParent(m.sid);
  return undefined;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const has = (f: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(f, k);

// The task.update fields of §5.2, copied as sent. A value of the wrong shape
// would be rejected by the server; showing it until then is harmless.
const TASK_FIELDS = [
  "title", "body", "status", "completed_at", "importance", "due", "start", "reminder", "categories", "recurrence",
] as const satisfies readonly (keyof FeedTask)[];

function withFields(t: MirrorTask, f: Record<string, unknown>, today: string): MirrorTask {
  const out: MirrorTask = { ...t };
  const target = out as unknown as Record<string, unknown>;
  for (const k of TASK_FIELDS) if (has(f, k)) target[k] = f[k];
  if (has(f, "status")) {
    // The app sends completion without completed_at; the server stamps the
    // owner's date (§6), which is today in the owner's zone.
    // Completing a task that is already completed keeps its date (§6).
    if (f["status"] !== "completed") out.completed_at = null;
    else out.completed_at = str(f["completed_at"]) ?? (t.status === "completed" ? t.completed_at : null) ?? today;
  }
  return out;
}

function newTask(m: Mutation, ctx: OverlayContext): MirrorTask {
  const f = m.fields ?? {};
  const blank: MirrorTask = {
    id: m.sid,
    list_id: str(f["list_id"]) ?? ctx.defaultListId,
    title: "",
    status: "notStarted",
    body: null,
    importance: "normal",
    categories: [],
    due: null,
    start: null,
    reminder: { on: false, at: null },
    completed_at: null,
    recurrence: null,
    created_at: m.at,
    modified_at: m.at,
    order: ctx.orderKey?.(m) ?? alone(m),
    my_day: { committed_day: null, committed_order: null, postponed_day: null },
    subresources_complete: true,
    steps: [],
    links: [],
    attachments: [],
    source: null,
  };
  return withFields(blank, { status: "notStarted", ...f }, ctx.today);
}

// The key a create or add takes when the store gave none: the top of an empty
// container.
const alone = (m: Mutation): string => orderBetween(null, null, new Date(Date.parse(m.at) || 0));

function withStep(t: MirrorTask, m: Mutation, ctx: OverlayContext): MirrorTask | undefined {
  const f = m.fields ?? {};
  if (m.op === "step.create") {
    // Already in the mirror: the server applied it and a pull brought it.
    if (t.id !== str(f["task_id"]) || t.steps.some((s) => s.id === m.sid)) return undefined;
    const checked = f["checked"] === true;
    const s: FeedStep = {
      id: m.sid,
      title: str(f["title"]) ?? null,
      checked,
      checked_at: checked ? m.at : null,
      created_at: m.at,
      order: null, // unordered steps show oldest first, so a new one is last
    };
    return { ...t, steps: [...t.steps, s] };
  }
  const i = t.steps.findIndex((s) => s.id === m.sid);
  if (i < 0) return undefined;
  if (m.op === "step.delete") return { ...t, steps: t.steps.filter((s) => s.id !== m.sid) };
  if (m.op === "step.reorder") {
    const keys = ctx.stepKeys?.(m);
    if (keys === undefined) return undefined;
    return { ...t, steps: t.steps.map((s) => ({ ...s, order: keys.get(s.id) ?? s.order })) };
  }
  const old = t.steps[i]!;
  const s: FeedStep = { ...old };
  if (has(f, "title")) s.title = str(f["title"]) ?? null;
  if (has(f, "checked")) {
    s.checked = f["checked"] === true;
    s.checked_at = s.checked ? (old.checked_at ?? m.at) : null;
  }
  const steps = [...t.steps];
  steps[i] = s;
  return { ...t, steps };
}

/**
 * One pending mutation applied to the task it edits. Returns the new task,
 * null when the mutation deletes it, and undefined when the mutation isn't
 * this task's (or is an op the overlay doesn't show), so the caller keeps
 * what it had. `base` is undefined for a task the mirror doesn't hold; only
 * a task.create makes one. Pure: `base` is never changed.
 */
export function applyOptimistic(
  base: MirrorTask | undefined,
  m: Mutation,
  ctx: OverlayContext,
): MirrorTask | null | undefined {
  if (STEP_OPS.has(m.op)) return base === undefined ? undefined : withStep(base, m, ctx);
  if (m.op === "attachment.delete") {
    if (base === undefined || !base.attachments.some((a) => a.id === m.sid)) return undefined;
    return { ...base, attachments: base.attachments.filter((a) => a.id !== m.sid) };
  }
  if (!TASK_OPS.has(m.op)) return undefined;
  if (base === undefined) return m.op === "task.create" ? newTask(m, ctx) : undefined;
  if (base.id !== m.sid) return undefined;
  const f = m.fields ?? {};
  switch (m.op) {
    case "task.create":
      return undefined; // already in the mirror: the server's copy wins
    case "task.update":
      return withFields(base, f, ctx.today);
    case "task.delete":
      return null;
    case "task.move": {
      const listId = str(f["list_id"]);
      return listId === undefined ? undefined : { ...base, list_id: listId };
    }
    case "task.reorder": {
      const k = ctx.orderKey?.(m);
      return k === undefined ? undefined : { ...base, order: k };
    }
    case "myday.add":
      // 3a only adds to the top, so the overlay shows the top and ignores `position`.
      return {
        ...base,
        my_day: { ...base.my_day, committed_day: ctx.today, committed_order: ctx.orderKey?.(m) ?? alone(m) },
      };
    case "myday.remove": {
      // `postponed_day` is how To Do takes a task that is only due today out of My Day (§5.2).
      const postponed = m.fields?.["postponed_day"];
      return {
        ...base,
        my_day: { ...base.my_day, committed_day: null, ...(typeof postponed === "string" ? { postponed_day: postponed } : {}) },
      };
    }
    case "myday.reorder": {
      const k = ctx.orderKey?.(m);
      return k === undefined ? undefined : { ...base, my_day: { ...base.my_day, committed_order: k } };
    }
    default:
      return undefined;
  }
}
