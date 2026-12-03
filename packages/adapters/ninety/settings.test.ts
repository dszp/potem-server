import { describe, expect, it } from "vitest";
import { listRefPaths, listRefValues, readListRef } from "@potem/core/adapters/list-refs";
import { DEFAULT_SETTINGS, settingsSchema, validateSettings } from "./settings";
import type { NinetySettings } from "./ports";

// Made-up Ninety team ids (24 hex) and list sids.
const TEAM_A = "aaaaaaaaaaaaaaaaaaaaaaa1";
const TEAM_B = "aaaaaaaaaaaaaaaaaaaaaaa2";
const LIST_1 = "11111111-1111-4111-8111-111111111111";
const LIST_2 = "22222222-2222-4222-8222-222222222222";

type Ctx = Parameters<typeof validateSettings>[1];
const done: Ctx = { dryRunCompleted: true };
const notDone: Ctx = { dryRunCompleted: false };

function ok(v: unknown, ctx = notDone): NinetySettings {
  const r = validateSettings(v, ctx);
  if (!("ok" in r)) throw new Error(`expected ok, got ${JSON.stringify(r.errors)}`);
  return r.ok;
}

function errorFields(v: unknown, ctx = notDone): string[] {
  const r = validateSettings(v, ctx);
  if (!("errors" in r)) throw new Error("expected errors");
  return r.errors.map((e) => e.field);
}

describe("Ninety settings", () => {
  it("defaults keep writes off", () => {
    expect(DEFAULT_SETTINGS.writes).toBe("off");
    expect(DEFAULT_SETTINGS.poll_minutes).toBe(5);
    expect(ok({}).writes).toBe("off");
    expect(ok({})).toEqual(DEFAULT_SETTINGS);
  });

  it("poll_minutes below 5 or above 1440 is refused", () => {
    for (const v of [4, 0, -5, 1441, 4.5, "10", null]) {
      expect(errorFields({ poll_minutes: v }), String(v)).toEqual(["poll_minutes"]);
    }
    expect(ok({ poll_minutes: 5 }).poll_minutes).toBe(5);
    expect(ok({ poll_minutes: 1440 }).poll_minutes).toBe(1440);
  });

  it("milestones defaults to tasks when rocks is set", () => {
    const s = ok({ teams: { [TEAM_A]: { todos: LIST_1, rocks: LIST_2 }, [TEAM_B]: { todos: LIST_1 } } });
    expect(s.teams[TEAM_A]).toEqual({ todos: LIST_1, rocks: LIST_2, milestones: "tasks" });
    expect(s.teams[TEAM_B]).toEqual({ todos: LIST_1, rocks: null, milestones: "off" });
    expect(ok({ teams: { [TEAM_A]: { rocks: LIST_2, milestones: "steps" } } }).teams[TEAM_A].milestones).toBe("steps");
    expect(errorFields({ teams: { [TEAM_A]: { rocks: LIST_2, milestones: "sometimes" } } })).toEqual([`teams.${TEAM_A}.milestones`]);
    // Without a rocks list there are no milestones to sync, whatever the row says.
    for (const m of ["tasks", "steps"]) {
      expect(ok({ teams: { [TEAM_A]: { todos: LIST_1, rocks: null, milestones: m } } }).teams[TEAM_A].milestones, m).toBe("off");
    }
  });

  it("refuses more than 500 teams and reports at most 50 errors", () => {
    const team = (i: number) => i.toString(16).padStart(24, "0");
    const many = (n: number, row: unknown) => Object.fromEntries(Array.from({ length: n }, (_, i) => [team(i), row]));
    expect(Object.keys(ok({ teams: many(500, { todos: LIST_1 }) }).teams)).toHaveLength(500);
    expect(errorFields({ teams: many(501, { todos: LIST_1 }) })).toEqual(["teams"]);
    expect(errorFields({ teams: many(200, { todos: "" }) })).toHaveLength(50);
  });

  it("writes accepts off, dry_run or a subset of the fields", () => {
    expect(ok({ writes: "off" }).writes).toBe("off");
    expect(ok({ writes: "dry_run" }).writes).toBe("dry_run");
    expect(ok({ writes: ["completed"] }, done).writes).toEqual(["completed"]);
    expect(ok({ writes: ["title", "body", "due", "completed", "archived"] }, done).writes).toHaveLength(5);
    for (const v of ["on", ["team"], ["title", "title"], [], ["completed", 1], 3, null]) {
      expect(errorFields({ writes: v }, done), JSON.stringify(v)).toEqual(["writes"]);
    }
  });

  it("a field list before a completed dry run is refused", () => {
    expect(errorFields({ writes: ["completed"] }, notDone)).toEqual(["writes"]);
    // Saving other settings with the list already in force isn't a change to writes.
    expect(ok({ writes: ["completed"], poll_minutes: 10 }, { dryRunCompleted: false, currentWrites: ["completed"] }).writes).toEqual(["completed"]);
    expect(errorFields({ writes: ["completed", "title"] }, { dryRunCompleted: false, currentWrites: ["completed"] })).toEqual(["writes"]);
  });

  it("list_ref accepts a sid or new", () => {
    const s = ok({
      personal: { todos: LIST_1.toUpperCase() },
      teams: { [TEAM_A]: { todos: { new: "  Example Team to-dos " }, rocks: null } },
      unmapped_teams: { new: "Other teams" },
    });
    expect(s.personal.todos).toBe(LIST_1);
    expect(s.teams[TEAM_A].todos).toEqual({ new: "Example Team to-dos" });
    expect(s.unmapped_teams).toEqual({ new: "Other teams" });
    for (const v of ["", { new: "" }, { new: "  " }, { new: "x", extra: 1 }, { name: "x" }, 7, ["x"]]) {
      expect(errorFields({ unmapped_teams: v }), JSON.stringify(v)).toEqual(["unmapped_teams"]);
    }
  });

  it("refuses a team key that isn't a Ninety id and an unknown setting", () => {
    expect(errorFields({ teams: { "not-a-team": { todos: LIST_1 } } })).toEqual(["teams.not-a-team"]);
    expect(errorFields({ teams: JSON.parse(`{"__proto__": {"todos": "${LIST_1}"}}`) })).toEqual(["teams.__proto__"]);
    expect(errorFields({ surprise: true })).toEqual(["surprise"]);
    expect(errorFields([])).toEqual([""]);
  });

  it("checks the email, the completed window and the token expiry", () => {
    expect(ok({ ninety_email: " pat@example.com " }).ninety_email).toBe("pat@example.com");
    expect(errorFields({ ninety_email: "not an email" })).toEqual(["ninety_email"]);
    expect(ok({ import_completed_days: 30 }).import_completed_days).toBe(30);
    expect(errorFields({ import_completed_days: -1 })).toEqual(["import_completed_days"]);
    expect(errorFields({ import_completed_days: 366 })).toEqual(["import_completed_days"]);
    expect(ok({ token_expires: "2027-01-01" }).token_expires).toBe("2027-01-01");
    expect(ok({ token_expires: null }).token_expires).toBeNull();
    for (const v of ["2027-02-30", "2027-1-1", "tomorrow", 20270101]) {
      expect(errorFields({ token_expires: v }), String(v)).toEqual(["token_expires"]);
    }
  });

  it("ignores the secret field a form sends back with its values", () => {
    expect(ok({ token: { set: true, expires: "2027-01-01" } })).toEqual(DEFAULT_SETTINGS);
  });

  it("schema lists writes as multi_choice and token as secret", () => {
    const fields = settingsSchema().fields;
    const byId = new Map(fields.map((f) => [f.id, f]));
    expect(byId.get("token")?.type).toBe("secret");
    const writes = byId.get("writes");
    expect(writes?.type).toBe("multi_choice");
    expect(writes?.default).toBe("off");
    expect(writes?.exclusive?.map((o) => o.value)).toEqual(["off", "dry_run"]);
    expect(writes?.options?.map((o) => o.value)).toEqual(["title", "body", "due", "completed", "archived"]);
    expect(byId.get("poll_minutes")).toMatchObject({ type: "number", min: 5, max: 1440, default: 5 });
    const teams = byId.get("teams");
    expect(teams).toMatchObject({ type: "group", repeat: true });
    expect(teams?.fields?.map((f) => [f.id, f.type])).toEqual([["todos", "list_ref"], ["rocks", "list_ref"], ["milestones", "choice"]]);
  });

  it("every schema field has a label and every value field has a setting", () => {
    const walk = (fs: ReturnType<typeof settingsSchema>["fields"]): void => {
      for (const f of fs) {
        expect(f.label, f.id).toMatch(/\S/);
        if (f.fields) walk(f.fields);
      }
    };
    walk(settingsSchema().fields);
    const ids = settingsSchema().fields.map((f) => f.id).filter((id) => id !== "token").sort();
    expect(ids).toEqual(Object.keys(DEFAULT_SETTINGS).sort());
  });

  it("the server's list-ref collector reads the schema and finds every list in the values", () => {
    const paths = listRefPaths(settingsSchema());
    expect(paths).toEqual(["personal.todos", "teams.*.todos", "teams.*.rocks", "unmapped_teams"]);
    const values = ok({
      personal: { todos: LIST_1 },
      teams: { [TEAM_A]: { todos: LIST_1, rocks: LIST_2 }, [TEAM_B]: { todos: { new: "Example Team" }, rocks: null } },
      unmapped_teams: LIST_2,
    });
    const found = listRefValues(values, paths!).map((r) => [r.field, readListRef(r.value)]);
    expect(found).toEqual([
      ["personal.todos", { kind: "sid", sid: LIST_1 }],
      [`teams.${TEAM_A}.todos`, { kind: "sid", sid: LIST_1 }],
      [`teams.${TEAM_B}.todos`, { kind: "new" }],
      [`teams.${TEAM_A}.rocks`, { kind: "sid", sid: LIST_2 }],
      [`teams.${TEAM_B}.rocks`, { kind: "none" }],
      ["unmapped_teams", { kind: "sid", sid: LIST_2 }],
    ]);
  });
});
