import { describe, expect, it } from "vitest";
import { NinetyError, type NinetyClient } from "@potem/ninety/client";
import type { NinetyMilestone, NinetyRock } from "@potem/ninety/types";
import type { FeedStep, Snapshot } from "./ports";
import { readRocks, rockCoverage, stepHashes, stepHashesOf, stepTitle } from "./rocks";

const ME = "aaaaaaaaaaaaaaaaaaaaaaa9";
const SOMEONE = "aaaaaaaaaaaaaaaaaaaaaaa8";
const COMPANY = "aaaaaaaaaaaaaaaaaaaaaaa0";
const id = (n: number) => `dddddddddddddddddddd${n.toString(16).padStart(4, "0")}`;

const rock = (n: number, over: Partial<NinetyRock> = {}): NinetyRock => ({
  id: id(n), userId: ME, teamId: id(99), companyId: COMPANY, title: `Rock ${n}`, archived: false, deleted: false,
  completed: false, dueDate: "2026-12-31T00:00:00.000Z", statusCode: "ON_TRACK", ...over,
});
const ms = (n: number, rockN: number, over: Partial<NinetyMilestone> = {}): NinetyMilestone => ({
  id: id(100 + n), rockId: id(rockN), companyId: COMPANY, teamId: id(99), userId: ME, title: `Milestone ${n}`,
  dueDate: "2026-12-15T00:00:00.000Z", isDone: false, isDeleted: false, ...over,
});
const step = (title: string, checked = false): FeedStep => ({ id: "s", title, checked, checked_at: null, created_at: null, order: null });

function client(o: { active?: NinetyRock[]; archived?: NinetyRock[]; milestones?: Record<string, NinetyMilestone[] | NinetyError>; rocksError?: NinetyError }) {
  const calls: string[] = [];
  const c = {
    queryRocks: async (q: { archived?: boolean }) => {
      calls.push(q.archived ? "archived" : "active");
      if (o.rocksError) throw o.rocksError;
      return q.archived ? (o.archived ?? []) : (o.active ?? []);
    },
    rockMilestones: async (r: string) => {
      calls.push(`milestones ${r}`);
      const v = o.milestones?.[r] ?? [];
      if (v instanceof NinetyError) throw v;
      return v;
    },
  } as unknown as NinetyClient;
  return { c, calls };
}

describe("rocks: steps", () => {
  it("a step's title carries the due suffix, and reading it back strips it", () => {
    expect(stepTitle("Ship", "2026-12-15")).toBe("Ship (due 2026-12-15)");
    expect(stepTitle("Ship", null)).toBe("Ship");
    expect(stepHashes(step("Milestone 1 (due 2026-12-15)"))).toEqual(stepHashesOf(ms(1, 1)));
    expect(stepHashes(step("Milestone 1 (due 2026-12-15)", true))).toEqual(stepHashesOf(ms(1, 1, { isDone: true })));
    // A different date, or the suffix missing, is a change of the due date.
    expect(stepHashes(step("Milestone 1 (due 2026-12-16)")).due).not.toBe(stepHashesOf(ms(1, 1)).due);
    expect(stepHashes(step("Milestone 1")).title).toBe(stepHashesOf(ms(1, 1)).title);
    expect(stepHashes(step("Milestone 1")).due).not.toBe(stepHashesOf(ms(1, 1)).due);
  });

  it("a milestone's note and comments never count as a step change", () => {
    expect(stepHashesOf(ms(1, 1, { description: "<p>Long note</p>" }))).toEqual(stepHashesOf(ms(1, 1)));
  });
});

describe("readRocks", () => {
  it("keeps the user's own rocks and milestones, and reads milestones of active rocks only", async () => {
    const { c, calls } = client({
      active: [rock(1), rock(2, { userId: SOMEONE }), rock(3, { deleted: true }), rock(4, { companyId: "nope" })],
      archived: [rock(5, { archived: true })],
      milestones: { [id(1)]: [ms(1, 1), ms(2, 1, { userId: SOMEONE }), ms(3, 1, { isDeleted: true }), ms(4, 2)] },
    });
    const r = await readRocks(c, ME);
    expect(r.ok).toBe(true);
    expect(r.rocks.map((x) => x.id)).toEqual([id(1), id(5)]);
    expect(r.milestones.map((x) => x.id)).toEqual([id(101)]);
    expect([...r.milestonesRead]).toEqual([id(1)]);
    expect(r.errors).toEqual(["bad_rock_id"]);
    expect(calls).toEqual(["active", "archived", `milestones ${id(1)}`]);
  });

  it("a failed rock query reads nothing; a failed milestone read skips that rock", async () => {
    expect(await readRocks(client({ rocksError: new NinetyError("server", "x", 503) }).c, ME)).toMatchObject({ ok: false, rocks: [], errors: ["ninety_rocks_server"] });
    const r = await readRocks(client({ active: [rock(1), rock(2)], milestones: { [id(1)]: new NinetyError("network", "x"), [id(2)]: [ms(1, 2)] } }).c, ME);
    expect([...r.milestonesRead]).toEqual([id(2)]);
    expect(r.errors).toEqual(["ninety_milestones_network"]);
  });

  it("a 401 stops the read", async () => {
    await expect(readRocks(client({ rocksError: new NinetyError("unauthorized", "x", 401) }).c, ME)).rejects.toMatchObject({ code: "unauthorized" });
  });
});

describe("rockCoverage", () => {
  const snap = (kind: Snapshot["kind"], parent?: string) => ({ kind, parent }) as Snapshot;

  it("judges milestones only where their rock's milestones were read or the rock is gone", async () => {
    const read = await readRocks(client({ active: [rock(1), rock(2)], archived: [rock(3, { archived: true })], milestones: { [id(1)]: [ms(1, 1)], [id(2)]: new NinetyError("server", "x", 503) } }).c, ME);
    const { present, covers } = rockCoverage(read);
    expect(present).toEqual([`rock-${id(1)}`, `rock-${id(2)}`, `rock-${id(3)}`, `milestone-${id(101)}`]);
    expect(covers(snap("rock"))).toBe(true);
    expect(covers(snap("milestone", id(1)))).toBe(true); // read
    expect(covers(snap("milestone", id(2)))).toBe(false); // its read failed
    expect(covers(snap("milestone", id(3)))).toBe(false); // archived rock: not read
    expect(covers(snap("milestone", id(9)))).toBe(true); // rock gone: asked by id
    expect(covers(snap("milestone"))).toBe(false);
  });

  it("a failed rock query judges nothing", async () => {
    const { covers } = rockCoverage(await readRocks(client({ rocksError: new NinetyError("server", "x", 503) }).c, ME));
    expect(covers(snap("rock"))).toBe(false);
    expect(covers(snap("milestone", id(9)))).toBe(false);
  });
});
