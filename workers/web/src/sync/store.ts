import type { FeedAppSettings, FeedChange, FeedList, FeedListGroup, FeedTask, FeedThemeImage } from "./feed";
import type { Mutation } from "./mutation";
import { applyOptimistic, type PendingContext } from "./overlay";
import { overlayLists, type ListView } from "./overlay-lists";
import { groupByTask, STAND_IN_OPS, standIns } from "./replay";

// Entities keep their id beside the feed's data; the feed's `data` has none.
export type MirrorTask = FeedTask & { id: string };
export type MirrorList = FeedList & { id: string };
export type MirrorGroup = FeedListGroup & { id: string };
export type MirrorThemeImage = FeedThemeImage & { id: string };

const NONE: ReadonlySet<string> = new Set();

// "lists" covers both lists and list groups (the sidebar reads them together).
export type StoreKey = { task: string } | "tasks" | "lists" | "adapters";

/** One entry of /sync/info's `adapters` (SYNC-API 5.8) as far as the views need it. */
export interface AdapterSummary {
  id: string;
  name: string;
  /** off, enabling, active, paused, error or removing; the app shows nothing for an adapter that isn't active. */
  state: string;
  /** The task fields the adapter keeps in step with its source: from title, body, due and status. */
  synced_fields: readonly string[];
  /** A short code for what needs the owner (SYNC-API 5.8), or null; absent reads as null. */
  problem?: string | null;
}

// In-memory mirror of the feed, read by the UI through useSyncExternalStore.
// A page applies as one batch and notifies each affected key once, after the
// whole page is in, so a 500-change page is one render pass.
//
// Pending edits lie over the mirror: task() and tasks() return each task with
// the outbox's mutations applied in queue order (overlay.ts), so every view,
// smart list and search shows an edit at once. baseTask() and baseTasks() are
// the server's state. The overlay is cached per task and recomputed only for
// the tasks whose edits or base changed. Lists and groups work the same way
// (overlay-lists.ts): list(), lists() and groups() show pending list and group
// ops, baseLists() and baseGroups() don't, and tasks of a list pending
// deletion are hidden.
export class MirrorStore {
  #tasks = new Map<string, MirrorTask>();
  #lists = new Map<string, MirrorList>();
  #groups = new Map<string, MirrorGroup>();
  // Kept for the export (archive.ts) only: no view shows them, so a change to
  // them notifies nothing. The web app sends no theme_image or settings op,
  // so they have no overlay.
  #themeImages = new Map<string, MirrorThemeImage>();
  #appSettings = new Map<string, FeedAppSettings>();
  #adapters: readonly AdapterSummary[] = [];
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
  // Step and attachment sid -> task sid over the base tasks, built when an edit needs it.
  #childIndex: Map<string, string> | null = null;
  // The lists and groups with their pending ops; null when none is pending.
  #listView: ListView | null = null;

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
    let listsChanged = false;
    for (const c of changes) {
      switch (c.kind) {
        case "task":
          // A row saved before the feed carried `source` has no such key; the views read null.
          if (c.deleted ? this.#tasks.delete(c.id) : (this.#tasks.set(c.id, { id: c.id, ...c.data, source: c.data.source ?? null }), true)) {
            this.#baseArr = this.#taskArr = this.#childIndex = null;
            taskSids.add(c.id);
            dirty.add("tasks").add(MirrorStore.#k({ task: c.id }));
          }
          break;
        case "list":
          if (c.deleted ? this.#lists.delete(c.id) : (this.#lists.set(c.id, { id: c.id, ...c.data }), true)) {
            this.#listArr = null;
            listsChanged = true;
          }
          break;
        case "list_group":
          if (c.deleted ? this.#groups.delete(c.id) : (this.#groups.set(c.id, { id: c.id, ...c.data }), true)) {
            this.#groupArr = null;
            listsChanged = true;
          }
          break;
        // Kept, but no view renders them, so they notify nothing.
        case "theme_image":
          if (c.deleted) this.#themeImages.delete(c.id);
          else this.#themeImages.set(c.id, { id: c.id, ...c.data });
          break;
        case "app_settings":
          if (c.deleted) this.#appSettings.delete(c.id);
          else this.#appSettings.set(c.id, c.data);
          break;
      }
    }
    if (listsChanged) {
      dirty.add("lists");
      for (const k of this.#refreshLists()) dirty.add(k);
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
    const ctxChanged = old === null || old.today !== ctx.today || old.defaultListId !== ctx.defaultListId ||
      (old.dueTodayInMyDay === true) !== (ctx.dueTodayInMyDay === true);
    this.#pending = mutations;
    this.#ctx = { today: ctx.today, defaultListId: ctx.defaultListId, dueTodayInMyDay: ctx.dueTodayInMyDay === true };
    const dirty = this.#refreshLists();
    for (const k of this.#refresh(new Set(), ctxChanged)) dirty.add(k);
    this.#notify(dirty);
  }

  /** true once seal() has run: the session ended, or the tab handed its data to another. */
  get sealed(): boolean {
    return this.#sealed;
  }

  /**
   * Refuses every later page; clear() still works. The page seals the store
   * when the session ends, so a response that lands afterwards can't refill
   * it. There is no unseal: signing in again is a navigation to /auth/login,
   * which loads a fresh page with a fresh store.
   */
  seal(): void {
    this.#sealed = true;
    const dirty = this.#dropOverlay();
    if (this.#adapters.length > 0) {
      this.#adapters = [];
      dirty.add("adapters");
    }
    this.#notify(dirty);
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
    this.#themeImages.clear();
    this.#appSettings.clear();
    this.#view.clear();
    this.#edits = new Map();
    this.#baseArr = this.#taskArr = this.#listArr = this.#groupArr = this.#childIndex = null;
    for (const k of this.#refreshLists()) dirty.add(k);
    for (const k of this.#refresh(new Set(), true)) dirty.add(k);
    this.#notify(dirty);
  }

  /** The task with its pending edits; undefined when absent or pending deletion. */
  task(id: string): MirrorTask | undefined {
    const t = this.#view.has(id) ? (this.#view.get(id) ?? undefined) : this.#tasks.get(id);
    return t !== undefined && this.#hidden(t) ? undefined : t;
  }
  /** The task as the server last sent it. */
  baseTask(id: string): MirrorTask | undefined {
    return this.#tasks.get(id);
  }
  /** The list with its pending edits; undefined when absent or pending deletion. */
  list(id: string): MirrorList | undefined {
    return this.#listView !== null ? this.#listView.byId.get(id) : this.#lists.get(id);
  }
  /** Every task with its pending edits: pending creates in, pending deletes out. */
  tasks(): readonly MirrorTask[] {
    if (this.#taskArr === null) {
      const all = this.#view.size === 0 ? this.baseTasks() : this.#overlaid();
      this.#taskArr = this.#hiddenLists().size === 0 ? all : all.filter((t) => !this.#hidden(t));
    }
    return this.#taskArr;
  }
  baseTasks(): readonly MirrorTask[] {
    return (this.#baseArr ??= [...this.#tasks.values()]);
  }
  /** Every list with its pending edits: pending creates in, pending deletes out. */
  lists(): readonly MirrorList[] {
    return this.#listView?.lists ?? this.baseLists();
  }
  baseLists(): readonly MirrorList[] {
    return (this.#listArr ??= [...this.#lists.values()]);
  }
  /** Every group with its pending edits. */
  groups(): readonly MirrorGroup[] {
    return this.#listView?.groups ?? this.baseGroups();
  }
  baseGroups(): readonly MirrorGroup[] {
    return (this.#groupArr ??= [...this.#groups.values()]);
  }

  /** Every theme image (SYNC-API 4.9) as the server last sent it. */
  themeImages(): readonly MirrorThemeImage[] {
    return [...this.#themeImages.values()];
  }
  /** The account's app settings (the smart lists' themes); null when the feed has sent none. There is one per account. */
  appSettings(): FeedAppSettings | null {
    return this.#appSettings.values().next().value ?? null;
  }

  /** The adapters /sync/info lists; empty until a load has read it. Server info, not feed rows: clear() keeps it. */
  adapters(): readonly AdapterSummary[] {
    return this.#adapters;
  }

  /** Replaces the adapters list and notifies "adapters" only when it changed. Ignored once sealed. */
  setAdapters(next: readonly AdapterSummary[]): void {
    if (this.#sealed) return;
    const same =
      next.length === this.#adapters.length &&
      next.every((a, i) => {
        const b = this.#adapters[i]!;
        return (
          a.id === b.id && a.name === b.name && a.state === b.state && (a.problem ?? null) === (b.problem ?? null) && a.synced_fields.join("\0") === b.synced_fields.join("\0")
        );
      });
    if (same) return;
    this.#adapters = next.map((a) => ({ id: a.id, name: a.name, state: a.state, synced_fields: [...a.synced_fields], problem: a.problem ?? null }));
    this.#notify(new Set(["adapters"]));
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
    for (const k of this.#refreshLists()) dirty.add(k);
    return dirty;
  }

  #hiddenLists(): ReadonlySet<string> {
    return this.#listView?.hidden ?? NONE;
  }
  #hidden(t: MirrorTask): boolean {
    return t.list_id !== null && this.#hiddenLists().has(t.list_id);
  }

  // Replays the pending list and group ops over the base (overlay-lists.ts).
  // Returns "lists" when what lists() or groups() show changed, and the keys
  // of the tasks a list deletion hides or shows again, with "tasks". A changed
  // sync setting also notifies "tasks": smart lists leave out reference lists.
  #refreshLists(): Set<string> {
    const dirty = new Set<string>();
    const before = { lists: this.lists(), groups: this.groups(), hidden: this.#hiddenLists() };
    const same = (a: readonly unknown[], b: readonly unknown[]) => a === b || JSON.stringify(a) === JSON.stringify(b);
    const next = overlayLists(this.#lists, this.#groups, this.#pending);
    // Keep the arrays already handed out when their content is unchanged, so
    // callers that compare by identity don't re-render.
    if (next !== null && this.#listView !== null) {
      if (same(before.lists, next.lists)) {
        next.lists = before.lists;
        next.byId = this.#listView.byId; // the same objects as those lists
      }
      if (same(before.groups, next.groups)) next.groups = before.groups;
    }
    this.#listView = next;
    const after = { lists: this.lists(), groups: this.groups(), hidden: this.#hiddenLists() };
    if (!same(before.lists, after.lists) || !same(before.groups, after.groups)) dirty.add("lists");
    const syncOf = (ls: readonly MirrorList[]) => JSON.stringify(ls.map((l) => [l.id, l.sync]));
    if (before.lists !== after.lists && syncOf(before.lists) !== syncOf(after.lists)) dirty.add("tasks");
    const flipped = new Set<string>();
    for (const id of before.hidden) if (!after.hidden.has(id)) flipped.add(id);
    for (const id of after.hidden) if (!before.hidden.has(id)) flipped.add(id);
    if (flipped.size > 0) {
      this.#taskArr = null;
      dirty.add("tasks");
      const shown = this.#view.size === 0 ? this.baseTasks() : this.#overlaid();
      for (const t of shown) if (t.list_id !== null && flipped.has(t.list_id)) dirty.add(MirrorStore.#k({ task: t.id }));
    }
    return dirty;
  }

  // The task holding a step or attachment: step edits and attachment.delete
  // name only their own sid.
  #childParent(sid: string): string | undefined {
    if (this.#childIndex === null) {
      this.#childIndex = new Map();
      for (const t of this.#tasks.values()) {
        for (const s of t.steps) this.#childIndex.set(s.id, t.id);
        for (const a of t.attachments) this.#childIndex.set(a.id, t.id);
      }
    }
    return this.#childIndex.get(sid);
  }

  #inReferenceList(t: MirrorTask): boolean {
    return t.list_id !== null && this.list(t.list_id)?.sync === "reference";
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
    const next = groupByTask(this.#pending, (s) => this.#childParent(s));
    this.#edits = next;
    const overlayCtx = standIns(
      { pending: this.#pending, tasks: this.#tasks, stepParent: (s) => this.#childParent(s), inReferenceList: (t) => this.#inReferenceList(t) },
      ctx,
    );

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
