// Inbound sync, Ninety to Potem (spec "Ninety to Potem" rules 1–4 and 6, with
// the plan's Task 14 changes). One call reads the adapter's change feed and the
// token user's to-dos, then creates, adopts, updates and moves tasks through
// POST /sync/mutations with the adapter's credential.
//
// What makes it safe to run again after a crash at any point:
// - Creates use the fixed id ninety-create-<snapshot id> and a sid derived
//   from the snapshot id, so a resend is the same mutation and makes one task.
// - Every other mutation's id is ninety-<snapshot id>-<counter>. The counter
//   and the mutation are stored (meta pending:<snapshot id>) before the batch
//   is sent, and a pending mutation is sent again as it was before anything
//   else is planned for that to-do. So complete, reopen, complete are three
//   ids, and a retry after a crash reuses the stored one.
// - Snapshots are written as each batch's results arrive, not at the end.
// - The server answers a resend of a done mutation with `duplicate` and the
//   stored result, which may be a rejection; that counts as the rejection.
// - A task the adapter owns but has no snapshot for (its create or adoption
//   applied, then the adapter stopped) is taken back from the feed, with the
//   same baseline as an adoption.
//
// Nothing is created or adopted while any list in the adapter's scope may hold
// a task whose links the server hasn't read (subresources_complete false), the
// server reads no sub-resources at all (sub_resources false; Graph mode needs
// ENABLE_CHECKLIST_CACHE), or its backfill isn't done: such a task could be the
// to-do's own, and creating beside it would duplicate it.

import { NinetyError, type NinetyClient } from "@potem/ninety/client";
import type { NinetyComment, NinetyTodo, NinetyUser } from "@potem/ninety/types";
import { sha256Hex } from "../sha256";
import { listFor } from "./mapping";
import { descriptionToMarkdown, htmlToText } from "./markdown";
import type { AdapterStore, FeedComment, FeedTask, Mutation, MutationResult, NinetySettings, PotemApi, Snapshot, SyncedField } from "./ports";
import { CredentialRevoked, PotemError } from "./potem-api";
import { changed, hashNinety, hashPotem, type FieldValues } from "./snapshot";

export interface InboundDeps {
  potem: PotemApi;
  ninety: NinetyClient;
  store: AdapterStore;
  now: Date;
}

export interface InboundReport {
  created: number;
  updated: number;
  adopted: number;
  moved: number;
  released: number;
  // Owned tasks given their marked link back (see repairItem).
  repaired: number;
  // Snapshots found deleted by the owner in this run.
  owner_deleted: number;
  // Codes and ids only, never titles or text.
  errors: string[];
  // Scope lists that block creates and adoptions (see the top of this file).
  blocked_lists: string[];
  // The server refused the adapter's credential (401): the run stopped at once.
  stopped?: "credential_revoked";
}

const ADAPTER = "ninety";
// The server's cap on one POST /sync/mutations (core sync/mutations.ts MAX_BATCH).
const MAX_BATCH = 25;
// A create or adoption is followed by the update that brings the rest of the
// fields across; a third round picks up anything a skipped result left.
const MAX_ROUNDS = 3;
const MAX_RESETS = 2;
const DAY_MS = 86_400_000;
const AUTHOR_MAX = 200;
const HEX24 = /^[0-9a-f]{24}$/;

const FEED_META = "inbound_feed";
const pendingKey = (snapId: string) => `pending:${snapId}`;
const rejectionsKey = (snapId: string) => `rejections:${snapId}`;
const newListKey = (name: string) => `new_list:${name}`;

// A UUID (version 8: custom, RFC 9562) from SHA-256 of `ninety|<seed>`. The
// server takes any lowercase 8-4-4-4-12 hex sid; the version and variant bits
// only keep it a well-formed UUID.
function uuidFrom(seed: string): string {
  const h = sha256Hex(`${ADAPTER}|${seed}`).slice(0, 32).split("");
  h[12] = "8";
  h[16] = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  const s = h.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

// The sid of the task a create makes for a snapshot id.
export const createdSid = (snapId: string): string => uuidFrom(snapId);
export const mutationId = (snapId: string, counter: number): string => `${ADAPTER}-${snapId}-${counter}`;

// --- the adapter's copy of its feed ----------------------------------------

interface MirrorLink {
  id: string;
  url: string | null;
  external_id: string | null;
}
// Only what inbound decides with: where a task is, whose it is, and its
// Ninety-looking links.
interface MirrorTask {
  list: string | null;
  owner: string | null;
  external_id: string | null;
  links: MirrorLink[];
  complete: boolean;
}
interface Mirror {
  cursor: string | null;
  tasks: Record<string, MirrorTask>;
}

const NINETY_ORIGIN = "https://app.ninety.io/";

function summarize(t: FeedTask): MirrorTask {
  return {
    list: t.list_id?.toLowerCase() ?? null,
    owner: t.source?.adapter ?? null,
    external_id: t.source?.adapter === ADAPTER ? t.source.external_id : null,
    links: t.links
      .filter((l) => l.url?.startsWith(NINETY_ORIGIN) || l.external_id?.startsWith(`${ADAPTER}:`))
      .map((l) => ({ id: l.id.toLowerCase(), url: l.url, external_id: l.external_id })),
    complete: t.subresources_complete,
  };
}

// --- one to-do, prepared ----------------------------------------------------

interface Prepared {
  todo: NinetyTodo;
  snapId: string;
  mark: string;
  url: string;
  // The list sid, null when the to-do's team is mapped to none, undefined
  // when its list is a new one that doesn't exist yet.
  target: string | null | undefined;
  comments: FeedComment[];
  hashes: FieldValues;
}

// A mutation stored before sending, sent again as it was until it settles.
interface Pending {
  kind: "update" | "move" | "repair";
  mutations: Mutation[];
  // update: the Ninety hashes of the fields it carries.
  ninety?: Partial<FieldValues>;
  // move: the list it moves the task to.
  list?: string;
}

interface Item {
  snapId: string;
  mutations: Mutation[];
  settle(results: Map<string, MutationResult>): Promise<void>;
}

type Outcome = { ok: true } | { ok: false; rejected: string | null };

// A `duplicate` carries the stored result, which may be a rejection.
function outcome(r: MutationResult | undefined): Outcome {
  if (!r) return { ok: false, rejected: null };
  if (r.status === "applied") return { ok: true };
  if (r.status === "duplicate") {
    const inner = r.result as { status?: unknown; error?: unknown } | null;
    if (inner && inner.status === "rejected") return { ok: false, rejected: typeof inner.error === "string" ? inner.error : "rejected" };
    return { ok: true };
  }
  if (r.status === "rejected") return { ok: false, rejected: r.error };
  return { ok: false, rejected: null };
}

function errorCode(e: string): string {
  return e.split(":")[0];
}

const titleOf = (t: NinetyTodo) => (t.title.trim() === "" ? "Untitled" : t.title);
const dueOf = (t: { dueDate?: string | null }) => /^\d{4}-\d{2}-\d{2}/.exec(t.dueDate ?? "")?.[0] ?? null;
const bodyOf = (t: NinetyTodo) => descriptionToMarkdown(t.description ?? "");

function iso(s: string | null | undefined): string | null {
  const ms = Date.parse(s ?? "");
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function userName(u: NinetyUser): string {
  return [u.firstName, u.lastName].filter((p) => p && p.trim() !== "").join(" ").trim();
}

// --- the run ------------------------------------------------------------------

class InboundRun {
  readonly report: InboundReport = { created: 0, updated: 0, adopted: 0, moved: 0, released: 0, repaired: 0, owner_deleted: 0, errors: [], blocked_lists: [] };
  private mirror: Mirror = { cursor: null, tasks: {} };
  // Full tasks seen by pulls in this run, for snapshot hashes.
  private fresh = new Map<string, FeedTask>();
  private snaps = new Map<string, Snapshot>();
  private byTask = new Map<string, string>();
  // To-dos settled with an error or left to retry: nothing more this run.
  private done = new Set<string>();
  private newLists = new Map<string, string>();
  private names: Map<string, string> | null = null;
  // No creates or adoptions this run (blockLists).
  private createsBlocked = true;
  private settings!: NinetySettings;

  constructor(private readonly d: InboundDeps) {}

  async run(): Promise<void> {
    const { store, potem, ninety } = this.d;
    this.settings = (await store.getSettings()).settings;
    const raw = await store.getMeta(FEED_META);
    if (raw) this.mirror = JSON.parse(raw) as Mirror;
    for (const s of await store.snapshots()) this.remember(s);

    const full = await this.pull();
    // A pull from no cursor carries every task the adapter owns, wherever it
    // is, and no deletion records: a live snapshot whose task isn't there was
    // deleted.
    if (full) {
      for (const s of this.snaps.values()) {
        if (s.state === "live" && !this.mirror.tasks[s.task_sid]) await this.ownerDeleted(s);
      }
    }

    const todos = await ninety.queryTodos({});
    const info = await potem.info();
    const prepared: Prepared[] = [];
    for (const todo of [...todos].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
      if (!HEX24.test(todo.id) || !HEX24.test(todo.companyId)) {
        this.report.errors.push("bad_todo_id");
        continue;
      }
      prepared.push(await this.prepare(todo));
    }
    await this.createLists(prepared);
    for (const p of prepared) if (p.target === undefined) p.target = this.resolve(p.todo);

    this.blockLists(prepared, info);

    for (let round = 0; round < MAX_ROUNDS; round++) {
      const items: Item[] = [];
      for (const p of prepared) {
        if (this.done.has(p.snapId)) continue;
        const item = await this.plan(p);
        if (item) items.push(item);
      }
      if (items.length === 0) break;
      await this.send(items);
    }
  }

  // --- feed ---

  // Pulls to the end of the feed. True when it read from no cursor.
  private async pull(): Promise<boolean> {
    let full = this.mirror.cursor === null;
    if (full) this.mirror.tasks = {};
    for (let resets = 0; ; ) {
      const page = await this.d.potem.changes(this.mirror.cursor);
      if ("reset" in page) {
        if (++resets > MAX_RESETS) throw new PotemError(410, "cursor_reset_loop");
        this.mirror = { cursor: null, tasks: {} };
        full = true;
        continue;
      }
      for (const c of page.changes) {
        if (c.kind !== "task") continue;
        const sid = c.id.toLowerCase();
        if (c.deleted) {
          delete this.mirror.tasks[sid];
          this.fresh.delete(sid);
          const s = this.snapOfTask(sid);
          if (s?.state === "live") await this.ownerDeleted(s);
        } else {
          this.mirror.tasks[sid] = summarize(c.data);
          this.fresh.set(sid, c.data);
        }
      }
      this.mirror.cursor = page.cursor;
      await this.d.store.putMeta(FEED_META, JSON.stringify(this.mirror));
      if (!page.has_more) return full;
    }
  }

  private async task(sid: string): Promise<FeedTask | null> {
    return this.fresh.get(sid) ?? (await this.d.potem.task(sid));
  }

  // --- snapshots ---

  private remember(s: Snapshot): void {
    this.snaps.set(s.id, s);
    this.byTask.set(s.task_sid, s.id);
  }

  private async save(s: Snapshot): Promise<void> {
    await this.d.store.putSnapshot(s);
    this.remember(s);
  }

  private snapOfTask(sid: string): Snapshot | null {
    const id = this.byTask.get(sid);
    return id ? (this.snaps.get(id) ?? null) : null;
  }

  // Deleted in Potem, not by the adapter (its own deletes flag the snapshot
  // deleted_by_adapter first): never recreated.
  private async ownerDeleted(s: Snapshot): Promise<void> {
    await this.save({ ...s, state: "owner_deleted" });
    this.report.owner_deleted++;
  }

  private newSnapshot(p: Prepared, taskSid: string, list: string, ninety: FieldValues, potem: FieldValues): Snapshot {
    return { id: p.snapId, kind: "todo", task_sid: taskSid, list_sid: list, ninety, potem, baseline_ms: {}, counter: 0, state: "live" };
  }

  // --- preparing to-dos ---

  private async prepare(todo: NinetyTodo): Promise<Prepared> {
    const comments = await this.comments(todo.comments ?? []);
    return {
      todo,
      snapId: `todo-${todo.id}`,
      mark: `${ADAPTER}:${todo.id}`,
      url: `https://app.ninety.io/company/${todo.companyId}/todos/${todo.id}`,
      target: this.resolve(todo),
      comments,
      hashes: hashNinety(todo, comments),
    };
  }

  private resolve(todo: NinetyTodo): string | null | undefined {
    const ref = listFor(todo, this.settings);
    if (ref === null) return null;
    if (typeof ref === "string") return ref.toLowerCase();
    return this.newLists.get(ref.new);
  }

  // Authors come from GET /users, read at most once per run and only when a
  // to-do has comments. A failed read leaves them "Unknown user" this run.
  private async comments(cs: NinetyComment[]): Promise<FeedComment[]> {
    if (cs.length === 0) return [];
    if (this.names === null) {
      this.names = new Map();
      try {
        for (const u of await this.d.ninety.users()) {
          const n = userName(u);
          if (n) this.names.set(u.id, n);
        }
      } catch (e) {
        if (!(e instanceof NinetyError)) throw e;
        this.report.errors.push(`ninety_users_${e.code}`);
      }
    }
    const out: FeedComment[] = [];
    for (const c of cs) {
      const at = iso(c.createdDate);
      if (!at) continue;
      out.push({
        author: [...(this.names.get(c.userId) ?? "Unknown user")].slice(0, AUTHOR_MAX).join(""),
        at,
        edited_at: c.editedDate ? iso(c.editedDate) : null,
        text: htmlToText(c.text ?? ""),
      });
    }
    return out;
  }

  // Lists the settings name as { new: name }, made once: the sid is stored
  // before the create is sent, and the list is remembered as made once the
  // server applies it.
  private async createLists(prepared: Prepared[]): Promise<void> {
    const names = new Set<string>();
    for (const p of prepared) {
      const ref = listFor(p.todo, this.settings);
      if (ref !== null && typeof ref === "object") names.add(ref.new);
    }
    const creates: Mutation[] = [];
    const byId = new Map<string, string>();
    for (const name of names) {
      const raw = await this.d.store.getMeta(newListKey(name));
      const stored = raw ? (JSON.parse(raw) as { sid: string; made: boolean }) : null;
      if (stored?.made) {
        this.newLists.set(name, stored.sid);
        continue;
      }
      const sid = stored?.sid ?? crypto.randomUUID();
      if (!stored) await this.d.store.putMeta(newListKey(name), JSON.stringify({ sid, made: false }));
      const id = `${ADAPTER}-list-${sid}`;
      creates.push({ id, at: this.d.now.toISOString(), op: "list.create", sid, fields: { name } });
      byId.set(id, name);
    }
    for (let i = 0; i < creates.length; i += MAX_BATCH) {
      const results = await this.d.potem.mutate(creates.slice(i, i + MAX_BATCH));
      for (const r of results) {
        const name = byId.get(r.id);
        if (name === undefined) continue;
        const o = outcome(r);
        const sid = creates.find((m) => m.id === r.id)!.sid;
        if (o.ok) {
          await this.d.store.putMeta(newListKey(name), JSON.stringify({ sid, made: true }));
          this.newLists.set(name, sid);
        } else if (o.rejected) {
          // The stored rejection would answer every resend of this id: the
          // next run tries a new sid.
          await this.d.store.putMeta(newListKey(name), "");
          this.report.errors.push(`list_create_${errorCode(o.rejected)}`);
        }
      }
    }
  }

  // The lists that stop creates and adoptions: each scope list holding an
  // unowned task whose links the server hasn't read. When the server reads no
  // sub-resources, or its backfill isn't done and no list shows why, every
  // list the to-dos map to is listed, since none can be trusted.
  private blockLists(prepared: Prepared[], info: { sub_resources: boolean; backfill_remaining: number }): void {
    const blocked = new Set<string>();
    for (const t of Object.values(this.mirror.tasks)) {
      if (t.owner === null && !t.complete && t.list) blocked.add(t.list);
    }
    if (!info.sub_resources) this.report.errors.push("sub_resources_unavailable");
    if (info.backfill_remaining > 0) this.report.errors.push("backfill_pending");
    if (!info.sub_resources || (info.backfill_remaining > 0 && blocked.size === 0)) {
      for (const p of prepared) if (typeof p.target === "string") blocked.add(p.target);
    }
    this.createsBlocked = blocked.size > 0 || !info.sub_resources || info.backfill_remaining > 0;
    this.report.blocked_lists = [...blocked].sort();
  }

  // --- planning ---

  private async plan(p: Prepared): Promise<Item | null> {
    const raw = await this.d.store.getMeta(pendingKey(p.snapId));
    if (raw) return this.pendingItem(p, JSON.parse(raw) as Pending);
    let snap = this.snaps.get(p.snapId) ?? null;
    if (!snap) {
      const owned = this.ownedTask(p);
      if (owned) snap = await this.takeBack(p, owned);
    }
    return snap ? this.planExisting(p, snap) : this.planNew(p);
  }

  // A task the feed says is this to-do's, with no snapshot: its create or
  // adoption applied and the adapter stopped before storing it.
  private ownedTask(p: Prepared): string | null {
    for (const [sid, t] of Object.entries(this.mirror.tasks)) {
      if (t.owner === ADAPTER && t.external_id === p.todo.id) return sid;
    }
    return null;
  }

  private async takeBack(p: Prepared, sid: string): Promise<Snapshot | null> {
    const task = await this.task(sid);
    if (!task) return null;
    const base = hashPotem(task);
    const snap = this.newSnapshot(p, sid, task.list_id?.toLowerCase() ?? p.target ?? "", { ...base, completed: p.hashes.completed }, base);
    await this.save(snap);
    return snap;
  }

  private async planExisting(p: Prepared, snap: Snapshot): Promise<Item | null> {
    if (snap.state === "owner_deleted" || snap.state === "deleted_by_adapter") return null;
    if (p.target === null) {
      if (snap.state === "live") {
        await this.save({ ...snap, state: "released" });
        this.report.released++;
      }
      return null;
    }
    if (p.target === undefined) return null;
    if (snap.state === "released") {
      // Mapped to a list again: still the adapter's task, so it syncs again.
      snap = { ...snap, state: "live" };
      await this.save(snap);
    }
    // Ninety archives completed to-dos in its weekly meeting; that isn't an edit.
    if (p.todo.archived) return null;
    const m = this.mirror.tasks[snap.task_sid];
    if (m && m.owner === ADAPTER && !m.links.some((l) => l.external_id === p.mark)) return this.repairItem(p, snap, m);
    if (p.target !== snap.list_sid) return this.stored(p, snap, { kind: "move", list: p.target }, [{ op: "task.move", sid: snap.task_sid, fields: { list_id: p.target } }]);
    const fields = changed(snap.ninety, p.hashes);
    return fields.length ? this.updateItem(p, snap, fields) : null;
  }

  private async planNew(p: Prepared): Promise<Item | null> {
    const t = p.todo;
    if (t.archived || typeof p.target !== "string") return null;
    if (this.createsBlocked) return null;
    const candidates: { task: string; link: string }[] = [];
    for (const [sid, m] of Object.entries(this.mirror.tasks)) {
      if (m.owner !== null) continue;
      const link = m.links.find((l) => l.url === p.url);
      if (link) candidates.push({ task: sid, link: link.id });
    }
    if (candidates.length > 1) {
      this.report.errors.push(`${p.snapId}: ambiguous_adoption`);
      this.done.add(p.snapId);
      return null;
    }
    const suffix = await this.rejections(p.snapId);
    if (candidates.length === 1) return this.adoptItem(p, candidates[0], suffix);
    // Completed to-dos are imported only within import_completed_days. An
    // existing linked task (above) is adopted whatever its age: that links
    // a task the owner already has, it doesn't import one.
    if (t.completed) {
      const days = this.settings.import_completed_days;
      const doneMs = Date.parse(t.completedDate ?? t.updatedDate);
      if (days <= 0 || Number.isNaN(doneMs) || doneMs < this.d.now.getTime() - days * DAY_MS) return null;
    }
    return this.createItem(p, suffix);
  }

  // A fixed id (create, adoption) that the server rejected stays rejected for
  // good: a resend is answered from the stored result. After a rejection the
  // next attempt gets a new id, so a refusal that no longer holds (a list the
  // owner since remapped) doesn't block the to-do forever.
  private async rejections(snapId: string): Promise<string> {
    const n = Number((await this.d.store.getMeta(rejectionsKey(snapId))) || 0);
    return n > 0 ? `-r${n}` : "";
  }

  private async rejected(snapId: string, error: string): Promise<void> {
    const n = Number((await this.d.store.getMeta(rejectionsKey(snapId))) || 0);
    await this.d.store.putMeta(rejectionsKey(snapId), String(n + 1));
    this.report.errors.push(`${snapId}: ${errorCode(error)}`);
    this.done.add(snapId);
  }

  private mutation(id: string, op: Mutation["op"], sid: string, fields: Record<string, unknown>): Mutation {
    return { id, at: this.d.now.toISOString(), op, sid, fields };
  }

  private createItem(p: Prepared, suffix: string): Item {
    const t = p.todo;
    const sid = createdSid(p.snapId);
    const list = p.target as string;
    const fields: Record<string, unknown> = { list_id: list, title: titleOf(t), source_external_id: p.mark, link: { url: p.url, external_id: p.mark } };
    const body = bodyOf(t);
    if (body.trim() !== "") fields.body = body;
    const due = dueOf(t);
    if (due) fields.due = due;
    if (t.completed) fields.status = "completed";
    const m = this.mutation(`${ADAPTER}-create-${p.snapId}${suffix}`, "task.create", sid, fields);
    return {
      snapId: p.snapId,
      mutations: [m],
      settle: async (results) => {
        const o = outcome(results.get(m.id));
        if (o.ok) {
          const task = await this.task(sid);
          if (!task) return this.leave(p.snapId, "created_task_missing");
          // The baseline is the task as made; the next round sends whatever
          // differs from the to-do (its comments, or a field a resent create
          // didn't carry).
          const base = hashPotem(task);
          await this.save(this.newSnapshot(p, sid, task.list_id?.toLowerCase() ?? list, base, base));
          this.report.created++;
        } else if (o.rejected === "deleted") {
          // The task this create made was deleted before the adapter stored it.
          await this.save({ ...this.newSnapshot(p, sid, list, p.hashes, p.hashes), state: "owner_deleted" });
          this.report.owner_deleted++;
        } else if (o.rejected) {
          await this.rejected(p.snapId, o.rejected);
        } else {
          this.done.add(p.snapId);
        }
      },
    };
  }

  // The adoption link.update: the server writes the ownership row and the
  // mark. Adoption sets the title, due date, note and comments from Ninety in
  // the next round and never touches status: the baseline takes Potem's
  // values, with Ninety's completion, so only the other fields differ.
  private adoptItem(p: Prepared, c: { task: string; link: string }, suffix: string): Item {
    const m = this.mutation(`${ADAPTER}-adopt-${p.snapId}${suffix}`, "link.update", c.link, { external_id: p.mark, url: p.url });
    return {
      snapId: p.snapId,
      mutations: [m],
      settle: async (results) => {
        const o = outcome(results.get(m.id));
        if (o.ok) {
          if (!(await this.takeBack(p, c.task))) return this.leave(p.snapId, "adopted_task_missing");
          this.report.adopted++;
        } else if (o.rejected) {
          await this.rejected(p.snapId, o.rejected);
        } else {
          this.done.add(p.snapId);
        }
      },
    };
  }

  private updateItem(p: Prepared, snap: Snapshot, fields: SyncedField[]): Promise<Item> {
    const t = p.todo;
    const f: Record<string, unknown> = {};
    const ninety: Partial<FieldValues> = {};
    for (const field of fields) {
      ninety[field] = p.hashes[field];
      if (field === "title") f.title = titleOf(t);
      else if (field === "body") f.body = bodyOf(t);
      else if (field === "due") f.due = dueOf(t);
      // Only completion: the owner's inProgress or waitingOnOthers is never
      // written, and reopen puts back what completion replaced.
      else if (field === "completed") f.status = t.completed ? "completed" : "reopen";
      else if (field === "comments") f.source_comments = p.comments;
    }
    return this.stored(p, snap, { kind: "update", ninety }, [{ op: "task.update", sid: snap.task_sid, fields: f }]);
  }

  // An owned task whose marked link is gone (a crash between the ownership
  // row and the link, with the mutation recorded applied): mark the Ninety
  // link it has, or create the link and then mark it.
  private repairItem(p: Prepared, snap: Snapshot, m: MirrorTask): Promise<Item> {
    const existing = m.links.find((l) => l.url === p.url);
    const mark = { external_id: p.mark, url: p.url };
    if (existing) return this.stored(p, snap, { kind: "repair" }, [{ op: "link.update", sid: existing.id, fields: mark }]);
    const link = uuidFrom(`${p.snapId}|link|${snap.counter + 1}`);
    return this.stored(p, snap, { kind: "repair" }, [
      { op: "link.create", sid: link, fields: { task_id: snap.task_sid, url: p.url } },
      { op: "link.update", sid: link, fields: mark },
    ]);
  }

  // Numbers the mutations from the snapshot's counter, stores the counter and
  // the pending mutations, then returns the item that sends them.
  private async stored(
    p: Prepared,
    snap: Snapshot,
    what: Omit<Pending, "mutations">,
    ops: { op: Mutation["op"]; sid: string; fields: Record<string, unknown> }[],
  ): Promise<Item> {
    const counter = snap.counter + ops.length;
    const mutations = ops.map((o, i) => this.mutation(mutationId(p.snapId, snap.counter + i + 1), o.op, o.sid, o.fields));
    await this.save({ ...snap, counter });
    const pending: Pending = { ...what, mutations };
    await this.d.store.putMeta(pendingKey(p.snapId), JSON.stringify(pending));
    return this.pendingItem(p, pending);
  }

  private pendingItem(p: Prepared, pending: Pending): Item {
    return {
      snapId: p.snapId,
      mutations: pending.mutations,
      settle: async (results) => {
        const outcomes = pending.mutations.map((m) => outcome(results.get(m.id)));
        const rejected = outcomes.find((o) => !o.ok && o.rejected);
        if (outcomes.every((o) => o.ok)) {
          await this.d.store.putMeta(pendingKey(p.snapId), "");
          const snap = this.snaps.get(p.snapId);
          if (!snap) return;
          const next: Snapshot = { ...snap, ninety: { ...snap.ninety }, potem: { ...snap.potem } };
          if (pending.kind === "update") {
            const task = await this.task(snap.task_sid);
            const potem = task ? hashPotem(task) : null;
            for (const f of Object.keys(pending.ninety ?? {}) as SyncedField[]) {
              next.ninety[f] = pending.ninety![f]!;
              // Only the fields written: an owner's edit to another field
              // meanwhile stays visible to outbound.
              if (potem) next.potem[f] = potem[f];
            }
            this.report.updated++;
          } else if (pending.kind === "move") {
            next.list_sid = pending.list!;
            this.report.moved++;
          } else {
            this.report.repaired++;
          }
          await this.save(next);
        } else if (rejected && !rejected.ok) {
          // A rejection is final for this id; the next plan numbers a new one.
          await this.d.store.putMeta(pendingKey(p.snapId), "");
          this.report.errors.push(`${p.snapId}: ${errorCode(rejected.rejected ?? "rejected")}`);
          this.done.add(p.snapId);
        } else {
          // Not tried, or failed with retry: the same mutations go next run.
          this.done.add(p.snapId);
        }
      },
    };
  }

  private leave(snapId: string, error: string): void {
    this.report.errors.push(`${snapId}: ${error}`);
    this.done.add(snapId);
  }

  // --- sending ---

  // Batches of at most MAX_BATCH mutations, never splitting an item. After
  // each batch: pull, so the snapshots take the tasks as the feed returns
  // them, then settle each item, so a crash keeps what already applied.
  private async send(items: Item[]): Promise<void> {
    let batch: Item[] = [];
    let size = 0;
    const flush = async () => {
      if (batch.length === 0) return;
      const results = await this.d.potem.mutate(batch.flatMap((i) => i.mutations));
      const byId = new Map(results.map((r) => [r.id, r]));
      await this.pull();
      for (const item of batch) await item.settle(byId);
      batch = [];
      size = 0;
    };
    for (const item of items) {
      if (size + item.mutations.length > MAX_BATCH) await flush();
      batch.push(item);
      size += item.mutations.length;
    }
    await flush();
  }
}

export async function syncInbound(d: InboundDeps): Promise<InboundReport> {
  const run = new InboundRun(d);
  try {
    await run.run();
  } catch (e) {
    // The credential no longer opens anything: stop here, never retry in a loop.
    if (e instanceof CredentialRevoked) {
      run.report.errors.push("credential_revoked");
      run.report.stopped = "credential_revoked";
    } else if (e instanceof PotemError) {
      run.report.errors.push(`potem_${e.status}_${errorCode(e.code)}`);
    } else if (e instanceof NinetyError) {
      run.report.errors.push(`ninety_${e.code}`);
    } else {
      throw e;
    }
  }
  return run.report;
}
