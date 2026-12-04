import { describe, expect, it } from "vitest";
import type { NinetyTodo } from "@potem/ninety/types";
import { listFor } from "./mapping";
import { DEFAULT_SETTINGS } from "./settings";
import type { NinetySettings } from "./ports";

const TEAM_A = "aaaaaaaaaaaaaaaaaaaaaaa1";
const TEAM_B = "aaaaaaaaaaaaaaaaaaaaaaa2";
const LIST_1 = "11111111-1111-4111-8111-111111111111";
const LIST_2 = "22222222-2222-4222-8222-222222222222";

function todo(over: Partial<NinetyTodo>): NinetyTodo {
  return {
    id: "bbbbbbbbbbbbbbbbbbbbbbb1",
    title: "Example to-do",
    isPersonal: false,
    completed: false,
    archived: false,
    teamId: TEAM_A,
    userId: "ccccccccccccccccccccccc1",
    companyId: "ddddddddddddddddddddddd1",
    createdDate: "2026-12-01T12:00:00.000Z",
    updatedDate: "2026-12-01T12:00:00.000Z",
    ...over,
  };
}

const settings: NinetySettings = {
  ...DEFAULT_SETTINGS,
  personal: { todos: LIST_1 },
  teams: {
    [TEAM_A]: { todos: { new: "Example Team" }, rocks: null, milestones: "off" },
    [TEAM_B]: { todos: null, rocks: LIST_2, milestones: "tasks" },
  },
  unmapped_teams: LIST_2,
};

describe("listFor", () => {
  it("personal to-dos use the personal mapping", () => {
    expect(listFor(todo({ isPersonal: true, teamId: null }), settings)).toBe(LIST_1);
    // Personal wins even when the to-do also names a team.
    expect(listFor(todo({ isPersonal: true, teamId: TEAM_A }), settings)).toBe(LIST_1);
    expect(listFor(todo({ isPersonal: true }), { ...settings, personal: { todos: null } })).toBeNull();
  });

  it("a mapped team uses its own list", () => {
    expect(listFor(todo({ teamId: TEAM_A }), settings)).toEqual({ new: "Example Team" });
  });

  it("unmapped team uses unmapped_teams", () => {
    expect(listFor(todo({ teamId: "aaaaaaaaaaaaaaaaaaaaaaa9" }), settings)).toBe(LIST_2);
    expect(listFor(todo({ teamId: "aaaaaaaaaaaaaaaaaaaaaaa9" }), { ...settings, unmapped_teams: null })).toBeNull();
  });

  it("team mapped null returns null", () => {
    // Not unmapped_teams: the owner turned this team off.
    expect(listFor(todo({ teamId: TEAM_B }), settings)).toBeNull();
  });

  it("a team to-do with no team id uses unmapped_teams", () => {
    expect(listFor(todo({ teamId: null }), settings)).toBe(LIST_2);
  });
});
