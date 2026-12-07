// The Ninety adapter's settings: the defaults, the form the apps render, and
// the check every saved value passes. The form's layout is the values'
// layout, so the server's list-ref collector (packages/core/adapters/list-refs.ts)
// finds every list the owner names at personal.todos, teams.*.todos,
// teams.*.rocks and unmapped_teams.

import {
  WRITE_FIELDS,
  type AdapterSchema,
  type ListRef,
  type MilestoneMode,
  type NinetySettings,
  type SchemaRow,
  type TeamMapping,
  type WriteField,
  type Writes,
} from "./ports";

export const POLL_MINUTES_MIN = 5;
export const POLL_MINUTES_MAX = 1440;
export const IMPORT_COMPLETED_DAYS_MAX = 365;

// writes stays "off" here and everywhere else in code: only the owner turns it on.
export const DEFAULT_SETTINGS: NinetySettings = Object.freeze({
  poll_minutes: 5,
  writes: "off",
  ninety_email: "",
  personal: Object.freeze({ todos: null }),
  teams: Object.freeze({}),
  unmapped_teams: null,
  import_completed_days: 0,
  token_expires: null,
}) as NinetySettings;

const MILESTONE_MODES: readonly MilestoneMode[] = ["tasks", "steps", "off"];
// Ninety ids are 24 hex characters.
const TEAM_ID = /^[0-9a-f]{24}$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LIST_NAME_MAX = 255;
const SID_MAX = 128;
const EMAIL_MAX = 254;
// Bounds on what one PUT can make the adapter hold or answer.
const TEAMS_MAX = 500;
const ERRORS_MAX = 50;

export const TEAMS_WAITING_HELP = "Save Ninety token to show Teams";

// `teamRows`: the teams group's rows (teams.ts teamRows); `teamsRead`: whether
// the token's teams have been read yet (else the group says to save a token).
export function settingsSchema(teamRows: SchemaRow[] = [], teamsRead = false): AdapterSchema {
  return {
    fields: [
      { id: "token", type: "secret", label: "Ninety API token", help: "Paste your Ninety API token. It is encrypted before it leaves this device." },
      { id: "token_expires", type: "date", label: "Token expires", help: "You get a reminder task 14, 7 and 3 days before this date." },
      { id: "ninety_email", type: "text", label: "Ninety sign-in email", help: "The email you sign in to Ninety with. It identifies your to-dos." },
      { id: "poll_minutes", type: "number", label: "Check Ninety every (minutes)", min: POLL_MINUTES_MIN, max: POLL_MINUTES_MAX, default: DEFAULT_SETTINGS.poll_minutes },
      {
        id: "import_completed_days",
        type: "number",
        label: "Import completed to-dos from the last (days)",
        min: 0,
        max: IMPORT_COMPLETED_DAYS_MAX,
        default: DEFAULT_SETTINGS.import_completed_days,
      },
      {
        id: "writes",
        type: "multi_choice",
        label: "Changes sent to Ninety",
        help: "Choose Dry run first. You can pick fields after a dry run has finished.",
        default: "off",
        exclusive: [
          { value: "off", label: "None" },
          { value: "dry_run", label: "Dry run (record what would be sent)" },
        ],
        options: [
          { value: "title", label: "Title" },
          { value: "body", label: "Note" },
          { value: "due", label: "Due date" },
          { value: "completed", label: "Completed" },
          { value: "archived", label: "Deleted tasks archive the to-do" },
        ],
      },
      { id: "personal", type: "group", label: "Personal to-dos", fields: [{ id: "todos", type: "list_ref", label: "List" }] },
      {
        id: "teams",
        type: "group",
        repeat: true,
        label: "Teams",
        rows: teamRows,
        ...(teamsRead ? {} : { help: TEAMS_WAITING_HELP }),
        fields: [
          { id: "todos", type: "list_ref", label: "To-dos list" },
          { id: "rocks", type: "list_ref", label: "Rocks list" },
          {
            id: "milestones",
            type: "choice",
            label: "Milestones",
            // A switch releases what exists rather than converting it (inbound.ts planExisting).
            help: "Milestones already synced keep their current form when you change this.",
            default: "tasks",
            options: [
              { value: "tasks", label: "Tasks" },
              { value: "steps", label: "Steps of the rock" },
              { value: "off", label: "Don't sync" },
            ],
          },
        ],
      },
      { id: "unmapped_teams", type: "list_ref", label: "Other teams' to-dos" },
    ],
  };
}

type FieldError = { field: string; message: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// `currentWrites` is the stored writes: keeping the same field list while
// saving other settings isn't a change to writes, so it needs no new dry run.
export function validateSettings(
  v: unknown,
  ctx: { dryRunCompleted: boolean; currentWrites?: Writes },
): { ok: NinetySettings } | { errors: FieldError[] } {
  if (!isObject(v)) return { errors: [{ field: "", message: "Settings must be an object." }] };
  const errors: FieldError[] = [];
  const fail = (field: string, message: string): null => {
    if (errors.length < ERRORS_MAX) errors.push({ field, message });
    return null;
  };
  const has = (k: string) => Object.hasOwn(v, k);

  for (const k of Object.keys(v)) {
    // The token arrives sealed, beside the values; a form may echo its { set } here.
    if (k !== "token" && !Object.hasOwn(DEFAULT_SETTINGS, k)) fail(k, "Unknown setting.");
  }

  const int = (k: string, min: number, max: number, dflt: number): number => {
    if (!has(k)) return dflt;
    const n = v[k];
    if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max) {
      fail(k, `Enter a whole number from ${min} to ${max}.`);
      return dflt;
    }
    return n;
  };
  const poll_minutes = int("poll_minutes", POLL_MINUTES_MIN, POLL_MINUTES_MAX, DEFAULT_SETTINGS.poll_minutes);
  const import_completed_days = int("import_completed_days", 0, IMPORT_COMPLETED_DAYS_MAX, DEFAULT_SETTINGS.import_completed_days);

  const writes = has("writes") ? readWrites(v.writes, ctx, (m) => fail("writes", m)) : DEFAULT_SETTINGS.writes;

  let ninety_email = DEFAULT_SETTINGS.ninety_email;
  if (has("ninety_email")) {
    const e = v.ninety_email;
    if (typeof e !== "string") fail("ninety_email", "Enter an email address.");
    else {
      const t = e.trim();
      if (t !== "" && (t.length > EMAIL_MAX || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t))) fail("ninety_email", "Enter an email address.");
      else ninety_email = t;
    }
  }

  let token_expires = DEFAULT_SETTINGS.token_expires;
  if (has("token_expires") && v.token_expires !== null) {
    if (!isDate(v.token_expires)) fail("token_expires", "Enter a date as YYYY-MM-DD.");
    else token_expires = v.token_expires;
  }

  const listRef = (field: string, value: unknown): ListRef | null => {
    const r = readListRef(value);
    if (r === undefined) {
      fail(field, "Choose a list, or name a new one.");
      return null;
    }
    return r;
  };

  let personal: { todos: ListRef | null } = { todos: null };
  if (has("personal")) {
    if (!isObject(v.personal)) fail("personal", "Expected an object.");
    else {
      for (const k of Object.keys(v.personal)) if (k !== "todos") fail(`personal.${k}`, "Unknown setting.");
      personal = { todos: listRef("personal.todos", v.personal.todos) };
    }
  }

  const teams: Record<string, TeamMapping> = {};
  if (has("teams")) {
    if (!isObject(v.teams)) fail("teams", "Expected an object.");
    else if (Object.keys(v.teams).length > TEAMS_MAX) fail("teams", `Map at most ${TEAMS_MAX} teams.`);
    else {
      for (const [id, row] of Object.entries(v.teams)) {
        const at = `teams.${id}`;
        if (!TEAM_ID.test(id)) {
          fail(at, "Not a Ninety team id.");
          continue;
        }
        if (!isObject(row)) {
          fail(at, "Expected an object.");
          continue;
        }
        for (const k of Object.keys(row)) if (!["todos", "rocks", "milestones"].includes(k)) fail(`${at}.${k}`, "Unknown setting.");
        const todos = listRef(`${at}.todos`, row.todos);
        const rocks = listRef(`${at}.rocks`, row.rocks);
        let milestones: MilestoneMode = "tasks";
        if (row.milestones !== undefined) {
          if (!MILESTONE_MODES.includes(row.milestones as MilestoneMode)) fail(`${at}.milestones`, "Choose tasks, steps or off.");
          else milestones = row.milestones as MilestoneMode;
        }
        // Milestones belong to rocks: with no rocks list there are none to sync.
        if (rocks === null) milestones = "off";
        teams[id] = { todos, rocks, milestones };
      }
    }
  }

  const unmapped_teams = has("unmapped_teams") ? listRef("unmapped_teams", v.unmapped_teams) : null;

  if (errors.length > 0) return { errors };
  return { ok: { poll_minutes, writes, ninety_email, personal, teams, unmapped_teams, import_completed_days, token_expires } };
}

// A list_ref value: a sid (lowercased, as the server compares them), { new:
// name }, or null/absent for none. undefined when it is none of these.
function readListRef(value: unknown): ListRef | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value !== "" && value.length <= SID_MAX ? value.toLowerCase() : undefined;
  if (isObject(value) && Object.keys(value).length === 1 && typeof value.new === "string") {
    const name = value.new.trim();
    return name !== "" && name.length <= LIST_NAME_MAX ? { new: name } : undefined;
  }
  return undefined;
}

function readWrites(w: unknown, ctx: { dryRunCompleted: boolean; currentWrites?: Writes }, fail: (m: string) => null): Writes {
  if (w === "off" || w === "dry_run") return w;
  const invalid = () => (fail("Choose None, Dry run, or one or more fields."), DEFAULT_SETTINGS.writes);
  if (!Array.isArray(w) || w.length === 0) return invalid();
  const fields = new Set<WriteField>();
  for (const f of w) {
    if (!(WRITE_FIELDS as readonly unknown[]).includes(f) || fields.has(f as WriteField)) return invalid();
    fields.add(f as WriteField);
  }
  const list = WRITE_FIELDS.filter((f) => fields.has(f));
  const unchanged = Array.isArray(ctx.currentWrites) && sameFields(ctx.currentWrites, list);
  if (!ctx.dryRunCompleted && !unchanged) {
    fail("Run a dry run and let it finish before sending changes to Ninety.");
    return DEFAULT_SETTINGS.writes;
  }
  return list;
}

function sameFields(a: readonly WriteField[], b: readonly WriteField[]): boolean {
  return a.length === b.length && a.every((f) => b.includes(f));
}

function isDate(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m = DATE.exec(v);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}
