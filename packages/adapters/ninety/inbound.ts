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
// A task that leaves the feed is not taken as deleted: an excluded list, a
// scope change or lost ownership drop it too (feed.ts). The snapshot stays
// live and is flagged missing, and nothing is planned for it until it is
// back; owner_deleted, which is final, needs a deletion record, a 404 and a
// last list still in the feed. A task the feed still carries (it is in a
// scope list) but that is no longer the adapter's counts as missing too: the
// server refuses every write to it. When the server forgot the adapter's
// tasks (it removed the adapter alone and the owner enabled it again), such
// a task that keeps the to-do's link is adopted again under its snapshot
// (adoptAgain). A snapshot missing through MISSING_RELEASE_PASSES runs is
// released: no task is deleted, and it syncs again once its task is back.
//
// Rocks and milestones (rocks.ts) are records like to-dos and go through the
// same planning; a milestone kept as a step plans step ops instead.
//
// Nothing is created or adopted while any list in the adapter's scope may hold
// a task whose links the server hasn't read (subresources_complete false), the
// server reads no sub-resources at all (sub_resources false; Graph mode needs
// ENABLE_CHECKLIST_CACHE), or its backfill isn't done: such a task could be the
// to-do's own, and creating beside it would duplicate it.

import { NinetyError, type NinetyClient } from "@potem/ninety/client";
import type { NinetyComment, NinetyUser } from "@potem/ninety/types";
import { Feed, type MirrorTask } from "./feed";
import { deleteGone } from "./gone";
import { checkTickIdentity, readOwnTodos } from "./identity";
import { BudgetExhausted } from "./budget";
import { ADAPTER, adoptId, createId, createdSid, installSalt, pendingKey, rejectionsKey, snapMutationId, uuidFrom } from "./ids";
import { todoUpstream, type Upstream } from "./mapping";
import { htmlToText } from "./markdown";
import type { AdapterStore, FeedComment, FeedTask, ListRef, Mutation, MutationResult, NinetySettings, PotemApi, Snapshot, SyncedField } from "./ports";
import { CredentialRevoked, PotemError } from "./potem-api";

export { createdSid, mutationId } from "./ids";
import { errorCode, outcome } from "./results";
import { changed, hashNinety, hashPotem, type FieldValues } from "./snapshot";
import { readRocks, rockCoverage, rockRecords, rocksWanted, stepHashes, stepTitle, type RockRead } from "./rocks";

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
  // Live snapshots whose task isn't in the feed (see the top of this file).
  missing: number;
  // Owner edits Ninety's value replaced (spec: Ninety wins a conflict), as
  // "<snapshot id>:<field>"; the tick logs them.
  overwritten: string[];
  // Codes and ids only, never titles or text.
  errors: string[];
  // Scope lists that block creates and adoptions (see the top of this file).
  blocked_lists: string[];
  // Tasks deleted because their to-do was deleted or reassigned (gone.ts).
  deleted: number;
  // Where milestones were read this run (rocks.ts RockRead.scope), for the
  // apps: all_rocks for a company owner or admin, own_rocks otherwise.
  milestones_scope?: "own_rocks" | "all_rocks";
  // The circuit breaker held this pass: how many it would delete.
  pending_deletions?: number;
  // Why the run stopped early; the tick puts the adapter in state error.
  // credential_revoked: the server refused the adapter's credential (401).
  // token_refused: Ninety answered 401, in the identity check (identity.ts)
  // or any later read.
  // identity_unknown, identity_mismatch: identity.ts.
  // deletions_held: gone.ts, until the owner's confirm_deletions.
  stopped?: "credential_revoked" | "token_refused" | "identity_unknown" | "identity_mismatch" | "deletions_held";
}

// The server's cap on one POST /sync/mutations (core sync/mutations.ts MAX_BATCH).
const MAX_BATCH = 25;
// A create or adoption is followed by the update that brings the rest of the
// fields across; a third round picks up anything a skipped result left.
const MAX_ROUNDS = 3;
// Runs a live snapshot may stay missing before it is released. Releasing
// deletes nothing and is undone when the task is back (planExisting), so it
// only stops counting the snapshot as missing.
export const MISSING_RELEASE_PASSES = 48;
const DAY_MS = 86_400_000;
const AUTHOR_MAX = 200;
const HEX24 = /^[0-9a-f]{24}$/;

export const newListKey = (name: string) => `new_list:${name}`;
// The sids of every list the adapter made, for removal (lifecycle.ts).
export const CREATED_LISTS_META = "created_lists";
const MAX_BACKOFF_MS = DAY_MS;

// A refusal of a fixed id (a create, an adoption, a repair, a new list): the
// next attempt takes the suffix -r<n>. It is tried again only once something
// that could change the answer has changed (the target list, the settings, a
// restart of the feed after a scope change) or the backoff, 2^n poll
// intervals up to a day, has run out.
interface Rejection {
  n: number;
  list: string | null;
  settings_rev: number;
  resets: number;
  at: number;
  error: string;
}

// --- one Ninety record, prepared ----------------------------------------------

interface Prepared extends Omit<Upstream, "comments" | "hashes"> {
  mark: string;
  // The list sid, null when the record's team is mapped to none, undefined
  // when its list is a new one that doesn't exist yet.
  target: string | null | undefined;
  comments: FeedComment[];
  hashes: FieldValues;
}

// A mutation stored before sending, sent again as it was until it settles.
interface Pending {
  // delete: written by gone.ts. link: a milestone task's link to its rock.
  kind: "update" | "move" | "repair" | "link" | "delete";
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

const titleOf = (p: { title: string }) => (p.title.trim() === "" ? "Untitled" : p.title);

function iso(s: string | null | undefined): string | null {
  const ms = Date.parse(s ?? "");
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function userName(u: NinetyUser): string {
  return [u.firstName, u.lastName].filter((p) => p && p.trim() !== "").join(" ").trim();
}

// --- the run ------------------------------------------------------------------

class InboundRun {
  readonly report: InboundReport = { created: 0, updated: 0, adopted: 0, moved: 0, released: 0, repaired: 0, owner_deleted: 0, missing: 0, overwritten: [], deleted: 0, errors: [], blocked_lists: [] };
  private readonly feed: Feed;
  private snaps = new Map<string, Snapshot>();
  private byTask = new Map<string, string>();
  // To-dos settled with an error or left to retry: nothing more this run.
  private done = new Set<string>();
  private newLists = new Map<string, string>();
  private names: Map<string, string> | null = null;
  // The scope lists whose creates and adoptions wait this run (blockLists); a
  // to-do bound for any other list goes on.
  private blocked = new Set<string>();
  // No creates or adoptions anywhere: the server reads no sub-resources, or
  // has backfill the feed doesn't show (any list could hold such a task).
  private globalBlock = true;
  private settings!: NinetySettings;
  private settingsRev = 0;
  // The install id (ids.ts): salts every sid and fixed mutation id.
  private salt = "";
  // Built once per planning round from the mirror (index()).
  private byUrl = new Map<string, { task: string; link: string }[]>();
  private byExternal = new Map<string, string>();

  constructor(private readonly d: InboundDeps) {
    this.feed = new Feed(d.store, d.potem);
  }

  private get mirror() {
    return this.feed.mirror;
  }

  async run(): Promise<void> {
    const { store, potem, ninety } = this.d;
    ({ settings: this.settings, rev: this.settingsRev } = await store.getSettings());
    this.salt = await installSalt(store);
    // Nothing happens unless the token is still the owner's (identity.ts).
    const todos = await readOwnTodos(ninety);
    const who = await checkTickIdentity(ninety, store, this.settings.ninety_email, todos);
    if ("error" in who) {
      this.report.errors.push(who.error);
      if (who.error !== "identity_unavailable") this.report.stopped = who.error;
      return;
    }

    await this.feed.load();
    for (const s of await store.snapshots()) this.remember(s);
    const self = who.identity.userId;
    const rocks: RockRead | null = rocksWanted(this.settings, this.snaps.values()) ? await readRocks(ninety, self) : null;
    if (rocks) {
      this.report.errors.push(...rocks.errors);
      if (rocks.ok) this.report.milestones_scope = rocks.scope;
    }
    await this.pull();

    const rockSeen = rocks ? rockCoverage(rocks) : null;
    const gone = await deleteGone(
      { ...this.d, selfUserId: self },
      {
        present: new Set([...todos.map((t) => `todo-${t.id}`), ...(rockSeen?.present ?? [])]),
        covers: (s) => s.kind === "todo" || (rockSeen?.covers(s) ?? false),
      },
    );
    this.report.deleted += gone.deleted;
    this.report.errors.push(...gone.errors);
    if (gone.held !== undefined) {
      this.report.pending_deletions = gone.held;
      this.report.stopped = "deletions_held";
      return;
    }
    // Afresh: deleteGone may have dropped snapshots (steps of a deleted task).
    this.snaps.clear();
    this.byTask.clear();
    for (const s of await store.snapshots()) this.remember(s);

    const info = await potem.info();
    const records: Upstream[] = [];
    for (const todo of [...todos].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
      if (!HEX24.test(todo.id) || !HEX24.test(todo.companyId)) {
        this.report.errors.push("bad_todo_id");
        continue;
      }
      records.push(todoUpstream(todo, this.settings));
    }
    if (rocks?.ok) records.push(...rockRecords(rocks, this.settings, this.salt));
    const prepared: Prepared[] = [];
    for (const u of records) prepared.push(await this.prepare(u));
    await this.createLists(prepared);
    for (const p of prepared) if (p.target === undefined) p.target = this.resolve(p.ref);

    this.blockLists(prepared, info);

    for (let round = 0; round < MAX_ROUNDS; round++) {
      this.index();
      const items: Item[] = [];
      for (const p of prepared) {
        if (this.done.has(p.snapId)) continue;
        const item = await this.plan(p);
        if (item) items.push(item);
      }
      if (items.length === 0) break;
      await this.send(items);
    }
    await this.feed.forgetDeletions(this.known());
    for (const s of [...this.snaps.values()]) {
      if (s.state !== "live" || !s.missing) continue;
      const missing_passes = (s.missing_passes ?? 0) + 1;
      if (missing_passes >= MISSING_RELEASE_PASSES) {
        await this.save({ ...s, state: "released", missing_passes });
        this.report.released++;
      } else {
        await this.save({ ...s, missing_passes });
        this.report.missing++;
      }
    }
  }

  // --- feed ---

  // Pulls, judges the deletion records of tasks with a live snapshot, then
  // flags each live or released snapshot missing or back: missing when its
  // task isn't in the feed, or is there but no longer the adapter's.
  private async pull(): Promise<void> {
    if (await this.feed.pull()) await this.feed.prune(this.known());
    await this.feed.settleDeletions(async (sid) => {
      const s = this.snapOfTask(sid);
      if (!s) return false;
      if (s.state === "live" && (await this.feed.wasDeleted(sid))) await this.ownerDeleted(s);
      return true;
    });
    for (const s of [...this.snaps.values()]) {
      if (s.state !== "live" && s.state !== "released") continue;
      const m = this.mirror.tasks[s.task_sid];
      const missing = !m || m.owner !== ADAPTER;
      if (missing === !!s.missing) continue;
      const { missing_passes: _, ...rest } = s;
      await this.save(missing ? { ...s, missing } : { ...rest, missing });
    }
  }

  // The task sids a snapshot holds, whose last lists are kept.
  private known(): Set<string> {
    return new Set([...this.snaps.values()].map((s) => s.task_sid));
  }

  // The url and ownership lookups for one planning round.
  private index(): void {
    this.byUrl.clear();
    this.byExternal.clear();
    for (const [sid, m] of Object.entries(this.mirror.tasks)) {
      if (m.owner === ADAPTER && m.external_id) {
        if (!this.byExternal.has(m.external_id)) this.byExternal.set(m.external_id, sid);
      } else if (m.owner === null) {
        for (const l of m.links) {
          if (!l.url) continue;
          const at = this.byUrl.get(l.url) ?? [];
          // One candidate per task, its first link to the to-do.
          if (!at.some((c) => c.task === sid)) at.push({ task: sid, link: l.id });
          this.byUrl.set(l.url, at);
        }
      }
    }
  }

  private task(sid: string): Promise<FeedTask | null> {
    return this.feed.task(sid);
  }

  // --- snapshots ---

  private remember(s: Snapshot): void {
    this.snaps.set(s.id, s);
    // A step snapshot's task_sid is its rock's task, which is the rock's.
    if (!s.step) this.byTask.set(s.task_sid, s.id);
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
    await this.save({ ...s, state: "owner_deleted", missing: false });
    this.report.owner_deleted++;
  }

  private newSnapshot(p: Prepared, taskSid: string, list: string, ninety: FieldValues, potem: FieldValues): Snapshot {
    const s: Snapshot = { id: p.snapId, kind: p.kind, task_sid: taskSid, list_sid: list, ninety, potem, baseline_ms: {}, counter: 0, state: "live" };
    if (p.parent) s.parent = p.parent;
    if (p.step) s.step = p.step.sid;
    return s;
  }

  // --- preparing records ---

  private async prepare(u: Upstream): Promise<Prepared> {
    const comments = await this.comments(u.comments);
    return { ...u, mark: `${ADAPTER}:${u.external}`, target: this.resolve(u.ref), comments, hashes: u.hashes ?? hashNinety(u.record, comments) };
  }

  private resolve(ref: ListRef | null): string | null | undefined {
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
    for (const p of prepared) if (p.ref !== null && typeof p.ref === "object") names.add(p.ref.new);
    const creates: Mutation[] = [];
    const byId = new Map<string, string>();
    for (const name of names) {
      const raw = await this.d.store.getMeta(newListKey(name));
      const stored = raw ? (JSON.parse(raw) as { sid: string | null; made: boolean; rejected?: Rejection }) : null;
      if (stored?.made && stored.sid) {
        this.newLists.set(name, stored.sid);
        continue;
      }
      if (stored?.rejected && this.wait(stored.rejected, null)) {
        this.report.errors.push(`list_create_${stored.rejected.error}`);
        continue;
      }
      // A refused sid is never sent again: the server answers it from the
      // stored rejection.
      const sid = (!stored?.rejected && stored?.sid) || crypto.randomUUID();
      if (sid !== stored?.sid) await this.d.store.putMeta(newListKey(name), JSON.stringify({ ...stored, sid, made: false }));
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
          // Recorded as made before the name's own record, so removal finds it.
          const made = JSON.parse((await this.d.store.getMeta(CREATED_LISTS_META)) || "[]") as string[];
          if (!made.includes(sid)) await this.d.store.putMeta(CREATED_LISTS_META, JSON.stringify([...made, sid]));
          await this.d.store.putMeta(newListKey(name), JSON.stringify({ sid, made: true }));
          this.newLists.set(name, sid);
        } else if (o.rejected) {
          const raw = await this.d.store.getMeta(newListKey(name));
          const prev = raw ? (JSON.parse(raw) as { rejected?: Rejection }).rejected : undefined;
          const rejected = this.rejection(prev, null, o.rejected);
          await this.d.store.putMeta(newListKey(name), JSON.stringify({ sid, made: false, rejected }));
          this.report.errors.push(`list_create_${rejected.error}`);
        }
      }
    }
  }

  // The lists that stop creates and adoptions: each scope list holding an
  // unowned task whose links the server hasn't read. When the server reads no
  // sub-resources, or its backfill isn't done and no list shows why, every
  // list the to-dos map to is listed, since none can be trusted.
  //
  // Only tasks the server's scan will read count: it never reads flagged
  // email, nor a reference list's completed tasks (IndexCore
  // #runChecklistScanBatch; the same filter as backfillRemaining in
  // core index/change-feed.ts). A task waiting there would block its list
  // for good.
  private blockLists(prepared: Prepared[], info: { sub_resources: boolean; backfill_remaining: number; backfill_failing?: number }): void {
    const blocked = new Set<string>();
    let waiting = 0;
    for (const t of Object.values(this.mirror.tasks)) {
      if (t.complete || !t.list) continue;
      const list = this.mirror.lists[t.list];
      if (list?.wellknown === "flaggedEmails" || (list?.sync === "reference" && t.completed)) continue;
      waiting++;
      if (t.owner === null) blocked.add(t.list);
    }
    // Backfill the feed doesn't show: a task the scan hasn't read is out of
    // sight, and any list could hold it.
    const unseen = info.backfill_remaining > waiting;
    if (!info.sub_resources) this.report.errors.push("sub_resources_unavailable");
    // Tasks Graph keeps refusing: they hold nothing back (the server counts
    // them out of the backfill), but the owner should be able to see them.
    if ((info.backfill_failing ?? 0) > 0) this.report.errors.push("backfill_failing");
    if (unseen) this.report.errors.push("backfill_pending");
    if (!info.sub_resources || unseen) {
      for (const p of prepared) if (typeof p.target === "string") blocked.add(p.target);
    }
    this.blocked = blocked;
    this.globalBlock = !info.sub_resources || unseen;
    this.report.blocked_lists = [...blocked].sort();
  }

  // --- planning ---

  private async plan(p: Prepared): Promise<Item | null> {
    let snap = this.snaps.get(p.snapId) ?? null;
    const raw = await this.d.store.getMeta(pendingKey(p.snapId));
    const pending = raw ? (JSON.parse(raw) as Pending) : null;
    if (pending?.kind === "delete") {
      // A delete (gone.ts) is resent there, never here. On a live snapshot it
      // was stored and never sent (gone.ts stopped before flagging the
      // snapshot), and the to-do is back: it is dropped.
      if (snap?.state !== "live") return null;
      await this.d.store.putMeta(pendingKey(p.snapId), "");
    } else if (pending) {
      // A pending mutation waits while its task is out of the feed; it stays
      // stored and is sent as it was once the task is back.
      return snap?.missing || snap?.state === "deleted_by_adapter" ? null : this.pendingItem(p, pending);
    }
    if (!snap) {
      const owned = p.step ? null : this.ownedTask(p);
      if (owned) snap = await this.takeBack(p, owned);
      else if (p.step) snap = await this.takeBackStep(p);
    }
    return snap ? this.planExisting(p, snap) : this.planNew(p);
  }

  // A task the feed says is this record's, with no snapshot: its create or
  // adoption applied and the adapter stopped before storing it.
  private ownedTask(p: Prepared): string | null {
    return this.byExternal.get(p.external) ?? null;
  }

  // The same for a milestone kept as a step: its step is on the rock's task.
  // Only the adapter makes that sid, so the step is the snapshot's baseline
  // for every field, read with its due suffix stripped.
  private async takeBackStep(p: Prepared): Promise<Snapshot | null> {
    const rock = this.snaps.get(p.step!.rockSnapId);
    const task = rock ? await this.task(rock.task_sid) : null;
    const step = task?.steps.find((x) => x.id.toLowerCase() === p.step!.sid);
    if (!rock || !step) return null;
    const base = stepHashes(step);
    const snap = this.newSnapshot(p, rock.task_sid, rock.list_sid, base, base);
    await this.save(snap);
    return snap;
  }

  // What the feed shows for a snapshot's task, or its step.
  private async readBack(snap: Snapshot): Promise<FieldValues | null> {
    const task = await this.task(snap.task_sid);
    if (!task) return null;
    if (!snap.step) return hashPotem(task);
    const step = task.steps.find((x) => x.id.toLowerCase() === snap.step);
    return step ? stepHashes(step) : null;
  }

  // A task the adapter created (its sid is createdSid) takes the task as the
  // baseline for every field, so a completion made in Ninety meanwhile is
  // still sent. An adopted task keeps Ninety's completion as its baseline:
  // adoption never touches status.
  private async takeBack(p: Prepared, sid: string): Promise<Snapshot | null> {
    const task = await this.task(sid);
    if (!task) return null;
    const base = hashPotem(task);
    const ninety = sid === createdSid(p.snapId, this.salt) ? base : { ...base, completed: p.hashes.completed };
    const snap = this.newSnapshot(p, sid, task.list_id?.toLowerCase() ?? p.target ?? "", ninety, base);
    await this.save(snap);
    return snap;
  }

  private async planExisting(p: Prepared, snap: Snapshot): Promise<Item | null> {
    if (snap.state === "owner_deleted" || snap.state === "deleted_by_adapter") return null;
    // A milestone made in the other form (milestones switched between tasks
    // and steps) is kept as it is and no longer updated, like an unmapped team.
    if (p.target === null || !snap.step !== !p.step) {
      if (snap.state === "live") {
        await this.save({ ...snap, state: "released" });
        this.report.released++;
      }
      return null;
    }
    if (p.target === undefined) return null;
    // Ninety archives completed to-dos in its weekly meeting; that isn't an edit.
    if (snap.missing) return p.archived ? null : this.adoptAgain(p, snap);
    if (snap.state === "released") {
      // Mapped to a list again, or its task back: still the adapter's task,
      // so it syncs again.
      snap = { ...snap, state: "live" };
      await this.save(snap);
    }
    if (p.archived) return null;
    if (p.step) return this.planStep(p, snap);
    const m = this.mirror.tasks[snap.task_sid];
    // The owner moved it out of every mapped list (spec, Ninety to Potem):
    // left alone while it is there, synced again once it is back in one.
    // The adapter's feed carries only its scope lists.
    if (m && (!m.list || !this.mirror.lists[m.list])) return null;
    // Only once the server has read the task's links: until then a missing
    // mark may only be unread.
    const linksRead = !!m && m.owner === ADAPTER && m.complete;
    if (p.url && linksRead && !m.links.some((l) => l.external_id === p.mark)) {
      return this.afterRejection(p.snapId, snap.list_sid, () => this.repairItem(p, snap, m));
    }
    // A milestone task's plain link to its rock, added once (an own rock's
    // only after the rock has a snapshot, rocks.ts says why). One the owner
    // removes stays removed.
    const rockLink = p.rockLink;
    if (rockLink && !snap.linked && linksRead && (!rockLink.rockSnapId || this.snaps.has(rockLink.rockSnapId))) {
      if (m.links.some((l) => l.url === rockLink.url)) {
        snap = { ...snap, linked: true };
        await this.save(snap);
      } else {
        const link = uuidFrom(`${p.snapId}|link|${snap.counter + 1}`, this.salt);
        return this.afterRejection(p.snapId, snap.list_sid, () =>
          this.stored(p, snap, { kind: "link" }, [{ op: "link.create", sid: link, fields: { task_id: snap.task_sid, url: rockLink.url } }]),
        );
      }
    }
    if (p.target !== snap.list_sid) return this.stored(p, snap, { kind: "move", list: p.target }, [{ op: "task.move", sid: snap.task_sid, fields: { list_id: p.target } }]);
    const fields = changed(snap.ninety, p.hashes);
    if (fields.length === 0) return null;
    await this.noteOverwrites(p, snap, fields);
    return this.updateItem(p, snap, fields);
  }

  // A missing snapshot whose task the feed carries in a scope list, owned by
  // no adapter, with the to-do's link: the server forgot it was the
  // adapter's (a server-only removal, then a new enable). The adoption
  // link.update makes it the adapter's again under the same snapshot, so the
  // baselines carry on and the next round plans as for any live task. Its id
  // is numbered from the snapshot's counter (stored first): the first
  // adoption's fixed id would be answered from the server's old record.
  // Anything else out of reach (no link, a milestone, another adapter's)
  // waits and is never written to.
  private async adoptAgain(p: Prepared, snap: Snapshot): Promise<Item | null> {
    if (snap.step || !p.url || typeof p.target !== "string") return null;
    const m = this.mirror.tasks[snap.task_sid];
    if (!m || m.owner !== null || !m.list || !this.mirror.lists[m.list]) return null;
    const link = m.links.find((l) => l.url === p.url);
    if (!link) return null;
    const list = p.target;
    return this.afterRejection(p.snapId, list, async () => {
      const counter = snap.counter + 1;
      await this.save({ ...snap, counter });
      const mut = this.mutation(snapMutationId(snap, counter, this.salt), "link.update", link.id, { external_id: p.mark, url: p.url });
      return {
        snapId: p.snapId,
        mutations: [mut],
        settle: async (results) => {
          const o = outcome(results.get(mut.id));
          if (o.ok) {
            await this.d.store.putMeta(rejectionsKey(p.snapId), "");
            // The server logs the adoption, but this run's pull has already
            // passed: the feed carries the ownership change only on the next
            // pull, and this run's copy of the task is the pre-adoption one
            // (no `source`). So read the task itself, once.
            const read = await this.d.potem.task(snap.task_sid);
            const task = read?.source?.adapter === ADAPTER ? read : null;
            const s = this.snaps.get(p.snapId);
            if (s && task) {
              const { missing_passes: _, ...rest } = s;
              // The owner's edits made while the task wasn't the adapter's
              // are not sent to Ninety: outbound's baseline is the task as
              // adopted. The Ninety side keeps its baseline, so Ninety's own
              // changes since still come in.
              await this.save({ ...rest, potem: hashPotem(task), state: "live", missing: false });
            }
            this.report.adopted++;
          } else if (o.rejected) {
            await this.reject(p.snapId, list, o.rejected);
          } else {
            this.done.add(p.snapId);
          }
        },
      };
    });
  }

  // Fields the owner changed since the snapshot, to another value than the
  // one Ninety's is about to replace them with: a conflict Ninety wins.
  private async noteOverwrites(p: Prepared, snap: Snapshot, fields: SyncedField[]): Promise<void> {
    const task = await this.task(snap.task_sid);
    if (!task) return;
    const now = hashPotem(task);
    for (const f of fields) if (now[f] !== snap.potem[f] && now[f] !== p.hashes[f]) this.report.overwritten.push(`${p.snapId}:${f}`);
  }

  // Repairs and links that the server refused wait like a refused create
  // (Rejection), then try again under a new id.
  private async afterRejection(snapId: string, list: string, make: () => Item | Promise<Item>): Promise<Item | null> {
    const r = await this.rejected(snapId);
    if (r && this.wait(r, list)) return this.leave(snapId, r.error);
    return make();
  }

  // A milestone kept as a step, on its rock's task as the rock's snapshot
  // has it now. A step gone from that task, once the server has read the
  // task's steps, was deleted by the owner: never made again. When the
  // rock's snapshot names another task than the step's, the step may only
  // not have come along: it is left as it is (nothing written, so nothing
  // flips back and forth) and reported.
  private async planStep(p: Prepared, snap: Snapshot): Promise<Item | null> {
    const rock = this.snaps.get(p.step!.rockSnapId);
    const taskSid = rock?.task_sid ?? snap.task_sid;
    const task = await this.task(taskSid);
    if (!task) return null;
    if (task.subresources_complete && !task.steps.some((x) => x.id.toLowerCase() === snap.step)) {
      if (taskSid !== snap.task_sid) return this.leave(p.snapId, "step_task_changed");
      await this.ownerDeleted(snap);
      return null;
    }
    const fields = changed(snap.ninety, p.hashes);
    return fields.length ? this.updateItem(p, snap, fields) : null;
  }

  private async planNew(p: Prepared): Promise<Item | null> {
    if (p.archived || typeof p.target !== "string") return null;
    if (this.globalBlock || this.blocked.has(p.target)) return null;
    if (p.step) return this.planNewStep(p);
    const candidates = p.url ? (this.byUrl.get(p.url) ?? []) : [];
    if (candidates.length > 1) return this.leave(p.snapId, "ambiguous_adoption");
    const r = await this.rejected(p.snapId);
    if (r && this.wait(r, p.target)) return this.leave(p.snapId, r.error);
    const suffix = r ? `-r${r.n}` : "";
    if (candidates.length === 1) return this.adoptItem(p, candidates[0], suffix);
    // Completed to-dos are imported only within import_completed_days. An
    // existing linked task (above) is adopted whatever its age: that links
    // a task the owner already has, it doesn't import one.
    if (p.completed) {
      const days = this.settings.import_completed_days;
      if (days <= 0 || Number.isNaN(p.doneMs) || p.doneMs < this.d.now.getTime() - days * DAY_MS) return null;
    }
    return this.createItem(p, suffix);
  }

  // A step waits for its rock's task. Done milestones are steps too: they
  // are the rock's progress, not an import.
  private async planNewStep(p: Prepared): Promise<Item | null> {
    const rock = this.snaps.get(p.step!.rockSnapId);
    if (!rock || rock.state !== "live" || rock.missing || !this.mirror.tasks[rock.task_sid]) return null;
    const r = await this.rejected(p.snapId);
    if (r && this.wait(r, p.target as string)) return this.leave(p.snapId, r.error);
    return this.stepCreateItem(p, rock, r ? `-r${r.n}` : "");
  }

  // A fixed id (create, adoption) that the server rejected stays rejected for
  // good: a resend is answered from the stored result. After a rejection the
  // next attempt gets a new id, so a refusal that no longer holds (a list the
  // owner since remapped) doesn't block the to-do forever; see Rejection for
  // when that attempt is made.
  private async rejected(snapId: string): Promise<Rejection | null> {
    const raw = await this.d.store.getMeta(rejectionsKey(snapId));
    return raw ? (JSON.parse(raw) as Rejection) : null;
  }

  private rejection(prev: Rejection | undefined | null, list: string | null, error: string): Rejection {
    return { n: (prev?.n ?? 0) + 1, list, settings_rev: this.settingsRev, resets: this.mirror.resets, at: this.d.now.getTime(), error: errorCode(error) };
  }

  // True while nothing that could change the answer has changed.
  private wait(r: Rejection, list: string | null | undefined): boolean {
    if ((list ?? null) !== r.list || r.settings_rev !== this.settingsRev || r.resets !== this.mirror.resets) return false;
    const backoff = Math.min(2 ** r.n * this.settings.poll_minutes * 60_000, MAX_BACKOFF_MS);
    return this.d.now.getTime() < r.at + backoff;
  }

  private async reject(snapId: string, list: string | null, error: string): Promise<void> {
    const r = this.rejection(await this.rejected(snapId), list, error);
    await this.d.store.putMeta(rejectionsKey(snapId), JSON.stringify(r));
    this.leave(snapId, r.error);
  }

  private mutation(id: string, op: Mutation["op"], sid: string, fields: Record<string, unknown>): Mutation {
    return { id, at: this.d.now.toISOString(), op, sid, fields };
  }

  private createItem(p: Prepared, suffix: string): Item {
    const sid = createdSid(p.snapId, this.salt);
    const list = p.target as string;
    const fields: Record<string, unknown> = { list_id: list, title: titleOf(p), source_external_id: p.mark };
    // No marked link (a milestone): the task is owned through the mark alone.
    if (p.url) fields.link = { url: p.url, external_id: p.mark };
    if (p.body.trim() !== "") fields.body = p.body;
    if (p.due) fields.due = p.due;
    if (p.completed) fields.status = "completed";
    const m = this.mutation(createId(p.snapId, suffix, this.salt), "task.create", sid, fields);
    return {
      snapId: p.snapId,
      mutations: [m],
      settle: async (results) => {
        const o = outcome(results.get(m.id));
        if (o.ok) {
          const task = await this.task(sid);
          if (!task) return this.vanished(p, sid, list);
          // The baseline is the task as made; the next round sends whatever
          // differs from the to-do (its comments, or a field a resent create
          // didn't carry).
          const base = hashPotem(task);
          await this.save(this.newSnapshot(p, sid, task.list_id?.toLowerCase() ?? list, base, base));
          this.report.created++;
        } else if (o.rejected === "deleted") {
          // The sid this create would make was made and deleted before the
          // adapter stored it: judged like any vanished task.
          await this.vanished(p, sid, list);
        } else if (o.rejected) {
          await this.reject(p.snapId, list, o.rejected);
        } else {
          this.done.add(p.snapId);
        }
      },
    };
  }

  // A milestone's step on its rock's task, under a sid derived from the
  // milestone, so a resend makes one step and the owner's own steps (other
  // sids) are never touched.
  private stepCreateItem(p: Prepared, rock: Snapshot, suffix: string): Item {
    const sid = p.step!.sid;
    // Its own id form: the same milestone may later be created as a task
    // (its rock reassigned), and an id the server has seen is answered from
    // the stored result.
    const m = this.mutation(createId(p.snapId, `-step${suffix}`, this.salt), "step.create", sid, { task_id: rock.task_sid, title: stepTitle(titleOf(p), p.due), checked: p.completed });
    return {
      snapId: p.snapId,
      mutations: [m],
      settle: async (results) => {
        const o = outcome(results.get(m.id));
        const snap = () => this.newSnapshot(p, rock.task_sid, rock.list_sid, p.hashes, p.hashes);
        if (o.ok) {
          const s = snap();
          const base = (await this.readBack(s)) ?? p.hashes;
          await this.save({ ...s, ninety: base, potem: base });
          this.report.created++;
        } else if (o.rejected === "deleted") {
          // Made and deleted before the adapter stored it: the owner's delete.
          await this.ownerDeleted(snap());
          this.done.add(p.snapId);
        } else if (o.rejected) {
          await this.reject(p.snapId, p.target as string, o.rejected);
        } else {
          this.done.add(p.snapId);
        }
      },
    };
  }

  // A create or adoption applied (now, or in an earlier run that stopped
  // before storing it) but its task is gone from the feed and GET /tasks.
  // The snapshot is written anyway, missing, so the to-do isn't sent again
  // every run; a deletion record seen for it decides owner_deleted as for any
  // other task.
  private async vanished(p: Prepared, sid: string, list: string): Promise<void> {
    const snap: Snapshot = { ...this.newSnapshot(p, sid, list, p.hashes, p.hashes), missing: true };
    await this.save(snap);
    if (this.feed.noted(sid) && (await this.feed.wasDeleted(sid))) await this.ownerDeleted(snap);
    this.done.add(p.snapId);
  }

  // The adoption link.update: the server writes the ownership row and the
  // mark. Adoption sets the title, due date, note and comments from Ninety in
  // the next round and never touches status: the baseline takes Potem's
  // values, with Ninety's completion, so only the other fields differ.
  private adoptItem(p: Prepared, c: { task: string; link: string }, suffix: string): Item {
    const m = this.mutation(adoptId(p.snapId, suffix, this.salt), "link.update", c.link, { external_id: p.mark, url: p.url });
    return {
      snapId: p.snapId,
      mutations: [m],
      settle: async (results) => {
        const o = outcome(results.get(m.id));
        if (o.ok) {
          if (!(await this.takeBack(p, c.task))) return this.vanished(p, c.task, p.target as string);
          this.report.adopted++;
        } else if (o.rejected) {
          await this.reject(p.snapId, p.target as string, o.rejected);
        } else {
          this.done.add(p.snapId);
        }
      },
    };
  }

  private updateItem(p: Prepared, snap: Snapshot, fields: SyncedField[]): Promise<Item> {
    const f: Record<string, unknown> = {};
    const ninety: Partial<FieldValues> = {};
    for (const field of fields) ninety[field] = p.hashes[field];
    if (snap.step) {
      // The due date lives in the step's title.
      if (fields.includes("title") || fields.includes("due")) f.title = stepTitle(titleOf(p), p.due);
      if (fields.includes("completed")) f.checked = p.completed;
      return this.stored(p, snap, { kind: "update", ninety }, [{ op: "step.update", sid: snap.step, fields: f }]);
    }
    for (const field of fields) {
      if (field === "title") f.title = titleOf(p);
      else if (field === "body") f.body = p.body;
      else if (field === "due") f.due = p.due;
      // Only completion: the owner's inProgress or waitingOnOthers is never
      // written, and reopen puts back what completion replaced.
      else if (field === "completed") f.status = p.completed ? "completed" : "reopen";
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
    const link = uuidFrom(`${p.snapId}|link|${snap.counter + 1}`, this.salt);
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
    const mutations = ops.map((o, i) => this.mutation(snapMutationId(snap, snap.counter + i + 1, this.salt), o.op, o.sid, o.fields));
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
            const potem = await this.readBack(snap);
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
          } else if (pending.kind === "repair") {
            this.report.repaired++;
          } else if (pending.kind === "link") {
            next.linked = true;
            await this.d.store.putMeta(rejectionsKey(p.snapId), "");
          }
          await this.save(next);
        } else if (rejected && !rejected.ok) {
          // A rejection is final for this id; the next plan numbers a new one
          // (stored() already moved the counter past it). So is
          // mutation_id_conflict: the op goes again next run under a new id.
          await this.d.store.putMeta(pendingKey(p.snapId), "");
          const code = errorCode(rejected.rejected ?? "rejected");
          const snap = this.snaps.get(p.snapId);
          // A refused repair or link would be planned again every run: it
          // waits like a refused create (a repair only for adapter_scope, the
          // one refusal it can outlive).
          if (snap && (pending.kind === "link" || (pending.kind === "repair" && code === "adapter_scope"))) return this.reject(p.snapId, snap.list_sid, code);
          this.report.errors.push(`${p.snapId}: ${code}`);
          this.done.add(p.snapId);
        } else {
          // Not tried, or failed with retry: the same mutations go next run.
          this.done.add(p.snapId);
        }
      },
    };
  }

  private leave(snapId: string, error: string): null {
    this.report.errors.push(`${snapId}: ${error}`);
    this.done.add(snapId);
    return null;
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
    if (e instanceof BudgetExhausted) {
      // The tick's share of calls is spent (budget.ts): the rest waits for the next tick.
      run.report.errors.push("budget_exhausted");
    } else if (e instanceof CredentialRevoked) {
      run.report.errors.push("credential_revoked");
      run.report.stopped = "credential_revoked";
    } else if (e instanceof PotemError) {
      run.report.errors.push(`potem_${e.status}_${errorCode(e.code)}`);
    } else if (e instanceof NinetyError && e.code === "unauthorized") {
      // Ninety refused the token on a later read: the same stop as identity's.
      run.report.errors.push("ninety_unauthorized");
      run.report.stopped = "token_refused";
    } else if (e instanceof NinetyError) {
      run.report.errors.push(`ninety_${e.code}`);
    } else {
      throw e;
    }
  }
  return run.report;
}
