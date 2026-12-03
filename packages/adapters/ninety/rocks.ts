// Rocks and milestones (spec "Ninety to Potem" rule 7), one way, Ninety to
// Potem. Only the token user's own rocks sync, and only their own milestones
// on those rocks. inbound.ts runs them through the same machinery as to-dos
// (mutation ids, pending replay, rejections, gone.ts deletions); this file
// reads them and describes each as an Upstream record.
//
// - A rock is a task in its team's rocks list, marked ninety:rock-<id>, with a
//   marked link to https://app.ninety.io/company/<companyId>/rocks/<id>
//   (shape unconfirmed: owner gate G3).
// - milestones "tasks": a task in the same list, marked
//   ninety:milestone-<id>, with no marked link. Its rock's URL is a plain
//   link, added once the rock has a snapshot: the server refuses a create
//   whose link URL is already on a task in scope (duplicate_link), so a
//   milestone carrying it first would keep the rock out for good.
// - milestones "steps": a step of the rock's task, with a sid derived from the
//   milestone, titled `<title> (due YYYY-MM-DD)` and checked when done. The
//   suffix is stripped when the step is read back, so it never reads as a
//   change. Steps the owner added by hand have other sids and are never
//   touched.
//
// Reads, each tick that has rocks mapped or rock snapshots to keep: the
// user's active rocks and archived rocks (two paged queries, every future
// scope), and the milestones of each active rock. Archived rocks are read so
// they stay present and cost no GET by id; their milestones aren't read, and
// such milestones are left alone. A read that fails reads nothing: gone.ts
// judges only what this tick actually read (covers).

import { NinetyError, type NinetyClient } from "@potem/ninety/client";
import type { NinetyMilestone, NinetyRock } from "@potem/ninety/types";
import type { Upstream } from "./mapping";
import { uuidFrom } from "./ids";
import { descriptionToMarkdown } from "./markdown";
import type { FeedStep, ListRef, NinetySettings, Snapshot } from "./ports";
import { canonicalTitle, hashValues, type FieldValues } from "./snapshot";

const HEX24 = /^[0-9a-f]{24}$/;
const DUE_SUFFIX = / \(due (\d{4}-\d{2}-\d{2})\)$/;

export interface RockRead {
  // False when the rock query failed: nothing about rocks is known this tick.
  ok: boolean;
  rocks: NinetyRock[];
  milestones: NinetyMilestone[];
  // The rocks whose milestones were read this tick.
  milestonesRead: Set<string>;
  errors: string[];
}

const nothing = (errors: string[] = []): RockRead => ({ ok: false, rocks: [], milestones: [], milestonesRead: new Set(), errors });

const unauthorized = (e: unknown) => e instanceof NinetyError && e.code === "unauthorized";

// Whether this tick reads rocks: a team maps them, or a rock or milestone
// snapshot can still change (a team mapped off releases its rocks).
export function rocksWanted(s: NinetySettings, snaps: Iterable<Snapshot>): boolean {
  if (Object.values(s.teams).some((t) => t.rocks !== null)) return true;
  for (const x of snaps) if (x.kind !== "todo" && (x.state === "live" || x.state === "released")) return true;
  return false;
}

export async function readRocks(ninety: NinetyClient, self: string): Promise<RockRead> {
  const errors: string[] = [];
  let found: NinetyRock[];
  try {
    found = [...(await ninety.queryRocks({ userIds: [self] })), ...(await ninety.queryRocks({ userIds: [self], archived: true }))];
  } catch (e) {
    if (!(e instanceof NinetyError) || unauthorized(e)) throw e;
    return nothing([`ninety_rocks_${e.code}`]);
  }
  const rocks = new Map<string, NinetyRock>();
  for (const r of found) {
    if (r.userId !== self || r.deleted === true) continue;
    if (!HEX24.test(r.id) || !HEX24.test(r.companyId)) {
      errors.push("bad_rock_id");
      continue;
    }
    rocks.set(r.id, r);
  }
  const milestones: NinetyMilestone[] = [];
  const milestonesRead = new Set<string>();
  for (const r of rocks.values()) {
    if (r.archived) continue;
    try {
      for (const m of await ninety.rockMilestones(r.id)) {
        if (m.userId !== self || m.isDeleted === true || m.rockId !== r.id) continue;
        if (!HEX24.test(m.id)) errors.push("bad_milestone_id");
        else milestones.push(m);
      }
      milestonesRead.add(r.id);
    } catch (e) {
      if (!(e instanceof NinetyError) || unauthorized(e)) throw e;
      errors.push(`ninety_milestones_${e.code}`);
    }
  }
  return { ok: true, rocks: [...rocks.values()], milestones, milestonesRead, errors };
}

// The snapshot ids this tick read, and which snapshots it can judge gone: a
// rock when the rock query worked; a milestone when its rock's milestones
// were read, or its rock is missing from the results (then the milestone is
// asked about by id).
export function rockCoverage(read: RockRead): { present: string[]; covers: (s: Snapshot) => boolean } {
  const rockIds = new Set(read.rocks.map((r) => r.id));
  return {
    present: [...read.rocks.map((r) => `rock-${r.id}`), ...read.milestones.map((m) => `milestone-${m.id}`)],
    covers: (s) => {
      if (!read.ok) return false;
      if (s.kind === "rock") return true;
      return s.parent !== undefined && (read.milestonesRead.has(s.parent) || !rockIds.has(s.parent));
    },
  };
}

export const rockUrl = (r: NinetyRock) => `https://app.ninety.io/company/${r.companyId}/rocks/${r.id}`;
export const stepSid = (snapId: string) => uuidFrom(`${snapId}|step`);

const dueOf = (d: string | null | undefined) => /^\d{4}-\d{2}-\d{2}/.exec(d ?? "")?.[0] ?? null;
const doneMs = (...ds: (string | undefined)[]) => Date.parse(ds.find((d) => d) ?? "");

// The rocks and milestones as inbound's records, rocks first so a rock's task
// exists before its milestones need it.
export function rockRecords(read: RockRead, s: NinetySettings): Upstream[] {
  const out: Upstream[] = [];
  const byId = new Map(read.rocks.map((r) => [r.id, r]));
  // A team with no row, or rocks mapped off: not synced (released if it was).
  const row = (team: string) => (Object.hasOwn(s.teams, team) ? s.teams[team] : null);
  for (const r of read.rocks) {
    const snapId = `rock-${r.id}`;
    out.push({
      snapId,
      kind: "rock",
      external: snapId,
      url: rockUrl(r),
      ref: row(r.teamId)?.rocks ?? null,
      title: r.title,
      body: descriptionToMarkdown(r.description ?? ""),
      due: dueOf(r.dueDate),
      completed: r.completed,
      archived: r.archived,
      doneMs: doneMs(r.completedDate, r.updatedAt),
      record: r,
      comments: [],
    });
  }
  for (const m of read.milestones) {
    const rock = byId.get(m.rockId)!;
    const snapId = `milestone-${m.id}`;
    const mapping = row(rock.teamId);
    const mode = mapping?.rocks ? mapping.milestones : "off";
    const ref: ListRef | null = mode === "off" ? null : mapping!.rocks;
    const base: Upstream = {
      snapId,
      kind: "milestone",
      external: snapId,
      url: null,
      parent: rock.id,
      ref,
      title: m.title,
      body: descriptionToMarkdown(m.description ?? ""),
      due: dueOf(m.dueDate),
      completed: m.isDone,
      archived: false,
      doneMs: doneMs(m.completedDate),
      record: m,
      comments: [],
    };
    if (mode === "steps") {
      out.push({ ...base, step: { rockSnapId: `rock-${rock.id}`, sid: stepSid(snapId) }, hashes: stepHashesOf(m) });
    } else {
      out.push({ ...base, rockLink: { url: rockUrl(rock), rockSnapId: `rock-${rock.id}` } });
    }
  }
  return out;
}

// --- milestones as steps ---

export function stepTitle(title: string, due: string | null): string {
  return due ? `${title} (due ${due})` : title;
}

// Only title, due date and completion travel to a step; the note and
// comments compare as empty on both sides ("[]" is snapshot.ts's canonical
// form of no comments).
function stepValues(title: string, due: string | null, done: boolean): FieldValues {
  return { title: canonicalTitle(title), body: "", due: due ?? "", completed: done ? "1" : "0", comments: "[]" };
}

export function stepHashesOf(m: NinetyMilestone): FieldValues {
  return hashValues(stepValues(m.title, dueOf(m.dueDate), m.isDone));
}

// A step as read back: the due suffix is stripped from the title and read
// as the due date.
export function stepHashes(step: FeedStep): FieldValues {
  const title = step.title ?? "";
  const due = DUE_SUFFIX.exec(title);
  return hashValues(stepValues(due ? title.slice(0, due.index) : title, due?.[1] ?? null, step.checked));
}
