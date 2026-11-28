import type { FeedChange, FeedList, FeedListGroup, FeedTask } from "./feed";
import type { Mutation } from "./mutation";
import { insertionIndex, orderBetween, orderedSteps } from "./order-key";
import { applyOptimistic, mutationTask, type OverlayContext, type PendingContext } from "./overlay";
import { compareListOrder, compareMyDayOrder } from "./smart-lists";

// Entities keep their id beside the feed's data; the feed's `data` has none.
export type MirrorTask = FeedTask & { id: string };
export type MirrorList = FeedList & { id: string };
export type MirrorGroup = FeedListGroup & { id: string };

// The ops whose shown order key depends on other tasks (MirrorStore #standIns).
const STAND_IN_OPS = new Set(["task.create", "myday.add", "task.reorder", "myday.reorder", "step.reorder"]);

// The key between the neighbours a reorder's position names among `shown`
// (display order, the moved task left out); undefined when it names none.
function between<T extends { id: string }>(
  shown: readonly T[], m: Mutation, key: (t: T) => string | null, now: Date,
): string | undefined {
  const i = insertionIndex(shown, m.position);
  if (i === null) return undefined;
  const above = shown[i - 1], below = shown[i];
  return orderBetween(above ? key(above) : null, below ? key(below) : null, now);
}

// "lists" covers both lists and list groups (the sidebar reads them together).
export type StoreKey = { task: string } | "tasks" | "lists";

// In-memory mirror of the feed, read by the UI through useSyncExternalStore.
// A page applies as one batch and notifies each affected key once, after the
// whole page is in, so a 500-change page is one render pass.
//
// Pending edits lie over the mirror: task() and tasks() return each task with
// the outbox's mutations applied in queue order (overlay.ts), so every view,
// smart list and search shows an edit at once. baseTask() and baseTasks() are
// the server's state. The overlay is cached per task and recomputed only for
// the tasks whose edits or base changed.
export class MirrorStore {
  #tasks = new Map<string, MirrorTask>();
  #lists = new Map<string, MirrorList>();
  #groups = new Map<string, MirrorGroup>();
  #baseArr: readonly MirrorTask[] | null = null;
  #taskArr: readonly MirrorTask[] | null = null;
  #listArr: readonly MirrorList[] | null = null;
  #groupArr: readonly MirrorGroup[] | null = null;
  #versions = new Map<string, number>();
  #subs = new Map<string, Set<() => void>>();
  #sealed = false;
  // The outbox's queue, as last given to setPending.
  #pending: readonly Mutation[] = [];
  #ctx: PendingContext | null = null;
  // Each edited task's mutations, in queue order.
  #edits = new Map<string, readonly Mutation[]>();
  // The overlaid task for each sid whose edits change it; null when an edit
  // deletes it. A sid not here shows its base.
  #view = new Map<string, MirrorTask | null>();
  // Step sid -> task sid over the base tasks, built when a step edit needs it.
  #stepIndex: Map<string, string> | null = null;

  static #k(key: StoreKey): string {
    return typeof key === "string" ? key : `task:${key.task}`;
  }

  /**
   * Applies one page. Returns false, changing nothing, once the store is
   * sealed: a page still in flight when the session ended is dropped quietly
   * rather than thrown, because whoever sealed the store has already shown
   * the signed-out state and the page's caller has nothing useful to do.
   */
  applyPage(changes: readonly FeedChange[]): boolean {
    if (this.#sealed) return false;
    const dirty = new Set<string>();
    const taskSids = new Set<string>();
    for (const c of changes) {
      switch (c.kind) {
        case "task":
          if (c.deleted ? this.#tasks.delete(c.id) : (this.#tasks.set(c.id, { id: c.id, ...c.data }), true)) {
            this.#baseArr = this.#taskArr = this.#stepIndex = null;
            taskSids.add(c.id);
            dirty.add("tasks").add(MirrorStore.#k({ task: c.id }));
          }
          break;
        case "list":
          if (c.deleted ? this.#lists.delete(c.id) : (this.#lists.set(c.id, { id: c.id, ...c.data }), true)) {
            this.#listArr = null;
            dirty.add("lists");
          }
          break;
        case "list_group":
          if (c.deleted ? this.#groups.delete(c.id) : (this.#groups.set(c.id, { id: c.id, ...c.data }), true)) {
            this.#groupArr = null;
            dirty.add("lists");
          }
          break;
        // theme_image and app_settings are accepted and ignored: the spike UI
        // doesn't render them yet, so they neither change state nor notify.
        default:
          break;
      }
    }
    // A changed base shows through, or under the edits still pending for it.
    if (taskSids.size > 0 && this.#pending.length > 0) for (const k of this.#refresh(taskSids, false)) dirty.add(k);
    this.#notify(dirty);
    return true;
  }

  /**
   * The outbox's pending mutations, in queue order. The app calls it on every
   * outbox change and when `today` changes. A mutation no longer in the list
   * stops applying (it was answered, or rejected), so the base shows through.
   * Ignored once sealed.
   */
  setPending(mutations: readonly Mutation[], ctx: PendingContext): void {
    if (this.#sealed) return;
    const old = this.#ctx;
    const ctxChanged = old === null || old.today !== ctx.today || old.defaultListId !== ctx.defaultListId;
    this.#pending = mutations;
    this.#ctx = { today: ctx.today, defaultListId: ctx.defaultListId };
    this.#notify(this.#refresh(new Set(), ctxChanged));
  }

  /**
   * Refuses every later page; clear() still works. The page seals the store
   * when the session ends, so a response that lands afterwards can't refill
   * it. There is no unseal: signing in again is a navigation to /auth/login,
   * which loads a fresh page with a fresh store.
   */
  seal(): void {
    this.#sealed = true;
    this.#notify(this.#dropOverlay());
  }

  /**
   * Empties the mirror. Pending edits stay: pull.ts clears before a full
   * resync (a 410), and the outbox still holds them, so a pending create
   * stays on screen and the other edits return as applyPage refills their
   * tasks. Only seal() drops them.
   */
  clear(): void {
    const dirty = new Set<string>(["tasks", "lists"]);
    for (const id of this.#tasks.keys()) dirty.add(MirrorStore.#k({ task: id }));
    for (const id of this.#view.keys()) dirty.add(MirrorStore.#k({ task: id }));
    this.#tasks.clear();
    this.#lists.clear();
    this.#groups.clear();
    this.#view.clear();
    this.#edits = new Map();
    this.#baseArr = this.#taskArr = this.#listArr = this.#groupArr = this.#stepIndex = null;
    for (const k of this.#refresh(new Set(), true)) dirty.add(k);
    this.#notify(dirty);
  }

  /** The task with its pending edits; undefined when absent or pending deletion. */
  task(id: string): MirrorTask | undefined {
    if (this.#view.has(id)) return this.#view.get(id) ?? undefined;
    return this.#tasks.get(id);
  }
  /** The task as the server last sent it. */
  baseTask(id: string): MirrorTask | undefined {
    return this.#tasks.get(id);
  }
  list(id: string): MirrorList | undefined {
    return this.#lists.get(id);
  }
  /** Every task with its pending edits: pending creates in, pending deletes out. */
  tasks(): readonly MirrorTask[] {
    return (this.#taskArr ??= this.#view.size === 0 ? this.baseTasks() : this.#overlaid());
  }
  baseTasks(): readonly MirrorTask[] {
    return (this.#baseArr ??= [...this.#tasks.values()]);
  }
  lists(): readonly MirrorList[] {
    return (this.#listArr ??= [...this.#lists.values()]);
  }
  groups(): readonly MirrorGroup[] {
    return (this.#groupArr ??= [...this.#groups.values()]);
  }

  subscribe(key: StoreKey, cb: () => void): () => void {
    const k = MirrorStore.#k(key);
    let set = this.#subs.get(k);
    if (!set) this.#subs.set(k, (set = new Set()));
    set.add(cb);
    return () => {
      set.delete(cb);
      if (set.size === 0 && this.#subs.get(k) === set) this.#subs.delete(k);
    };
  }

  version(key: StoreKey): number {
    return this.#versions.get(MirrorStore.#k(key)) ?? 0;
  }

  #overlaid(): MirrorTask[] {
    const out: MirrorTask[] = [];
    for (const [id, t] of this.#tasks) {
      const v = this.#view.has(id) ? this.#view.get(id) : t;
      if (v) out.push(v);
    }
    for (const [id, v] of this.#view) if (v && !this.#tasks.has(id)) out.push(v);
    return out;
  }

  // Forgets every pending edit; returns the keys of the tasks that showed one.
  #dropOverlay(): Set<string> {
    const dirty = new Set<string>();
    for (const id of this.#view.keys()) dirty.add(MirrorStore.#k({ task: id }));
    if (dirty.size > 0) dirty.add("tasks");
    this.#pending = [];
    this.#edits = new Map();
    this.#view.clear();
    this.#taskArr = null;
    return dirty;
  }

  #stepParent(stepSid: string): string | undefined {
    if (this.#stepIndex === null) {
      this.#stepIndex = new Map();
      for (const t of this.#tasks.values()) for (const s of t.steps) this.#stepIndex.set(s.id, t.id);
    }
    return this.#stepIndex.get(stepSid);
  }

  // Groups the queue by the task each mutation edits. A step created by an
  // earlier pending mutation is found through that mutation's task_id.
  #group(): Map<string, Mutation[]> {
    const byTask = new Map<string, Mutation[]>();
    const createdSteps = new Map<string, string>();
    for (const m of this.#pending) {
      const sid = mutationTask(m, (s) => createdSteps.get(s) ?? this.#stepParent(s));
      if (sid === undefined) continue;
      if (m.op === "step.create") createdSteps.set(m.sid, sid);
      const list = byTask.get(sid);
      if (list) list.push(m);
      else byTask.set(sid, [m]);
    }
    return byTask;
  }

  // The stand-in order keys of the pending creates, adds and reorders
  // (OverlayContext). Each is computed from the container as the overlay
  // shows it at that point in the queue, so the queue is replayed over the
  // base tasks. A create or add goes above every task (for My Day, every one
  // of today's), across lists, because All and Important sort by `order`
  // across lists. A reorder goes between its new neighbours: for task.reorder
  // the open tasks of its list by `order`, for myday.reorder today's My Day,
  // for step.reorder the task's steps in shown order, where every step gets
  // a key so the order is total. `now` is the mutation's own time.
  #standIns(ctx: PendingContext): OverlayContext {
    const keys = new Map<string, string>(); // mutation id -> order or committed_order
    const steps = new Map<string, ReadonlyMap<string, string>>(); // step.reorder id -> step sid -> order
    const overlayCtx: OverlayContext = { ...ctx, orderKey: (m) => keys.get(m.id), stepKeys: (m) => steps.get(m.id) };
    if (!this.#pending.some((m) => STAND_IN_OPS.has(m.op))) return overlayCtx;
    const work = new Map(this.#tasks);
    const createdSteps = new Map<string, string>();
    const top = (get: (t: MirrorTask) => string | null, holds: (t: MirrorTask) => boolean) => {
      let max: string | null = null;
      for (const t of work.values()) {
        const k = get(t);
        if (k !== null && holds(t) && (max === null || k > max)) max = k;
      }
      return max;
    };
    for (const m of this.#pending) {
      const sid = mutationTask(m, (s) => createdSteps.get(s) ?? this.#stepParent(s));
      if (sid === undefined) continue;
      if (m.op === "step.create") createdSteps.set(m.sid, sid);
      const now = new Date(Date.parse(m.at) || 0);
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
          .filter((x) => x.id !== sid && x.my_day.committed_day === ctx.today && !this.#inReferenceList(x))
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

  #inReferenceList(t: MirrorTask): boolean {
    return t.list_id !== null && this.#lists.get(t.list_id)?.sync === "reference";
  }

  // Recomputes the overlaid tasks whose edits changed, whose base changed
  // (baseDirty), that depend on a stand-in key, or all of them when the
  // context changed. Returns the keys to notify: a task's key only when what
  // it shows changed, and "tasks" with any of them.
  #refresh(baseDirty: ReadonlySet<string>, ctxChanged: boolean): Set<string> {
    const dirty = new Set<string>();
    const ctx = this.#ctx;
    if (ctx === null) return dirty;
    const old = this.#edits;
    const next = this.#group();
    this.#edits = next;
    const overlayCtx = this.#standIns(ctx);

    const candidates = new Set<string>();
    for (const sid of old.keys()) if (!next.has(sid)) candidates.add(sid);
    for (const [sid, ms] of next) {
      const prev = old.get(sid);
      const same = prev !== undefined && prev.length === ms.length && prev.every((m, i) => m === ms[i]);
      if (!same || ctxChanged || baseDirty.has(sid) || ms.some((m) => STAND_IN_OPS.has(m.op))) candidates.add(sid);
    }

    for (const sid of candidates) {
      const base = this.#tasks.get(sid);
      const had = this.#view.has(sid);
      const before = had ? (this.#view.get(sid) ?? undefined) : base;
      let shown: MirrorTask | null | undefined = base;
      for (const m of next.get(sid) ?? []) {
        if (shown === null) break;
        const r = applyOptimistic(shown, m, overlayCtx);
        if (r !== undefined) shown = r;
      }
      const after = shown ?? undefined;
      if (shown === base) this.#view.delete(sid);
      else if (had && JSON.stringify(after) === JSON.stringify(before)) continue; // same content: keep the object
      else this.#view.set(sid, shown ?? null);
      if (after !== before || baseDirty.has(sid)) {
        dirty.add(MirrorStore.#k({ task: sid })).add("tasks");
        this.#taskArr = null;
      }
    }
    return dirty;
  }

  #notify(dirty: ReadonlySet<string>): void {
    for (const k of dirty) this.#versions.set(k, (this.#versions.get(k) ?? 0) + 1);
    for (const k of dirty) for (const cb of [...(this.#subs.get(k) ?? [])]) cb();
  }
}
