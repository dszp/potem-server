// Rocks and milestones (spec "Ninety to Potem" rule 7) against the real Node
// host handler (node-harness.test-support.ts). Ninety is a stub NinetyClient.
import { afterEach, describe, expect, it, vi } from "vitest";
import { NinetyError } from "@potem/ninety/client";
import type { NinetyMilestone, NinetyRock } from "@potem/ninety/types";
import { createdSid, uuidFrom } from "./ids";
import { COMPANY, LINK_PATTERN, LIST_A, ME, NOW, TEAM_A, TEAM_B, setup, settingsWith, sid, todo } from "./node-harness.test-support";
import type { MilestoneMode, Mutation, NinetySettings } from "./ports";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const SOMEONE = "aaaaaaaaaaaaaaaaaaaaaaa8";
const LIST_R = sid(903);
const rockId = (n: number) => `dddddddddddddddddddd${n.toString(16).padStart(4, "0")}`;
const msId = (n: number) => `eeeeeeeeeeeeeeeeeeee${n.toString(16).padStart(4, "0")}`;
const rockUrl = (n: number) => `https://app.ninety.io/company/${COMPANY}/rocks/${rockId(n)}`;
const rockTask = (n: number) => createdSid(`rock-${rockId(n)}`);
const msTask = (n: number) => createdSid(`milestone-${msId(n)}`);
const msStep = (n: number) => uuidFrom(`milestone-${msId(n)}|step`);
const PATTERN = new RegExp(LINK_PATTERN);
const TEN = Array.from({ length: 10 }, (_, i) => todo(i + 1));

function rock(n: number, over: Partial<NinetyRock> = {}): NinetyRock {
  return {
    id: rockId(n),
    userId: ME,
    teamId: TEAM_A,
    companyId: COMPANY,
    title: `Rock ${n}`,
    description: "",
    archived: false,
    deleted: false,
    completed: false,
    dueDate: "2026-12-31T00:00:00.000Z",
    statusCode: "ON_TRACK",
    ...over,
  };
}

function milestone(n: number, rockN: number, over: Partial<NinetyMilestone> = {}): NinetyMilestone {
  return {
    id: msId(n),
    rockId: rockId(rockN),
    companyId: COMPANY,
    teamId: TEAM_A,
    userId: ME,
    title: `Milestone ${n}`,
    dueDate: "2026-12-15T00:00:00.000Z",
    isDone: false,
    isDeleted: false,
    ...over,
  };
}

const withRocks = (milestones: MilestoneMode = "tasks", over: Partial<NinetySettings> = {}): NinetySettings =>
  settingsWith({
    teams: { [TEAM_A]: { todos: LIST_A, rocks: LIST_R, milestones }, [TEAM_B]: { todos: null, rocks: null, milestones: "off" } },
    ...over,
  });

// Ninety as the stub sees it: rocks (active and archived) and milestones per
// rock; the reads are recorded.
interface World {
  rocks: NinetyRock[];
  milestones: NinetyMilestone[];
  // An admin can list the company's milestones; deletedMilestones appear
  // only in its deleted=true listing.
  admin: boolean;
  deletedMilestones: NinetyMilestone[];
}

async function rockSetup(o: { settings?: NinetySettings } = {}) {
  const h = await setup({ settings: o.settings ?? withRocks(), scope: [LIST_A] });
  await h.core.applyStandalone({ op: "list.create", sid: LIST_R, name: "Rocks" });
  await h.core.addAdapterScope("ninety", [LIST_R]);
  const world: World = { rocks: [], milestones: [], admin: false, deletedMilestones: [] };
  const reads: string[] = [];
  h.ninety.queryRocks = async (q) => {
    reads.push(`rocks ${q.archived ? "archived" : "active"} ${(q.userIds ?? []).join(",")}`);
    return structuredClone(world.rocks.filter((r) => r.archived === (q.archived === true)));
  };
  h.ninety.rockMilestones = async (id) => {
    reads.push(`milestones ${id}`);
    return structuredClone(world.milestones.filter((m) => m.rockId === id));
  };
  h.ninety.companyMilestones = async ({ deleted }) => {
    reads.push(`company ${deleted}`);
    if (!world.admin) throw new NinetyError("forbidden", "stub", 403);
    const archived = new Set(world.rocks.filter((r) => r.archived).map((r) => r.id));
    const live = world.milestones.filter((m) => !archived.has(m.rockId));
    return structuredClone(deleted ? [...live, ...world.deletedMilestones] : live);
  };
  // Ten to-dos besides, so one deletion stays under the circuit breaker's 10 %.
  const run = (todos = TEN, now = NOW) => h.run(todos, [], now);
  const ops = (op: Mutation["op"]) => h.ops().filter((m) => m.op === op);
  return { ...h, world, reads, run, ops };
}

describe("rocks and milestones against the Node handler", () => {
  it("syncs only the user's own rocks", async () => {
    const h = await rockSetup();
    h.world.rocks = [rock(1, { description: "<p>Ship it</p>" }), rock(2, { userId: SOMEONE })];
    const r = await h.run();
    expect(r).toMatchObject({ created: 11, errors: [] }); // ten to-dos and one rock
    expect(h.reads).toContain(`rocks active ${ME}`);
    const t = h.task(rockTask(1));
    expect(t).toMatchObject({ list_id: LIST_R, title: "Rock 1", due: "2026-12-31", body: { content: "Ship it" } });
    expect(t?.links).toMatchObject([{ url: rockUrl(1), external_id: `ninety:rock-${rockId(1)}` }]);
    expect(t?.links[0].url).toMatch(PATTERN);
    expect(t?.source).toMatchObject({ adapter: "ninety", external_id: `rock-${rockId(1)}`, url: rockUrl(1) });
    expect(h.task(rockTask(2))).toBeNull();
    expect(await h.store.snapshot(`rock-${rockId(2)}`)).toBeNull();
    // Unchanged: nothing more is sent.
    const before = h.ops("task.create").length + h.ops("task.update").length;
    expect(await h.run()).toMatchObject({ created: 0, updated: 0 });
    expect(h.ops("task.create").length + h.ops("task.update").length).toBe(before);
    await h.handler.drain();
  });

  it("syncs only own milestones", async () => {
    const h = await rockSetup();
    h.world.rocks = [rock(1)];
    h.world.milestones = [milestone(1, 1), milestone(2, 1, { userId: SOMEONE }), milestone(3, 1, { isDeleted: true })];
    await h.run();
    expect(h.task(msTask(1))).not.toBeNull();
    expect(h.task(msTask(2))).toBeNull();
    expect(h.task(msTask(3))).toBeNull();
    expect(await h.store.snapshot(`milestone-${msId(2)}`)).toBeNull();
    await h.handler.drain();
  });

  it("milestones as tasks carry due dates and the rock's URL", async () => {
    const h = await rockSetup({ settings: withRocks("tasks", { import_completed_days: 7 }) });
    h.world.rocks = [rock(1)];
    h.world.milestones = [milestone(1, 1), milestone(2, 1, { isDone: true, completedDate: "2026-12-02T00:00:00.000Z", dueDate: "2026-11-30T00:00:00.000Z" })];
    await h.run();
    const m1 = h.task(msTask(1));
    expect(m1).toMatchObject({ list_id: LIST_R, title: "Milestone 1", due: "2026-12-15", status: "notStarted" });
    expect(m1?.source).toMatchObject({ adapter: "ninety", external_id: `milestone-${msId(1)}` });
    // The rock's URL, as a plain link: the marked link of that URL is the rock's.
    expect(m1?.links).toMatchObject([{ url: rockUrl(1) }]);
    expect(m1?.links[0].external_id).not.toMatch(/^ninety:/);
    expect(h.task(msTask(2))).toMatchObject({ due: "2026-11-30", status: "completed" });
    expect(h.task(rockTask(1))?.links).toMatchObject([{ url: rockUrl(1), external_id: `ninety:rock-${rockId(1)}` }]);
    // A due-date change in Ninety reaches the task; nothing else is sent.
    h.world.milestones[0].dueDate = "2026-12-20T00:00:00.000Z";
    const updates = h.ops("task.update").length;
    expect(await h.run()).toMatchObject({ updated: 1, errors: [] });
    expect(h.task(msTask(1))?.due).toBe("2026-12-20");
    expect(h.ops("task.update").length).toBe(updates + 1);
    expect(h.ops("link.create").length).toBe(2);
    await h.handler.drain();
  });

  it("milestones as steps end with the due suffix and strip it on compare", async () => {
    const h = await rockSetup({ settings: withRocks("steps") });
    h.world.rocks = [rock(1)];
    h.world.milestones = [milestone(1, 1), milestone(2, 1, { isDone: true })];
    await h.run();
    expect(h.task(msTask(1))).toBeNull();
    const steps = () => h.task(rockTask(1))?.steps ?? [];
    expect(steps().map((s) => [s.id, s.title, s.checked])).toEqual([
      [msStep(1), "Milestone 1 (due 2026-12-15)", false],
      [msStep(2), "Milestone 2 (due 2026-12-15)", true],
    ]);
    // The owner adds a step of their own; the adapter never touches it.
    const mine = sid(950);
    await h.core.applyStandalone({ op: "step.create", sid: mine, task: rockTask(1), title: "My own step (due 2026-01-01)", checked: false, now_ms: NOW.getTime() });
    // Nothing changed in Ninety: the suffix is stripped on compare, so nothing is sent.
    const sent = h.ops("step.update").length + h.ops("step.create").length;
    expect(await h.run()).toMatchObject({ updated: 0, created: 0, errors: [] });
    expect(h.ops("step.update").length + h.ops("step.create").length).toBe(sent);
    // A snapshot lost after a crash is taken back from the step without a write.
    await h.store.deleteSnapshot(`milestone-${msId(1)}`);
    expect(await h.run()).toMatchObject({ updated: 0, created: 0, errors: [] });
    expect(h.ops("step.update").length + h.ops("step.create").length).toBe(sent);
    // Done and a new due date in Ninety: one step.update with both.
    Object.assign(h.world.milestones[0], { isDone: true, dueDate: "2026-12-18T00:00:00.000Z" });
    expect(await h.run()).toMatchObject({ updated: 1 });
    expect(h.ops("step.update").at(-1)).toMatchObject({ sid: msStep(1), fields: { title: "Milestone 1 (due 2026-12-18)", checked: true } });
    expect(steps().find((s) => s.id === mine)).toMatchObject({ title: "My own step (due 2026-01-01)", checked: false });
    expect(h.ops("step.update").every((m) => m.sid !== mine)).toBe(true);
    await h.handler.drain();
  });

  it("rocks null syncs nothing", async () => {
    const h = await rockSetup({ settings: settingsWith() });
    h.world.rocks = [rock(1)];
    h.world.milestones = [milestone(1, 1)];
    const r = await h.run();
    expect(r).toMatchObject({ created: 10, errors: [] }); // the to-dos only
    expect(h.reads).toEqual([]);
    expect(h.task(rockTask(1))).toBeNull();
    expect(h.task(msTask(1))).toBeNull();
    await h.handler.drain();
  });

  it("a deleted rock deletes its task only on two 404s, and a failed read keeps it", async () => {
    const h = await rockSetup();
    h.world.rocks = [rock(1)];
    await h.run();
    expect(h.task(rockTask(1))).not.toBeNull();
    h.world.rocks = [];
    const gets: string[] = [];
    let answer: "404" | "error" = "error";
    h.ninety.getRock = async (id) => {
      gets.push(id);
      if (answer === "error") throw new NinetyError("server", "stub", 503);
      return null;
    };
    expect(await h.run()).toMatchObject({ deleted: 0 });
    answer = "404";
    expect(await h.run()).toMatchObject({ deleted: 0 });
    expect(h.task(rockTask(1))).not.toBeNull();
    let stateAtDelete: string | undefined;
    h.potem.mutateHook = async (batch) => {
      if (batch.some((m) => m.op === "task.delete")) stateAtDelete = (await h.store.snapshot(`rock-${rockId(1)}`))?.state;
    };
    expect(await h.run()).toMatchObject({ deleted: 1, owner_deleted: 0 });
    expect(stateAtDelete).toBe("deleted_by_adapter");
    expect(h.task(rockTask(1))).toBeNull();
    expect(gets).toEqual([rockId(1), rockId(1), rockId(1)]);
    // Not recreated, and no more reads.
    expect(await h.run()).toMatchObject({ created: 0, deleted: 0 });
    expect(gets).toHaveLength(3);
    await h.handler.drain();
  });

  it("a rock read that fails deletes nothing and leaves the to-dos syncing", async () => {
    const h = await rockSetup();
    h.world.rocks = [rock(1)];
    h.world.milestones = [milestone(1, 1)];
    await h.run();
    h.ninety.queryRocks = async () => {
      throw new NinetyError("server", "stub", 503);
    };
    h.ninety.getRock = async () => null;
    h.ninety.getMilestone = async () => null;
    for (let i = 0; i < 3; i++) {
      const r = await h.run([todo(1, { title: `Renamed ${i}` }), ...TEN.slice(1)]);
      expect(r).toMatchObject({ deleted: 0, updated: 1 });
      expect(r.errors).toContain("ninety_rocks_server");
    }
    expect(h.task(rockTask(1))).not.toBeNull();
    expect(h.task(msTask(1))).not.toBeNull();
    await h.handler.drain();
  });

  it("a milestone read that fails keeps that rock's milestones", async () => {
    const h = await rockSetup();
    h.world.rocks = [rock(1)];
    h.world.milestones = [milestone(1, 1)];
    await h.run();
    h.ninety.rockMilestones = async () => {
      throw new NinetyError("network", "stub");
    };
    h.ninety.getMilestone = async () => null;
    for (let i = 0; i < 3; i++) expect(await h.run()).toMatchObject({ deleted: 0 });
    expect(h.task(msTask(1))).not.toBeNull();
    await h.handler.drain();
  });

  it("archived rocks keep their tasks and cost no reads by id", async () => {
    const h = await rockSetup();
    h.world.rocks = [rock(1)];
    h.world.milestones = [milestone(1, 1)];
    await h.run();
    h.world.rocks[0].archived = true;
    h.world.rocks[0].completed = true;
    const reads = h.reads.length;
    for (let i = 0; i < 3; i++) expect(await h.run()).toMatchObject({ deleted: 0, updated: 0 });
    expect(h.task(rockTask(1))?.status).toBe("notStarted");
    expect(h.task(msTask(1))).not.toBeNull();
    // No getRock or getMilestone (the stubs would throw), and no milestone
    // reads for an archived rock.
    expect(h.reads.slice(reads).every((r) => r.startsWith("rocks ") || r === "company false")).toBe(true);
    await h.handler.drain();
  });

  it("a deleted milestone step is removed and the owner's steps stay", async () => {
    const h = await rockSetup({ settings: withRocks("steps") });
    h.world.rocks = [rock(1)];
    h.world.milestones = [milestone(1, 1), milestone(2, 1)];
    await h.run();
    const mine = sid(951);
    await h.core.applyStandalone({ op: "step.create", sid: mine, task: rockTask(1), title: "Mine", checked: false, now_ms: NOW.getTime() });
    h.world.milestones = [milestone(2, 1)];
    h.ninety.getMilestone = async () => null;
    expect(await h.run()).toMatchObject({ deleted: 0 });
    expect(await h.run()).toMatchObject({ deleted: 1 });
    expect(h.ops("step.delete").map((m) => m.sid)).toEqual([msStep(1)]);
    expect(h.ops("task.delete")).toEqual([]);
    expect((h.task(rockTask(1))?.steps ?? []).map((s) => s.id).sort()).toEqual([msStep(2), mine].sort());
    expect((await h.store.snapshot(`milestone-${msId(1)}`))?.state).toBe("deleted_by_adapter");
    await h.handler.drain();
  });

  it("an owner-deleted milestone step is not recreated", async () => {
    const h = await rockSetup({ settings: withRocks("steps") });
    h.world.rocks = [rock(1)];
    h.world.milestones = [milestone(1, 1)];
    await h.run();
    await h.core.applyStandalone({ op: "step.delete", step: msStep(1) });
    expect(await h.run()).toMatchObject({ created: 0, owner_deleted: 1 });
    expect((await h.store.snapshot(`milestone-${msId(1)}`))?.state).toBe("owner_deleted");
    h.world.milestones[0].title = "Renamed";
    expect(await h.run()).toMatchObject({ created: 0, updated: 0 });
    expect(h.task(rockTask(1))?.steps).toEqual([]);
    await h.handler.drain();
  });

  it("rock and milestone deletions count toward the circuit breaker", async () => {
    const h = await rockSetup();
    h.world.rocks = [1, 2, 3].map((n) => rock(n));
    h.world.milestones = [milestone(1, 1), milestone(2, 2), milestone(3, 3), milestone(4, 3)];
    await h.run();
    h.world.rocks = [];
    h.ninety.getRock = async () => null;
    h.ninety.getMilestone = async () => null;
    await h.run();
    // 3 rocks and 4 milestones would go: more than 5 (of 17 live).
    expect(await h.run()).toMatchObject({ stopped: "deletions_held", pending_deletions: 7, deleted: 0 });
    expect(h.task(rockTask(1))).not.toBeNull();
    await h.handler.drain();
  });

  it("a rock whose ids aren't 24 hex is skipped, never linked", async () => {
    const h = await rockSetup();
    h.world.rocks = [rock(1, { companyId: "not-hex" })];
    const r = await h.run();
    expect(r.errors).toContain("bad_rock_id");
    expect(h.task(rockTask(1))).toBeNull();
    await h.handler.drain();
  });

  it("a milestone task links its rock only once the rock has a task", async () => {
    // The rock was completed before the import window, so it has no task.
    const h = await rockSetup({ settings: withRocks("tasks", { import_completed_days: 7 }) });
    h.world.rocks = [rock(1, { completed: true, completedDate: "2026-10-01T00:00:00.000Z" })];
    h.world.milestones = [milestone(1, 1)];
    expect(await h.run()).toMatchObject({ errors: [] });
    expect(h.task(rockTask(1))).toBeNull();
    expect(h.task(msTask(1))?.links).toEqual([]);
    // Imported later: the rock's create isn't refused as duplicate_link, and
    // the milestone gets its link afterwards.
    const s = await h.store.getSettings();
    await h.store.putSettings({ ...s.settings, import_completed_days: 365 }, s.rev);
    expect(await h.run()).toMatchObject({ created: 1, errors: [] });
    expect(h.task(rockTask(1))?.links).toMatchObject([{ url: rockUrl(1), external_id: `ninety:rock-${rockId(1)}` }]);
    expect(h.task(msTask(1))?.links).toMatchObject([{ url: rockUrl(1) }]);
    await h.handler.drain();
  });

  it("switching milestones between tasks and steps keeps what was made and stops updating it", async () => {
    const h = await rockSetup();
    h.world.rocks = [rock(1)];
    h.world.milestones = [milestone(1, 1)];
    await h.run();
    const s = await h.store.getSettings();
    await h.store.putSettings({ ...s.settings, teams: { ...s.settings.teams, [TEAM_A]: { todos: LIST_A, rocks: LIST_R, milestones: "steps" } } }, s.rev);
    h.world.milestones[0].title = "Renamed";
    expect(await h.run()).toMatchObject({ released: 1, updated: 0, created: 0 });
    expect(h.task(msTask(1))?.title).toBe("Milestone 1");
    expect(h.task(rockTask(1))?.steps).toEqual([]);
    expect((await h.store.snapshot(`milestone-${msId(1)}`))?.state).toBe("released");
    await h.handler.drain();
  });

  it("a deleted rock takes a milestone the API still shows as live with it", async () => {
    // Ninety may keep a deleted rock's milestones undeleted (spec: deleted=true
    // lists "Milestones whose parent Rock is deleted").
    const h = await rockSetup();
    h.world.rocks = [rock(1)];
    h.world.milestones = [milestone(1, 1)];
    await h.run(Array.from({ length: 20 }, (_, i) => todo(i + 1)));
    h.world.rocks = [];
    h.ninety.getRock = async (id) => (id === rockId(1) ? rock(1, { deleted: true }) : null);
    h.ninety.getMilestone = async (id) => milestone(id === msId(1) ? 1 : 0, 1);
    // rockMilestones isn't read for a rock that is gone; the milestone left
    // the results. Twenty to-dos besides keep two deletions under 10 %.
    const twenty = Array.from({ length: 20 }, (_, i) => todo(i + 1));
    expect(await h.run(twenty)).toMatchObject({ deleted: 2, errors: [] });
    expect(h.task(rockTask(1))).toBeNull();
    expect(h.task(msTask(1))).toBeNull();
    await h.handler.drain();
  });

  it("a milestone whose rock answers 404 twice is deleted, even when the milestone reads live", async () => {
    const h = await rockSetup();
    h.world.rocks = [rock(1)];
    h.world.milestones = [milestone(1, 1)];
    await h.run();
    // The rock's own snapshot is gone already (owner deleted its task).
    await h.core.applyStandalone({ op: "task.delete", task: rockTask(1) });
    await h.run();
    expect((await h.store.snapshot(`rock-${rockId(1)}`))?.state).toBe("owner_deleted");
    h.world.rocks = [];
    const rockGets: string[] = [];
    h.ninety.getRock = async (id) => {
      rockGets.push(id);
      return null;
    };
    h.ninety.getMilestone = async () => milestone(1, 1);
    expect(await h.run()).toMatchObject({ deleted: 0 });
    expect(await h.run()).toMatchObject({ deleted: 1 });
    expect(h.task(msTask(1))).toBeNull();
    expect(rockGets).toEqual([rockId(1), rockId(1)]);
    await h.handler.drain();
  });

  it("a rock with six milestones as steps is deleted in one pass, never held", async () => {
    const h = await rockSetup({ settings: withRocks("steps") });
    h.world.rocks = [rock(1)];
    h.world.milestones = [1, 2, 3, 4, 5, 6].map((n) => milestone(n, 1));
    await h.run();
    expect(h.task(rockTask(1))?.steps).toHaveLength(6);
    h.world.rocks = [];
    h.ninety.getRock = async () => rock(1, { deleted: true });
    h.ninety.getMilestone = async () => null;
    const r = await h.run();
    expect(r).toMatchObject({ deleted: 1, errors: [] });
    expect(r.stopped).toBeUndefined();
    expect(h.ops("task.delete").map((m) => m.sid)).toEqual([rockTask(1)]);
    expect(h.ops("step.delete")).toEqual([]);
    // Forgotten once the rock's delete applied: nothing of theirs was pending.
    for (const n of [1, 2, 3, 4, 5, 6]) expect(await h.store.snapshot(`milestone-${msId(n)}`)).toBeNull();
    // Gone from Ninety with the rock: not made again.
    expect(await h.run()).toMatchObject({ created: 0 });
    await h.handler.drain();
  });

  it("an admin's milestones come from the company listing, colleagues' rocks included", async () => {
    const h = await rockSetup({ settings: withRocks("steps", { unmapped_teams: LIST_A }) });
    const OTHER_TEAM = "aaaaaaaaaaaaaaaaaaaaaaa7";
    h.world.admin = true;
    h.world.rocks = [rock(1)];
    h.world.milestones = [
      milestone(1, 1),
      // On a colleague's rock in a mapped team: a task in that team's rocks list.
      milestone(2, 9, { teamId: TEAM_A }),
      // A team with no row: unmapped_teams.
      milestone(3, 10, { teamId: OTHER_TEAM }),
      // A team whose rocks are off: skipped.
      milestone(4, 11, { teamId: TEAM_B }),
      // Someone else's milestone: never.
      milestone(5, 9, { userId: SOMEONE }),
    ];
    h.ninety.rockMilestones = async () => {
      throw new Error("rockMilestones not expected for an admin");
    };
    const r = await h.run();
    expect(r).toMatchObject({ milestones_scope: "all_rocks", errors: [] });
    expect(h.task(rockTask(1))?.steps.map((x) => x.id)).toEqual([msStep(1)]);
    expect(h.task(msTask(2))).toMatchObject({ list_id: LIST_R, title: "Milestone 2" });
    // Its rock has no task here, so the plain link comes in the same run.
    expect(h.task(msTask(2))?.links).toMatchObject([{ url: rockUrl(9) }]);
    expect(h.task(msTask(2))?.links[0].url).toMatch(PATTERN);
    expect(h.task(msTask(3))).toMatchObject({ list_id: LIST_A });
    expect(h.task(msTask(4))).toBeNull();
    expect(h.task(msTask(5))).toBeNull();
    await h.handler.drain();
  });

  it("a member reads own rocks' milestones and probes the company listing again next tick", async () => {
    const h = await rockSetup();
    h.world.rocks = [rock(1)];
    h.world.milestones = [milestone(1, 1), milestone(2, 9)];
    const r = await h.run();
    expect(r).toMatchObject({ milestones_scope: "own_rocks", errors: [] });
    expect(h.reads).toEqual([`rocks active ${ME}`, `rocks archived ${ME}`, "company false", `milestones ${rockId(1)}`]);
    expect(h.task(msTask(1))).not.toBeNull();
    expect(h.task(msTask(2))).toBeNull();
    // Promoted: the next tick's probe succeeds.
    h.world.admin = true;
    expect(await h.run()).toMatchObject({ milestones_scope: "all_rocks" });
    expect(h.reads.filter((x) => x === "company false")).toHaveLength(2);
    expect(h.task(msTask(2))).not.toBeNull();
    await h.handler.drain();
  });

  it("an admin's milestone missing from the listing is judged by its read by id", async () => {
    const h = await rockSetup();
    h.world.admin = true;
    h.world.rocks = [rock(1)];
    h.world.milestones = [milestone(1, 1), milestone(2, 1)];
    await h.run();
    h.world.deletedMilestones = [milestone(1, 1, { isDeleted: true })];
    h.world.milestones = [milestone(2, 1)];
    const gets: string[] = [];
    h.ninety.getMilestone = async (id) => {
      gets.push(id);
      return milestone(1, 1, { isDeleted: true });
    };
    expect(await h.run()).toMatchObject({ deleted: 1, errors: [] });
    expect(h.task(msTask(1))).toBeNull();
    expect(gets).toEqual([msId(1)]);
    expect(h.reads).not.toContain("company true");
    await h.handler.drain();
  });

  it("a live milestone missing from the normal listing but in the deleted one is not deleted", async () => {
    // A short cursor walk, or the two listings read at different moments.
    const h = await rockSetup();
    h.world.admin = true;
    h.world.rocks = [rock(1)];
    h.world.milestones = [milestone(1, 1), milestone(2, 1)];
    await h.run();
    h.world.milestones = [milestone(2, 1)];
    h.world.deletedMilestones = [milestone(1, 1)];
    h.ninety.getMilestone = async () => milestone(1, 1);
    h.ninety.getRock = async () => rock(1);
    for (let i = 0; i < 3; i++) expect(await h.run()).toMatchObject({ deleted: 0 });
    expect(h.task(msTask(1))).not.toBeNull();
    expect((await h.store.snapshot(`milestone-${msId(1)}`))?.state).toBe("live");
    await h.handler.drain();
  });

  it("a milestone on a rock that was archived is parked until it is listed again", async () => {
    const h = await rockSetup();
    h.world.admin = true;
    h.world.rocks = [rock(1)];
    h.world.milestones = [milestone(1, 1), milestone(2, 9)];
    await h.run();
    expect(h.task(msTask(2))).not.toBeNull();
    // The colleague archives rock 9: the listing leaves its milestones out.
    h.world.milestones = [milestone(1, 1)];
    const gets: string[] = [];
    h.ninety.getMilestone = async (id) => {
      gets.push(`milestone ${id}`);
      return milestone(2, 9);
    };
    h.ninety.getRock = async (id) => {
      gets.push(`rock ${id}`);
      return rock(9, { userId: SOMEONE, archived: true });
    };
    expect(await h.run()).toMatchObject({ deleted: 0 });
    expect((await h.store.snapshot(`milestone-${msId(2)}`))?.parent_archived).toBe(true);
    expect(gets).toEqual([`milestone ${msId(2)}`, `rock ${rockId(9)}`]);
    for (let i = 0; i < 2; i++) expect(await h.run()).toMatchObject({ deleted: 0 });
    expect(gets).toHaveLength(2);
    // Back in the listing (the rock unarchived): judged again from then on.
    h.world.milestones = [milestone(1, 1), milestone(2, 9, { title: "Renamed" })];
    expect(await h.run()).toMatchObject({ updated: 1 });
    expect((await h.store.snapshot(`milestone-${msId(2)}`))?.parent_archived).toBeUndefined();
    expect(h.task(msTask(2))?.title).toBe("Renamed");
    await h.handler.drain();
  });

  it("a step whose rock snapshot points at another task is left as it is", async () => {
    const h = await rockSetup({ settings: withRocks("steps") });
    h.world.rocks = [rock(1)];
    h.world.milestones = [milestone(1, 1)];
    await h.run();
    const other = sid(960);
    await h.core.applyStandalone({ op: "task.create", sid: other, list: LIST_R, fields: { title: "Elsewhere" }, order: "2026-12-01T00:00:00Z", now_ms: NOW.getTime() });
    const rs = (await h.store.snapshot(`rock-${rockId(1)}`))!;
    await h.store.putSnapshot({ ...rs, task_sid: other });
    const before = (await h.store.snapshot(`milestone-${msId(1)}`))!;
    const stepOps = () => h.ops("step.create").length + h.ops("step.update").length + h.ops("step.delete").length;
    const sent = stepOps();
    for (let i = 0; i < 2; i++) expect(await h.run()).toMatchObject({ released: 0, owner_deleted: 0 });
    expect(await h.store.snapshot(`milestone-${msId(1)}`)).toEqual(before);
    expect(stepOps()).toBe(sent);
    await h.handler.drain();
  });

  it("a reassigned rock's steps are forgotten, and its milestones come back as tasks", async () => {
    const h = await rockSetup({ settings: withRocks("steps") });
    h.world.admin = true;
    h.world.rocks = [rock(1)];
    h.world.milestones = [milestone(1, 1)];
    await h.run();
    expect(h.task(rockTask(1))?.steps.map((x) => x.id)).toEqual([msStep(1)]);
    // Rock 1 is now a colleague's; the milestone is still the user's.
    h.world.rocks = [rock(1, { userId: SOMEONE })];
    h.ninety.getRock = async () => rock(1, { userId: SOMEONE });
    expect(await h.run()).toMatchObject({ deleted: 1 });
    expect(h.task(rockTask(1))).toBeNull();
    expect(h.ops("step.delete")).toEqual([]);
    expect(await h.run()).toMatchObject({ errors: [] });
    const s = await h.store.snapshot(`milestone-${msId(1)}`);
    expect(s?.state).toBe("live");
    expect(s?.step).toBeUndefined();
    expect(h.task(msTask(1))).toMatchObject({ list_id: LIST_R, title: "Milestone 1" });
    expect(h.task(msTask(1))?.links).toMatchObject([{ url: rockUrl(1) }]);
    await h.handler.drain();
  });

  it("a milestone's rock link is added once and not again after the owner removes it", async () => {
    const h = await rockSetup();
    h.world.rocks = [rock(1)];
    h.world.milestones = [milestone(1, 1)];
    await h.run();
    const link = h.task(msTask(1))!.links[0];
    expect(link.url).toBe(rockUrl(1));
    await h.core.applyStandalone({ op: "link.delete", link: link.id });
    expect(h.task(msTask(1))?.links).toEqual([]);
    for (let i = 0; i < 2; i++) expect(await h.run()).toMatchObject({ errors: [] });
    expect(h.task(msTask(1))?.links).toEqual([]);
    expect(h.ops("link.create")).toHaveLength(1);
    await h.handler.drain();
  });

  it("moving a rock's task keeps its milestone steps", async () => {
    const h = await rockSetup({ settings: withRocks("steps") });
    h.world.rocks = [rock(1)];
    h.world.milestones = [milestone(1, 1)];
    await h.run();
    const s = await h.store.getSettings();
    await h.store.putSettings({ ...s.settings, teams: { ...s.settings.teams, [TEAM_A]: { todos: LIST_A, rocks: LIST_A, milestones: "steps" } } }, s.rev);
    expect(await h.run()).toMatchObject({ moved: 1, owner_deleted: 0, errors: [] });
    expect(h.task(rockTask(1))?.list_id).toBe(LIST_A);
    expect(h.task(rockTask(1))?.steps.map((x) => x.id)).toEqual([msStep(1)]);
    expect((await h.store.snapshot(`milestone-${msId(1)}`))?.state).toBe("live");
    await h.handler.drain();
  });

  it("a milestone back as a task after its rock is reassigned gets ids of its own", async () => {
    const h = await rockSetup({ settings: withRocks("steps") });
    h.world.admin = true;
    h.world.rocks = [rock(1)];
    h.world.milestones = [milestone(1, 1)];
    await h.run();
    // A step update moves the step snapshot's counter past 0.
    h.world.milestones[0].title = "Renamed once";
    expect(await h.run()).toMatchObject({ updated: 1, errors: [] });
    h.world.rocks = [rock(1, { userId: SOMEONE })];
    h.ninety.getRock = async () => rock(1, { userId: SOMEONE });
    await h.run();
    await h.run();
    expect(h.task(msTask(1))).toMatchObject({ title: "Renamed once" });
    // Updates and the delete of the task form reuse none of the step's ids.
    h.world.milestones[0].title = "Renamed twice";
    expect(await h.run()).toMatchObject({ updated: 1, errors: [] });
    expect(h.task(msTask(1))?.title).toBe("Renamed twice");
    h.world.milestones = [];
    h.ninety.getMilestone = async () => null;
    expect(await h.run()).toMatchObject({ deleted: 0, errors: [] });
    expect(await h.run()).toMatchObject({ deleted: 1, errors: [] });
    expect(h.task(msTask(1))).toBeNull();
    const ids = h.sent.flat().map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    await h.handler.drain();
  });

  it("a delete answered mutation_id_conflict goes again next tick under a new id", async () => {
    const h = await rockSetup();
    h.world.rocks = [rock(1)];
    await h.run();
    h.world.rocks = [];
    h.ninety.getRock = async () => null;
    await h.run();
    const real = h.potem.mutate;
    let conflicts = 0;
    h.potem.mutate = async (batch) => {
      if (conflicts === 0 && batch.some((m) => m.op === "task.delete")) {
        conflicts++;
        return batch.map((m) => ({ id: m.id, status: "rejected", error: "mutation_id_conflict" }));
      }
      return real(batch);
    };
    const r = await h.run();
    expect(r).toMatchObject({ deleted: 0 });
    expect(r.errors).toContain(`rock-${rockId(1)}: mutation_id_conflict`);
    expect(h.task(rockTask(1))).not.toBeNull();
    expect(await h.run()).toMatchObject({ deleted: 1 });
    expect(h.task(rockTask(1))).toBeNull();
    // The conflicted attempt never reached the server (the stub answered it).
    const deletes = h.ops("task.delete").map((m) => m.id);
    expect(deletes).toEqual([`ninety-rock-${rockId(1)}-2`]);
    await h.handler.drain();
  });

  it("an update answered mutation_id_conflict goes again next tick under a new id", async () => {
    const h = await rockSetup();
    h.world.rocks = [rock(1)];
    await h.run();
    h.world.rocks[0].title = "Renamed";
    const real = h.potem.mutate;
    let conflicts = 0;
    h.potem.mutate = async (batch) => {
      if (conflicts === 0 && batch.some((m) => m.op === "task.update")) {
        conflicts++;
        return batch.map((m) => ({ id: m.id, status: "rejected", error: "mutation_id_conflict" }));
      }
      return real(batch);
    };
    expect((await h.run()).errors).toContain(`rock-${rockId(1)}: mutation_id_conflict`);
    expect(await h.run()).toMatchObject({ updated: 1, errors: [] });
    expect(h.task(rockTask(1))?.title).toBe("Renamed");
    await h.handler.drain();
  });

  it("a rock whose team is mapped off later keeps its task and stops updating", async () => {
    const h = await rockSetup();
    h.world.rocks = [rock(1)];
    await h.run();
    const s = await h.store.getSettings();
    await h.store.putSettings({ ...s.settings, teams: { ...s.settings.teams, [TEAM_A]: { todos: LIST_A, rocks: null, milestones: "off" } } }, s.rev);
    h.world.rocks[0].title = "Renamed";
    expect(await h.run()).toMatchObject({ released: 1, updated: 0, deleted: 0 });
    expect(h.task(rockTask(1))?.title).toBe("Rock 1");
    expect((await h.store.snapshot(`rock-${rockId(1)}`))?.state).toBe("released");
    await h.handler.drain();
  });
});
