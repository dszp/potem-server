// To-dos gone from the caller's results (spec "Ninety to Potem" rule 5). A
// to-do leaves the results when it is deleted, reassigned, or archived, so
// the adapter asks why before touching its task, and deletes nothing on a
// guess:
// - Admin path first: GET /todos/company?deleted=true lists deletions. A 403
//   means the token's user isn't an admin: meta role=member, and each id is
//   read with GET /todos/{id}. The company call is tried again every tick,
//   so a promotion is noticed.
// - GET /todos/{id}: 404 is deleted; the caller's own to-do is present (an
//   archived one, for example) and keeps its task; another user's is
//   reassigned. Any failure but a 401 is unknown and keeps the task.
// - Deleted or reassigned: the task is deleted, as Ninety's integration does
//   (spec rule 5).
// - The circuit breaker: a pass that would delete more than 5 tasks, or more
//   than 10 % of the live snapshots, deletes nothing and is held (meta
//   deletions:held, its to-do ids) until the owner confirms that exact count
//   (confirmDeletions). The confirmed pass deletes only if it finds exactly
//   the held to-dos; any other pass drops the confirmation and is held anew.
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

const unauthorized = (e: unknown) => e instanceof NinetyError && e.code === "unauthorized";

export async function resolveGone(ids: string[], d: { ninety: NinetyClient; selfUserId: string; store: AdapterStore }): Promise<Map<string, GoneState>> {
  const out = new Map<string, GoneState>(ids.map((id) => [id, "unknown"]));
  if (ids.length === 0) return out;
  try {
    const deleted = new Set((await d.ninety.companyTodos({ deleted: true })).filter((t) => t.deleted !== false).map((t) => t.id));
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
      out.set(id, t === null ? "deleted" : t.userId === d.selfUserId ? "present" : "reassigned");
    } catch (e) {
      if (!(e instanceof NinetyError) || unauthorized(e)) throw e;
    }
  }
  return out;
}

interface Pass {
  ids: string[]; // to-do ids, sorted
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

// One deletion pass. `present`: the ids of the to-dos the caller's query
// returned this tick.
export async function deleteGone(d: GoneDeps, present: Set<string>): Promise<GoneResult> {
  const result: GoneResult = { deleted: 0, errors: [] };
  const snaps = await d.store.snapshots();
  // A missing snapshot's task isn't in the feed: it counts as nothing here
  // and is never deleted.
  const live = snaps.filter((s) => s.state === "live" && !s.missing);
  const candidates = live.filter((s) => s.kind === "todo" && !present.has(todoIdOf(s)));
  const states = await resolveGone(candidates.map(todoIdOf), d);
  const doomed = candidates.filter((s) => {
    const g = states.get(todoIdOf(s));
    return g === "deleted" || g === "reassigned";
  });

  const pass: Pass = { ids: doomed.map(todoIdOf).sort(), count: doomed.length };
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

  // Deletes stored earlier and not yet answered go again first.
  const send: { snapId: string; m: Mutation }[] = [];
  for (const s of snaps) {
    if (s.state !== "deleted_by_adapter") continue;
    const raw = await d.store.getMeta(pendingKey(s.id));
    const p = raw ? (JSON.parse(raw) as { kind: string; mutations: Mutation[] }) : null;
    if (p?.kind === "delete") send.push({ snapId: s.id, m: p.mutations[0] });
  }
  for (const s of doomed) {
    const counter = s.counter + 1;
    const m: Mutation = { id: mutationId(s.id, counter), at: d.now.toISOString(), op: "task.delete", sid: s.task_sid, fields: {} };
    // Nothing else for this to-do will be sent again.
    await d.store.putMeta(rejectionsKey(s.id), "");
    await d.store.putMeta(pendingKey(s.id), JSON.stringify({ kind: "delete", mutations: [m] }));
    // Flagged first, so the deletion that comes back in the feed is known as
    // the adapter's own and the to-do is never recreated.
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
