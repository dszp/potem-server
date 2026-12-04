// Outbound, Potem to Ninety (spec "Potem to Ninety", plan Task 17). The only
// code that may write to Ninety, and only for the fields the owner lists in
// `writes`:
//   off       nothing is read or planned.
//   dry_run   every write that would be sent is worked out, recorded in meta
//             (PLANNED_META: the last 50, to-do id, field names and reason,
//             never a title or text) and logged the same way; no client that
//             can write is asked for.
//   a list    those fields are sent with PATCH /todos/{id}. The client that
//             can write (allowWrites set) is asked for here and nowhere else
//             (outbound.test.ts scans the tree), and each PATCH carries only
//             fields still listed when it is sent.
//
// What reads as the owner's edit. Outbound pulls the adapter's feed with a
// cursor of its own (OUTBOUND_FEED_META), so it sees each changed task once.
// A field counts as edited when hashPotem(task)[f] differs from the
// snapshot's potem[f]. That hash is always taken from the task as the feed
// returned it after the adapter's own write (the readback rule, snapshot.ts),
// never compared with Ninety's side, so a body the server or Graph rewrote,
// or one that differs from Ninety's only in escaping, is never sent back.
//
// Turning a field on. When `writes` changes, every to-do snapshot's potem[f]
// for each newly enabled field is set to the task's value now and
// baseline_ms[f] to now, before anything is planned, so only edits made
// afterwards are sent. The pass after a change pulls from no cursor to see
// every task; a snapshot whose task isn't in that pull gets UNREAD, and takes
// its value the first time it is seen. (So "after baseline_ms" is enforced by
// the reset rather than by comparing the server's modified_at with this
// clock.) Enabling `archived` marks the owner_deleted snapshots that exist
// then as planned, so a delete made earlier is never archived.
//
// What is never planned: rocks and milestones (one way, rocks.ts); snapshots
// that are released, missing, deleted_by_adapter (removal, an inbound
// delete) or a step; a task outside the adapter's scope lists (moved out of
// every mapped list); anything while the adapter is removing. An owner
// delete plans archived: true once, only for an owner_deleted snapshot
// (feed.ts wasDeleted: a deletion record, a 404, its list still in the feed),
// whose list is still in the feed, whose to-do no other task now owns (a
// copy-move), and whose to-do is still the token user's and not archived.
//
// Conflicts: a field Ninety changed since the snapshot too is not sent;
// Ninety wins (inbound writes its value) and the conflict is logged.
//
// writes_gen and the dry run. saveSettings (lifecycle.ts) bumps WRITES_GEN_META
// whenever `writes` changes. A dry_run pass that pulled from no cursor and
// finished records the generation it ran under in DRY_RUN_DONE_META; a field
// list is accepted only while that equals the current generation and writes
// is dry_run (lifecycle.ts dryRunCompleted).

import { BudgetExhausted } from "./budget";
import { NinetyError, type NinetyClient } from "@potem/ninety/client";
import type { NinetyTodo, UpdateTodo } from "@potem/ninety/types";
import { FEED_META, type Mirror } from "./feed";
import { ADAPTER, STATE_META } from "./ids";
import { IDENTITY_META, readOwnTodos, type Identity } from "./identity";
import { htmlToMarkdown, markdownToHtml } from "./markdown";
import { WRITE_FIELDS, type AdapterStore, type FeedTask, type Logger, type NinetyFactory, type PotemApi, type Snapshot, type SyncedField, type WriteField, type Writes } from "./ports";
import { CredentialRevoked, PotemError } from "./potem-api";
import { errorCode } from "./results";
import { hashNinety, hashPotem } from "./snapshot";

export const WRITES_GEN_META = "writes_gen";
export const DRY_RUN_DONE_META = "dry_run_done";
export const PLANNED_META = "outbound:planned";
const SEEN_META = "outbound:writes";
const OUTBOUND_FEED_META = "outbound:feed";
const PLANNED_MAX = 50;
const MAX_RESETS = 2;
// A field's potem hash not read since the field was enabled.
const UNREAD = "";

export interface OutboundDeps {
  store: AdapterStore;
  potem: PotemApi;
  ninety: NinetyFactory;
  token: string;
  now: Date;
  log: Logger;
}

export interface PlannedWrite {
  todoId: string;
  fields: (keyof UpdateTodo)[];
  patch: UpdateTodo;
  reason: "owner_edit" | "owner_deleted";
}

export interface OutboundResult {
  planned: PlannedWrite[];
  sent: number;
  conflicts: number;
  // Codes and ids only.
  errors: string[];
  // credential_revoked: the server refused the adapter's credential.
  // token_refused: Ninety answered 401.
  stopped?: "credential_revoked" | "token_refused";
}

type EditField = Exclude<WriteField, "archived">;
const EDIT_FIELDS: readonly EditField[] = ["title", "body", "due", "completed"];
const NINETY_KEY: Record<WriteField, keyof UpdateTodo> = { title: "title", body: "description", due: "dueDate", completed: "completed", archived: "archived" };
const TRANSIENT = new Set(["server", "network", "rate_limited", "bad_response"]);

// How `writes` enables a field: planned only (dry), planned and sent, or not.
function enabledAs(w: Writes, f: WriteField): "dry" | "send" | null {
  if (w === "dry_run") return "dry";
  if (Array.isArray(w) && w.includes(f)) return "send";
  return null;
}

const writesKey = (w: Writes) => JSON.stringify(Array.isArray(w) ? [...w].sort() : w);
const todoIdOf = (s: Snapshot) => s.id.slice("todo-".length);

/** The dry run's recorded writes, oldest first: the last PLANNED_MAX, ids and field names only. */
export interface PlannedRecord {
  todo: string;
  fields: string[];
  reason: "owner_edit" | "owner_deleted";
  at: string;
}

export async function plannedRecords(store: AdapterStore): Promise<PlannedRecord[]> {
  return (await readJson<PlannedRecord[]>(store, PLANNED_META)) ?? [];
}

async function readJson<T>(store: AdapterStore, key: string): Promise<T | null> {
  const raw = await store.getMeta(key);
  return raw ? (JSON.parse(raw) as T) : null;
}

export async function writesGen(store: AdapterStore): Promise<number> {
  return Number(await store.getMeta(WRITES_GEN_META)) || 0;
}

// The task's note as Ninety's description: Markdown to HTML.
function noteHtml(t: FeedTask): string {
  if (!t.body) return "";
  const md = t.body.type.toLowerCase() === "html" ? htmlToMarkdown(t.body.content) : t.body.content;
  return markdownToHtml(md);
}

// The new date on the to-do's own time of day, so only the date moves.
function dueOn(current: string | null | undefined, date: string): string {
  const time = /^\d{4}-\d{2}-\d{2}(T.+)$/.exec(current ?? "")?.[1];
  return `${date}${time ?? "T00:00:00.000Z"}`;
}

interface Pulled {
  tasks: Map<string, FeedTask>;
  cursor: string | null;
  full: boolean;
}

// Pulls the adapter's feed to its end from `cursor`; the latest record of
// each task. A 410 starts over from no cursor.
async function pull(potem: PotemApi, cursor: string | null): Promise<Pulled> {
  const tasks = new Map<string, FeedTask>();
  let full = cursor === null;
  for (let resets = 0; ; ) {
    const page = await potem.changes(cursor);
    if ("reset" in page) {
      if (++resets > MAX_RESETS) throw new PotemError(410, "cursor_reset_loop");
      cursor = null;
      full = true;
      tasks.clear();
      continue;
    }
    for (const c of page.changes) {
      if (c.kind !== "task") continue;
      const sid = c.id.toLowerCase();
      if (c.deleted) tasks.delete(sid);
      else tasks.set(sid, c.data);
    }
    cursor = page.cursor;
    if (!page.has_more) return { tasks, cursor, full };
  }
}

interface Edit {
  snap: Snapshot;
  task: FeedTask;
  fields: EditField[];
}

class OutboundRun {
  readonly result: OutboundResult = { planned: [], sent: 0, conflicts: 0, errors: [] };
  private writer: NinetyClient | null = null;

  constructor(private readonly d: OutboundDeps) {}

  async run(): Promise<void> {
    const { store } = this.d;
    if ((await store.getMeta(STATE_META)) === "removing") return;
    const { settings } = await store.getSettings();
    const writes = settings.writes;
    const gen = await writesGen(store);
    const seen = (await readJson<{ gen: number; writes: Writes }>(store, SEEN_META)) ?? { gen: -1, writes: "off" as Writes };
    const writesChanged = seen.gen !== gen || writesKey(seen.writes) !== writesKey(writes);
    const markSeen = () => store.putMeta(SEEN_META, JSON.stringify({ gen, writes }));
    if (writes === "off") {
      if (writesChanged) await markSeen();
      return;
    }

    const feed = (await readJson<{ cursor: string | null; recheck: string[] }>(store, OUTBOUND_FEED_META)) ?? { cursor: null, recheck: [] };
    const pulled = await pull(this.d.potem, writesChanged ? null : feed.cursor);
    // Another generation: writes changed and may have changed back since the
    // last pass (on to off to on), so every enabled field starts afresh.
    if (writesChanged) await this.rebase(seen.gen === gen ? seen.writes : "off", writes, pulled.tasks);

    const mirror = (await readJson<Mirror>(store, FEED_META)) ?? { lists: {}, tasks: {} };
    const todoSnaps = (await store.snapshots()).filter((s) => s.kind === "todo" && !s.step);
    const byTask = new Map(todoSnaps.map((s) => [s.task_sid, s]));

    const edits: Edit[] = [];
    for (const sid of new Set([...pulled.tasks.keys(), ...feed.recheck])) {
      const snap = byTask.get(sid);
      if (!snap || snap.state !== "live" || snap.missing) continue;
      const task = pulled.tasks.get(sid) ?? (await this.d.potem.task(sid));
      const edit = task ? await this.ownerEdit(snap, task, writes, mirror) : null;
      if (edit) edits.push(edit);
    }
    const deletions = enabledAs(writes, "archived") ? await this.ownerDeletes(todoSnaps, mirror) : [];

    const recheck: string[] = [];
    if (edits.length || deletions.length) await this.plan(edits, deletions, writes, recheck);

    await store.putMeta(OUTBOUND_FEED_META, JSON.stringify({ cursor: pulled.cursor, recheck }));
    if (writesChanged) await markSeen();
    // A finished dry run that saw every task without an error, with writes
    // unchanged since it began.
    if (writes === "dry_run" && pulled.full && this.result.errors.length === 0 && (await writesGen(store)) === gen && (await store.getSettings()).settings.writes === "dry_run") {
      await store.putMeta(DRY_RUN_DONE_META, String(gen));
    }
  }

  // The baseline for each field `next` enables that `prev` didn't (or
  // enabled the other way): only edits made from now on count.
  private async rebase(prev: Writes, next: Writes, tasks: Map<string, FeedTask>): Promise<void> {
    const fields = WRITE_FIELDS.filter((f) => enabledAs(next, f) !== null && enabledAs(next, f) !== enabledAs(prev, f));
    if (fields.length === 0) return;
    const at = this.d.now.getTime();
    for (const s of await this.d.store.snapshots()) {
      if (s.kind !== "todo" || s.step) continue;
      const task = tasks.get(s.task_sid);
      const now = task ? hashPotem(task) : null;
      const next: Snapshot = { ...s, potem: { ...s.potem }, baseline_ms: { ...s.baseline_ms } };
      for (const f of fields) {
        if (f === "archived") {
          if (s.state === "owner_deleted") next.archived_planned = true;
          continue;
        }
        next.potem[f] = now ? now[f] : UNREAD;
        next.baseline_ms[f] = at;
      }
      await this.d.store.putSnapshot(next);
    }
  }

  // The fields of `task` the owner changed since the snapshot, among those
  // `writes` enables.
  private async ownerEdit(snap: Snapshot, task: FeedTask, writes: Writes, mirror: Pick<Mirror, "lists">): Promise<Edit | null> {
    // Ownership is the task_source row, which the feed shows as source.
    if (task.source?.adapter !== ADAPTER || task.source.external_id !== todoIdOf(snap)) return null;
    const list = task.list_id?.toLowerCase();
    // Moved out of every mapped list: removed from the sync while it is there.
    if (!list || !mirror.lists[list]) return null;
    const now = hashPotem(task);
    const fields: EditField[] = [];
    const unread: SyncedField[] = [];
    for (const f of EDIT_FIELDS) {
      if (!enabledAs(writes, f)) continue;
      if (snap.potem[f] === UNREAD) unread.push(f);
      else if (now[f] !== snap.potem[f]) fields.push(f);
    }
    if (unread.length) {
      const next: Snapshot = { ...snap, potem: { ...snap.potem } };
      for (const f of unread) next.potem[f] = now[f];
      await this.d.store.putSnapshot(next);
    }
    return fields.length ? { snap, task, fields } : null;
  }

  private async ownerDeletes(snaps: Snapshot[], mirror: Pick<Mirror, "lists" | "tasks">): Promise<Snapshot[]> {
    const out: Snapshot[] = [];
    for (const s of snaps) {
      if (s.state !== "owner_deleted" || s.archived_planned) continue;
      // Its list left the feed (excluded, out of scope): nothing, for now.
      if (!mirror.lists[s.list_sid]) continue;
      const id = todoIdOf(s);
      // Another task holds the to-do now (a copy-move): not a delete.
      if (Object.values(mirror.tasks).some((m) => m.owner === ADAPTER && m.external_id === id)) {
        this.d.log("outbound_copy_move", { todo: id });
        await this.d.store.putSnapshot({ ...s, archived_planned: true });
        continue;
      }
      out.push(s);
    }
    return out;
  }

  private async plan(edits: Edit[], deletions: Snapshot[], writes: Writes, recheck: string[]): Promise<void> {
    const { store, log } = this.d;
    const identity = await readJson<Identity>(store, IDENTITY_META);
    if (!identity) {
      this.result.errors.push("identity_unknown");
      return;
    }
    const todos = new Map((await readOwnTodos(this.d.ninety(this.d.token))).map((t) => [t.id, t]));
    const mine = (id: string): NinetyTodo | null => {
      const t = todos.get(id);
      return t && t.userId === identity.userId && !t.archived ? t : null;
    };

    for (const e of edits) {
      const id = todoIdOf(e.snap);
      const todo = mine(id);
      if (!todo) {
        log("outbound_skipped", { todo: id, reason: "not_the_users" });
        continue;
      }
      const theirs = hashNinety(todo, []);
      const patch: UpdateTodo = {};
      const fields: WriteField[] = [];
      for (const f of e.fields) {
        if (theirs[f] !== e.snap.ninety[f]) {
          // Changed in Ninety too: Ninety wins.
          this.result.conflicts++;
          log("outbound_conflict", { todo: id, field: f });
          continue;
        }
        if (f === "title") patch.title = e.task.title;
        else if (f === "body") patch.description = noteHtml(e.task);
        else if (f === "completed") patch.completed = e.task.status === "completed";
        else if (f === "due") {
          // A Ninety to-do always has a due date: a cleared one isn't sent.
          if (!e.task.due) {
            log("outbound_skipped", { todo: id, field: f, reason: "due_cleared" });
            continue;
          }
          patch.dueDate = dueOn(todo.dueDate, e.task.due);
        }
        fields.push(f);
      }
      if (fields.length) await this.apply({ todoId: id, fields: fields.map((f) => NINETY_KEY[f]), patch, reason: "owner_edit" }, writes, e, recheck);
    }

    for (const s of deletions) {
      const id = todoIdOf(s);
      if (!mine(id)) {
        // Reassigned, deleted or already archived in Ninety: nothing to send.
        await store.putSnapshot({ ...s, archived_planned: true });
        continue;
      }
      await this.apply({ todoId: id, fields: ["archived"], patch: { archived: true }, reason: "owner_deleted" }, writes, { snap: s, task: null, fields: [] }, recheck);
    }
  }

  private async apply(p: PlannedWrite, writes: Writes, e: { snap: Snapshot; task: FeedTask | null; fields: EditField[] }, recheck: string[]): Promise<void> {
    const { store, log } = this.d;
    this.result.planned.push(p);
    if (writes === "dry_run") {
      await this.record(p);
      log("outbound_dry_run", { todo: p.todoId, fields: p.fields, reason: p.reason });
      if (p.reason === "owner_deleted") await store.putSnapshot({ ...e.snap, archived_planned: true });
      return;
    }
    // The owner may have paused, removed or changed writes since the pass
    // began: only fields still listed now, and only while still syncing. An
    // unset state is off (lifecycle.ts localState).
    const state = await store.getMeta(STATE_META);
    if (state !== "active" && state !== "enabling") {
      log("outbound_skipped", { todo: p.todoId, reason: `state_${state}` });
      return;
    }
    const current = (await store.getSettings()).settings.writes;
    const keys = WRITE_FIELDS.filter((f) => enabledAs(current, f) === "send" && p.fields.includes(NINETY_KEY[f]));
    if (keys.length === 0) return;
    const patch: UpdateTodo = {};
    for (const f of keys) (patch as Record<string, unknown>)[NINETY_KEY[f]] = p.patch[NINETY_KEY[f]];
    let updated: NinetyTodo;
    try {
      this.writer ??= this.d.ninety(this.d.token, { allowWrites: true });
      updated = await this.writer.updateTodo(p.todoId, patch);
    } catch (err) {
      if (!(err instanceof NinetyError) || err.code === "unauthorized") throw err;
      log("outbound_failed", { todo: p.todoId, fields: Object.keys(patch), code: err.code });
      this.result.errors.push(`todo-${p.todoId}: ninety_${err.code}`);
      if (TRANSIENT.has(err.code)) {
        if (e.task) recheck.push(e.snap.task_sid);
      } else if (p.reason === "owner_deleted") {
        await store.putSnapshot({ ...e.snap, archived_planned: true });
      }
      return;
    }
    this.result.sent++;
    log("outbound_sent", { todo: p.todoId, fields: Object.keys(patch), reason: p.reason });
    // Ninety's answer and the task as read are the new baseline, so neither
    // side sends this back.
    const snap = (await store.snapshot(e.snap.id)) ?? e.snap;
    const next: Snapshot = { ...snap, ninety: { ...snap.ninety }, potem: { ...snap.potem } };
    const theirs = hashNinety(updated, []);
    const ours = e.task ? hashPotem(e.task) : null;
    for (const f of keys) {
      if (f === "archived") {
        next.archived_planned = true;
        continue;
      }
      next.ninety[f] = theirs[f];
      if (ours) next.potem[f] = ours[f];
    }
    await store.putSnapshot(next);
  }

  private async record(p: PlannedWrite): Promise<void> {
    const list = (await readJson<unknown[]>(this.d.store, PLANNED_META)) ?? [];
    list.push({ todo: p.todoId, fields: p.fields, reason: p.reason, at: this.d.now.toISOString() });
    await this.d.store.putMeta(PLANNED_META, JSON.stringify(list.slice(-PLANNED_MAX)));
  }
}

export async function syncOutbound(d: OutboundDeps): Promise<OutboundResult> {
  const run = new OutboundRun(d);
  try {
    await run.run();
  } catch (e) {
    if (e instanceof BudgetExhausted) {
      run.result.errors.push("budget_exhausted");
    } else if (e instanceof CredentialRevoked) {
      run.result.errors.push("credential_revoked");
      run.result.stopped = "credential_revoked";
    } else if (e instanceof NinetyError && e.code === "unauthorized") {
      run.result.errors.push("token_refused");
      run.result.stopped = "token_refused";
    } else if (e instanceof PotemError) {
      run.result.errors.push(`potem_${e.status}_${errorCode(e.code)}`);
    } else if (e instanceof NinetyError) {
      run.result.errors.push(`ninety_${e.code}`);
    } else {
      throw e;
    }
  }
  return run.result;
}
