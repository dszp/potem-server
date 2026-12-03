// To-dos gone from the caller's results (spec "Ninety to Potem" rule 5). A
// to-do leaves the results when it is deleted, reassigned, or archived, so
// the adapter asks why before touching its task, and deletes nothing on a
// guess:
// - Admin path first: GET /todos/company?deleted=true lists deletions. A 403
//   means the token's user isn't an admin: meta role=member, and each id is
//   read with GET /todos/{id}. The company call is tried again every tick,
//   so a promotion is noticed.
// - A company row is proof only when it is marked `deleted: true` and is the
//   caller's: the deleted=true listing returns live to-dos too, with
//   `deleted` false or absent.
// - GET /todos/{id}: the caller's own to-do is present (an archived one, for
//   example) and keeps its task; another user's is reassigned. A 404 is
//   deleted only on two ticks in a row (meta gone:404 holds the ids that
//   answered 404 on the last tick), so one wrong answer deletes nothing.
//   Any failure but a 401 is unknown and keeps the task.
// - Deleted or reassigned: the task is deleted, as Ninety's integration does
//   (spec rule 5).
// - The circuit breaker: a pass that would delete more than 5 tasks, or more
//   than 10 % of the live snapshots, deletes nothing and is held (meta
//   deletions:held, its snapshot ids) until the owner confirms that exact
//   count (confirmDeletions). The confirmed pass deletes only if it finds
//   exactly the held records; any other pass drops the confirmation and is
//   held anew. Rocks and milestones count with the to-dos.
// Rocks and milestones (rocks.ts) follow the same rules, by id only: GET
// /rocks/{id} or /milestones/{id}; a 404 counts on two ticks in a row (meta
// gone:404:records, by snapshot id), a record marked deleted that is the
// caller's is deleted, another owner is reassigned, anything else is present,
// and a failed read is unknown. The company listings GET /rocks/company and
// /milestones/company exist too, but rocks are few, so the per-id read is
// enough. Only snapshots the tick actually read can be judged (covers): a
// failed or partial rock read judges none of them.
// The caller runs this only after the tick's identity check passed, so the
// self user id is known.

import { NinetyError, type NinetyClient } from "@potem/ninety/client";
import { mutationId, pendingKey, rejectionsKey } from "./ids";
import type { AdapterStore, Mutation, PotemApi, Snapshot } from "./ports";
import { errorCode, outcome } from "./results";

export type GoneState = "present" | "deleted" | "reassigned" | "unknown";

export const ROLE_META = "role";
const HELD_META = "deletions:held";
const CONFIRMED_META = "deletions:confirmed";
const MAX_PASS = 5;
const MAX_SHARE = 0.1;
const MAX_BATCH = 25;
const NOT_FOUND_META = "gone:404";
const RECORDS_NOT_FOUND_META = "gone:404:records";

const unauthorized = (e: unknown) => e instanceof NinetyError && e.code === "unauthorized";

export async function resolveGone(ids: string[], d: { ninety: NinetyClient; selfUserId: string; store: AdapterStore }): Promise<Map<string, GoneState>> {
  const out = new Map<string, GoneState>(ids.map((id) => [id, "unknown"]));
  const raw = await d.store.getMeta(NOT_FOUND_META);
  const lastNotFound = new Set<string>(raw ? (JSON.parse(raw) as string[]) : []);
  const notFound: string[] = [];
  const done = async () => {
    // Replaced every tick: an id that didn't answer 404 this tick starts over.
    if (notFound.length > 0 || lastNotFound.size > 0) await d.store.putMeta(NOT_FOUND_META, notFound.length ? JSON.stringify(notFound) : "");
    return out;
  };
  if (ids.length === 0) return done();
  try {
    const rows = await d.ninety.companyTodos({ deleted: true });
    const deleted = new Set(rows.filter((t) => t.deleted === true && t.userId === d.selfUserId).map((t) => t.id));
    await d.store.putMeta(ROLE_META, "admin");
    for (const id of ids) if (deleted.has(id)) out.set(id, "deleted");
  } catch (e) {
    if (!(e instanceof NinetyError) || unauthorized(e)) throw e;
    if (e.code === "forbidden") await d.store.putMeta(ROLE_META, "member");
  }
  for (const id of ids) {
    if (out.get(id) !== "unknown") continue;
    try {
      const t = await d.ninety.getTodo(id);
      if (t === null) {
        notFound.push(id);
        if (lastNotFound.has(id)) out.set(id, "deleted");
      } else out.set(id, t.userId === d.selfUserId ? "present" : "reassigned");
    } catch (e) {
      if (!(e instanceof NinetyError) || unauthorized(e)) throw e;
    }
  }
  return done();
}

// Rocks and milestones by snapshot id (rock-<id>, milestone-<id>); the
// answer is keyed the same way.
export async function resolveRecordsGone(snapIds: string[], d: { ninety: NinetyClient; selfUserId: string; store: AdapterStore }): Promise<Map<string, GoneState>> {
  const out = new Map<string, GoneState>(snapIds.map((id) => [id, "unknown"]));
  const raw = await d.store.getMeta(RECORDS_NOT_FOUND_META);
  const lastNotFound = new Set<string>(raw ? (JSON.parse(raw) as string[]) : []);
  const notFound: string[] = [];
  for (const snapId of snapIds) {
    const milestone = snapId.startsWith("milestone-");
    const id = snapId.slice(snapId.indexOf("-") + 1);
    try {
      const r = milestone ? await d.ninety.getMilestone(id) : await d.ninety.getRock(id);
      if (r === null) {
        notFound.push(snapId);
        if (lastNotFound.has(snapId)) out.set(snapId, "deleted");
      } else if (r.userId !== d.selfUserId) out.set(snapId, "reassigned");
      else out.set(snapId, ("isDeleted" in r ? r.isDeleted : r.deleted) === true ? "deleted" : "present");
    } catch (e) {
      if (!(e instanceof NinetyError) || unauthorized(e)) throw e;
    }
  }
  if (notFound.length > 0 || lastNotFound.size > 0) await d.store.putMeta(RECORDS_NOT_FOUND_META, notFound.length ? JSON.stringify(notFound) : "");
  return out;
}

interface Pass {
  ids: string[]; // snapshot ids, sorted
  count: number;
}

async function readPass(store: AdapterStore, key: string): Promise<Pass | null> {
  const raw = await store.getMeta(key);
  return raw ? (JSON.parse(raw) as Pass) : null;
}

// The owner's confirm_deletions action, with the count the apps showed.
export async function confirmDeletions(
  store: AdapterStore,
  count: number,
): Promise<{ ok: true } | { error: "invalid_state"; status: 409 } | { error: "confirmation_mismatch"; status: 422; pending_deletions: number }> {
  const held = await readPass(store, HELD_META);
  if (!held) return { error: "invalid_state", status: 409 };
  if (count !== held.count) return { error: "confirmation_mismatch", status: 422, pending_deletions: held.count };
  await store.putMeta(CONFIRMED_META, JSON.stringify(held));
  return { ok: true };
}

export interface GoneDeps {
  potem: PotemApi;
  ninety: NinetyClient;
  store: AdapterStore;
  now: Date;
  selfUserId: string;
}

export interface GoneResult {
  deleted: number;
  // Set when the circuit breaker held the pass: how many it would delete.
  held?: number;
  errors: string[];
}

const todoIdOf = (s: Snapshot) => s.id.slice("todo-".length);

// What this tick read: the snapshot ids of the records it returned, and
// which snapshots it can judge (to-dos always; rocks and milestones per
// rocks.ts rockCoverage).
export interface Seen {
  present: Set<string>;
  covers: (s: Snapshot) => boolean;
}

// One deletion pass.
export async function deleteGone(d: GoneDeps, seen: Seen): Promise<GoneResult> {
  const result: GoneResult = { deleted: 0, errors: [] };
  const snaps = await d.store.snapshots();
  // A missing snapshot's task isn't in the feed: it counts as nothing here
  // and is never deleted.
  const live = snaps.filter((s) => s.state === "live" && !s.missing);
  const candidates = live.filter((s) => seen.covers(s) && !seen.present.has(s.id));
  const todos = candidates.filter((s) => s.kind === "todo");
  const todoStates = await resolveGone(todos.map(todoIdOf), d);
  const recordStates = await resolveRecordsGone(candidates.filter((s) => s.kind !== "todo").map((s) => s.id), d);
  const doomed = candidates.filter((s) => {
    const g = s.kind === "todo" ? todoStates.get(todoIdOf(s)) : recordStates.get(s.id);
    return g === "deleted" || g === "reassigned";
  });

  const pass: Pass = { ids: doomed.map((s) => s.id).sort(), count: doomed.length };
  if (pass.count > MAX_PASS || pass.count > live.length * MAX_SHARE) {
    const confirmed = await readPass(d.store, CONFIRMED_META);
    if (!confirmed || confirmed.ids.join() !== pass.ids.join()) {
      await d.store.putMeta(CONFIRMED_META, "");
      await d.store.putMeta(HELD_META, JSON.stringify(pass));
      result.held = pass.count;
      result.errors.push("deletions_held");
      return result;
    }
  }
  await d.store.putMeta(HELD_META, "");
  await d.store.putMeta(CONFIRMED_META, "");

  // Deletes stored earlier and not yet answered go again first, unless the
  // to-do is back in the results: then the stored delete is dropped (if it
  // was sent and applied, the task is gone and the feed says so; inbound
  // never recreates a deleted_by_adapter snapshot).
  const send: { snapId: string; m: Mutation }[] = [];
  for (const s of snaps) {
    if (s.state !== "deleted_by_adapter") continue;
    const raw = await d.store.getMeta(pendingKey(s.id));
    const p = raw ? (JSON.parse(raw) as { kind: string; mutations: Mutation[] }) : null;
    if (p?.kind !== "delete") continue;
    if (seen.present.has(s.id)) await d.store.putMeta(pendingKey(s.id), "");
    else send.push({ snapId: s.id, m: p.mutations[0] });
  }
  for (const s of doomed) {
    const counter = s.counter + 1;
    // A milestone kept as a step loses only its step; the rock's task stays.
    const m: Mutation = s.step
      ? { id: mutationId(s.id, counter), at: d.now.toISOString(), op: "step.delete", sid: s.step, fields: {} }
      : { id: mutationId(s.id, counter), at: d.now.toISOString(), op: "task.delete", sid: s.task_sid, fields: {} };
    // Nothing else for this to-do will be sent again.
    await d.store.putMeta(rejectionsKey(s.id), "");
    // The stored delete is written before the snapshot is flagged: a flagged
    // snapshot with no stored delete would leave its task in Potem for good
    // (nothing plans for a deleted_by_adapter snapshot). The other order's
    // gap, a stored delete on a live snapshot, is safe: nothing was sent yet;
    // the next pass dooms it again under the same id, or inbound drops it if
    // the to-do is back (inbound.ts plan).
    await d.store.putMeta(pendingKey(s.id), JSON.stringify({ kind: "delete", mutations: [m] }));
    // Flagged before the delete is sent, so the deletion that comes back in
    // the feed is known as the adapter's own and the to-do is never recreated.
    await d.store.putSnapshot({ ...s, state: "deleted_by_adapter", counter });
    send.push({ snapId: s.id, m });
  }

  for (let i = 0; i < send.length; i += MAX_BATCH) {
    const batch = send.slice(i, i + MAX_BATCH);
    const results = new Map((await d.potem.mutate(batch.map((b) => b.m))).map((r) => [r.id, r]));
    for (const { snapId, m } of batch) {
      const o = outcome(results.get(m.id));
      if (o.ok) result.deleted++;
      else if (o.rejected) result.errors.push(`${snapId}: ${errorCode(o.rejected)}`);
      // Answered either way: a rejection is final for this id.
      if (o.ok || o.rejected) await d.store.putMeta(pendingKey(snapId), "");
    }
  }
  return result;
}
