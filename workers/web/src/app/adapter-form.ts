// The adapter settings form as data: the server's answer parsed once, the
// schema turned into rows a view renders, and the small rules the view needs
// (the writes mode, the typed-name check, the token warning). Nothing here
// touches React, the BFF or the platform; adapter-api.ts makes the requests.
//
// The schema is the adapter's own (docs/SYNC-API.md 5.8); this file knows its
// field types and nothing about any one adapter.

export type FieldType = "secret" | "boolean" | "number" | "date" | "text" | "list_ref" | "choice" | "multi_choice" | "group";

export interface Option {
  value: string;
  label: string;
}

export interface SchemaField {
  id: string;
  type: FieldType;
  label: string;
  help?: string;
  default?: unknown;
  min?: number;
  max?: number;
  options?: Option[];
  /** multi_choice: values that stand alone instead of a list (writes' "off" and "dry_run"). */
  exclusive?: Option[];
  fields?: SchemaField[];
  repeat?: boolean;
  /** repeat: the only rows there are, in order, titled by label (no add or remove). */
  rows?: Array<{ key: string; label: string }>;
}

export interface ListChoice {
  sid: string;
  name: string;
}

export interface AdapterStatusInfo {
  state: string;
  writes: unknown;
  dry_run_completed: boolean;
  token_expires: string | null;
  /** `blocked_lists` are list sids the last pass refused to sync; no reason is reported. */
  last_pass: { at: string; state: string; stopped: string | null; errors: number; blocked_lists: string[] } | null;
  removal: { done: number; total: number } | null;
  role: "admin" | "member" | null;
  /** A stored secret couldn't be opened (another seal key, damage): paste the token again or remove the adapter. */
  secrets_unreadable: boolean;
  /** The last pass ran out of its call budget and changed nothing: the budget is too small for this account. */
  budget_too_small: boolean;
  /** Why the adapter waits for its token: "expired", "refused", or null. */
  token_needed: "expired" | "refused" | null;
  /** Deletions held for the owner's confirmation; 0 when none. */
  pending_deletions: number;
  /** The dry run's records, oldest first; null unless writes is dry_run. */
  planned_writes: PlannedWrite[] | null;
}

export interface PlannedWrite {
  todo: string;
  fields: string[];
  reason: "owner_edit" | "owner_deleted";
  at: string;
}

export interface SettingsAnswer {
  schema: { fields: SchemaField[] };
  values: Record<string, unknown>;
  /** null while the adapter is removing: nothing can be sealed to it then. */
  public_key: string | null;
  rev: number;
  status: AdapterStatusInfo;
  list_choices: ListChoice[];
}

export interface AdapterEntry {
  id: string;
  name: string;
  icon: string | null;
  state: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

const FIELD_TYPES: readonly string[] = ["secret", "boolean", "number", "date", "text", "list_ref", "choice", "multi_choice", "group"];

function parseOptions(v: unknown): Option[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.flatMap((o) => (isObject(o) && typeof o.value === "string" ? [{ value: o.value, label: str(o.label) ?? o.value }] : []));
}

function parseRows(v: unknown[]): Array<{ key: string; label: string }> {
  return v.flatMap((r) => (isObject(r) && typeof r.key === "string" && r.key !== "" ? [{ key: r.key, label: str(r.label) ?? r.key }] : []));
}

function parseField(v: unknown): SchemaField | null {
  if (!isObject(v) || typeof v.id !== "string" || typeof v.type !== "string" || !FIELD_TYPES.includes(v.type)) return null;
  const fields = Array.isArray(v.fields) ? v.fields.map(parseField).filter((f): f is SchemaField => f !== null) : undefined;
  return {
    id: v.id,
    type: v.type as FieldType,
    label: str(v.label) ?? v.id,
    ...(typeof v.help === "string" ? { help: v.help } : {}),
    ...(v.default !== undefined ? { default: v.default } : {}),
    ...(typeof v.min === "number" ? { min: v.min } : {}),
    ...(typeof v.max === "number" ? { max: v.max } : {}),
    ...(parseOptions(v.options) ? { options: parseOptions(v.options) } : {}),
    ...(parseOptions(v.exclusive) ? { exclusive: parseOptions(v.exclusive) } : {}),
    ...(fields ? { fields } : {}),
    ...(v.repeat === true ? { repeat: true } : {}),
    ...(v.repeat === true && Array.isArray(v.rows) ? { rows: parseRows(v.rows) } : {}),
  };
}

function parsePlanned(v: unknown): PlannedWrite[] | null {
  if (!Array.isArray(v)) return null;
  return v.flatMap((p) =>
    isObject(p) && typeof p.todo === "string" && Array.isArray(p.fields) && (p.reason === "owner_edit" || p.reason === "owner_deleted")
      ? [{ todo: p.todo, fields: p.fields.filter((f): f is string => typeof f === "string"), reason: p.reason, at: str(p.at) ?? "" }]
      : [],
  );
}

function parseStatus(v: unknown): AdapterStatusInfo {
  const s = isObject(v) ? v : {};
  const last = isObject(s.last_pass) && typeof s.last_pass.at === "string" ? s.last_pass : null;
  const removal = isObject(s.removal) && typeof s.removal.done === "number" && typeof s.removal.total === "number" ? s.removal : null;
  const count = (n: unknown) => (typeof n === "number" && Number.isInteger(n) && n > 0 ? n : 0);
  return {
    state: str(s.state) ?? "off",
    writes: s.writes ?? "off",
    dry_run_completed: s.dry_run_completed === true,
    token_expires: str(s.token_expires),
    last_pass: last
      ? {
          at: last.at as string,
          state: str(last.state) ?? "",
          stopped: str(last.stopped),
          errors: count(last.errors),
          blocked_lists: Array.isArray(last.blocked_lists) ? last.blocked_lists.filter((b): b is string => typeof b === "string") : [],
        }
      : null,
    removal: removal ? { done: removal.done as number, total: removal.total as number } : null,
    role: s.role === "admin" || s.role === "member" ? s.role : null,
    secrets_unreadable: s.secrets_unreadable === true,
    budget_too_small: s.budget_too_small === true,
    token_needed: s.token_needed === "expired" || s.token_needed === "refused" ? s.token_needed : null,
    pending_deletions: count(s.pending_deletions),
    planned_writes: parsePlanned(s.planned_writes),
  };
}

/** The settings answer, or null when it lacks a readable schema, values or rev. */
export function parseSettingsAnswer(body: unknown): SettingsAnswer | null {
  if (!isObject(body) || !isObject(body.schema) || !Array.isArray(body.schema.fields) || !isObject(body.values)) return null;
  if (typeof body.rev !== "number" || !Number.isSafeInteger(body.rev)) return null;
  const choices = Array.isArray(body.list_choices)
    ? body.list_choices.flatMap((c) => (isObject(c) && typeof c.sid === "string" ? [{ sid: c.sid, name: str(c.name) ?? c.sid }] : []))
    : [];
  return {
    schema: { fields: body.schema.fields.map(parseField).filter((f): f is SchemaField => f !== null) },
    values: body.values,
    public_key: typeof body.public_key === "string" ? body.public_key : null,
    rev: body.rev,
    status: parseStatus(body.status),
    list_choices: choices,
  };
}

/** The adapters the server lists, from GET adapters. */
export function parseAdapters(body: unknown): AdapterEntry[] | null {
  if (!Array.isArray(body)) return null;
  return body.flatMap((a) =>
    isObject(a) && typeof a.id === "string" ? [{ id: a.id, name: str(a.name) ?? a.id, icon: str(a.icon), state: str(a.state) ?? "off" }] : [],
  );
}

// --- the rows ---------------------------------------------------------------------

export type ListRefValue = null | string | { new: string };

interface RowBase {
  id: string;
  /** The field's keys from the top of the values: where an edit is written. */
  keys: string[];
  /** The field's path in the values, joined with dots: the key of its error. */
  path: string;
  label: string;
  help?: string;
}

export type WritesMode = "off" | "dry_run" | "fields";

export type FormRow =
  | (RowBase & { kind: "secret"; set: boolean; expires: string | null })
  | (RowBase & { kind: "boolean"; value: boolean })
  | (RowBase & { kind: "number"; value: number | null; min?: number; max?: number })
  | (RowBase & { kind: "date"; value: string })
  | (RowBase & { kind: "text"; value: string })
  | (RowBase & { kind: "list_ref"; value: ListRefValue; choices: ListChoice[]; missing: string | null })
  | (RowBase & { kind: "choice"; value: string; options: Option[] })
  | (RowBase & {
      kind: "multi_choice";
      /** With `exclusive` options: the mode they and the field list make. Without, "fields". */
      mode: WritesMode | string;
      exclusive: Option[];
      options: Option[];
      selected: string[];
    })
  | (RowBase & { kind: "group"; rows: FormRow[] })
  | (RowBase & {
      kind: "repeat";
      field: SchemaField;
      /** The schema fixes the rows: none are added or removed. */
      fixed: boolean;
      rows: Array<{ key: string; label: string; keys: string[]; path: string; rows: FormRow[] }>;
    });

const join = (parent: string, id: string) => (parent === "" ? id : `${parent}.${id}`);

/** The mode a writes-style value is in: "off" and "dry_run" stand alone, anything else is a field list. */
export function writesMode(v: unknown): WritesMode {
  return v === "off" || v === "dry_run" ? v : Array.isArray(v) ? "fields" : "off";
}

/** The rows for `fields`, over `values` (the object they sit in), at `parent`'s path. */
export function formRows(
  fields: SchemaField[],
  values: Record<string, unknown>,
  choices: ListChoice[],
  parent = "",
  parentKeys: string[] = [],
): FormRow[] {
  return fields.map((f): FormRow => {
    const path = join(parent, f.id);
    const keys = [...parentKeys, f.id];
    const base: RowBase = { id: f.id, keys, path, label: f.label, ...(f.help !== undefined ? { help: f.help } : {}) };
    const raw = values[f.id] !== undefined ? values[f.id] : f.default;
    switch (f.type) {
      case "secret": {
        const o = isObject(raw) ? raw : {};
        return { ...base, kind: "secret", set: o.set === true, expires: str(o.expires) };
      }
      case "boolean":
        return { ...base, kind: "boolean", value: raw === true };
      case "number":
        return { ...base, kind: "number", value: typeof raw === "number" ? raw : null, ...(f.min !== undefined ? { min: f.min } : {}), ...(f.max !== undefined ? { max: f.max } : {}) };
      case "date":
        return { ...base, kind: "date", value: typeof raw === "string" ? raw : "" };
      case "text":
        return { ...base, kind: "text", value: typeof raw === "string" ? raw : "" };
      case "list_ref": {
        const value: ListRefValue = typeof raw === "string" ? raw : isObject(raw) && typeof raw.new === "string" ? { new: raw.new } : null;
        // A saved list the server no longer offers (deleted or excluded) stays visible.
        const missing = typeof value === "string" && !choices.some((c) => c.sid === value) ? value : null;
        return { ...base, kind: "list_ref", value, choices, missing };
      }
      case "choice":
        return { ...base, kind: "choice", value: typeof raw === "string" ? raw : (f.options?.[0]?.value ?? ""), options: f.options ?? [] };
      case "multi_choice": {
        const exclusive = f.exclusive ?? [];
        const options = f.options ?? [];
        const selected = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
        let mode: string = "fields";
        if (exclusive.length > 0) mode = typeof raw === "string" && exclusive.some((e) => e.value === raw) ? raw : Array.isArray(raw) ? "fields" : exclusive[0].value;
        return { ...base, kind: "multi_choice", mode, exclusive, options, selected };
      }
      case "group": {
        const inner = f.fields ?? [];
        if (f.repeat) {
          const map = isObject(raw) ? raw : {};
          const entries = f.rows ?? Object.keys(map).map((key) => ({ key, label: key }));
          return {
            ...base,
            kind: "repeat",
            field: f,
            fixed: f.rows !== undefined,
            rows: entries.map(({ key, label }) => ({
              key,
              label,
              keys: [...keys, key],
              path: join(path, key),
              rows: formRows(inner, isObject(map[key]) ? (map[key] as Record<string, unknown>) : {}, choices, join(path, key), [...keys, key]),
            })),
          };
        }
        return { ...base, kind: "group", rows: formRows(inner, isObject(raw) ? raw : {}, choices, path, keys) };
      }
    }
  });
}

// --- editing values ---------------------------------------------------------------

/** `values` with the value at `path` (keys, not a dotted string) replaced; the input is not changed. */
export function setAt(values: Record<string, unknown>, path: readonly string[], value: unknown): Record<string, unknown> {
  const [head, ...rest] = path;
  if (head === undefined) return values;
  if (rest.length === 0) return { ...values, [head]: value };
  const child = values[head];
  return { ...values, [head]: setAt(isObject(child) ? child : {}, rest, value) };
}

/** `values` without the key at `path`. */
export function removeAt(values: Record<string, unknown>, path: readonly string[]): Record<string, unknown> {
  const [head, ...rest] = path;
  if (head === undefined) return values;
  if (rest.length === 0) {
    const { [head]: _gone, ...others } = values;
    return others;
  }
  const child = values[head];
  return isObject(child) ? { ...values, [head]: removeAt(child, rest) } : values;
}

/** The values to send: the secret fields leave (a secret travels only sealed, beside them). */
export function withoutSecrets(fields: SchemaField[], values: Record<string, unknown>): Record<string, unknown> {
  const out = { ...values };
  for (const f of fields) if (f.type === "secret") delete out[f.id];
  return out;
}

export const secretFieldIds = (fields: SchemaField[]): string[] => fields.filter((f) => f.type === "secret").map((f) => f.id);

// --- small rules ------------------------------------------------------------------

/** Whether `typed` is exactly the adapter's name: no trimming, no case folding. */
export function removeConfirmed(typed: string, name: string): boolean {
  return name !== "" && typed === name;
}

const DAY_MS = 86_400_000;
const WARN_DAYS = 14;

/** The warning for a token that expired or expires within 14 days, or null. Both dates are YYYY-MM-DD. */
export function tokenWarning(expires: string | null, today: string): string | null {
  if (expires === null || !/^\d{4}-\d{2}-\d{2}$/.test(expires)) return null;
  const days = Math.round((Date.parse(`${expires}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS);
  if (Number.isNaN(days)) return null;
  if (days < 0) return `The token expired on ${expires}. Paste a new one.`;
  if (days === 0) return "The token expires today. Paste a new one.";
  if (days <= WARN_DAYS) return `The token expires in ${days} ${days === 1 ? "day" : "days"}. Paste a new one before then.`;
  return null;
}

/** "2026-12-03 14:30" in `timeZone`. */
export function formatWhen(iso: string, timeZone: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

export const STATE_LABELS: Record<string, string> = {
  off: "Off",
  enabling: "Starting",
  active: "Active",
  paused: "Paused",
  error: "Needs attention",
  removing: "Being removed",
};

/** Whether choosing write fields has to wait: no dry run has finished and none is saved. */
export function fieldsLocked(status: Pick<AdapterStatusInfo, "dry_run_completed" | "writes">): boolean {
  return !status.dry_run_completed && !Array.isArray(status.writes);
}

const CODE_TEXT: Record<string, string> = {
  deletions_held: "Deletions are on hold. Check the count, then choose Confirm deletions.",
  credential_revoked: "The server no longer accepts this adapter's credential, and its saved token was cleared. Paste a token, save, then choose Enable.",
  token_required: "Paste a token and save before enabling.",
  token_refused: "The service refused the saved token. Paste a new token and save.",
  identity_unknown: "No user has the sign-in email. Check the email and save.",
  identity_mismatch: "The token belongs to another user than the sign-in email. Paste that user's token, or fix the email, and save.",
  identity_unavailable: "The service didn't answer the identity check. Try saving again.",
  exception: "The last sync failed unexpectedly. It runs again at the next sync.",
  token_missing: "No token is saved. Paste one and save first.",
  confirmation_mismatch: "That doesn't match. Check the name or count and try again.",
};

/** One sentence saying what to do about a code the adapter reports, or null for a code not known here. */
export function codeText(code: string): string | null {
  return Object.hasOwn(CODE_TEXT, code) ? CODE_TEXT[code] : null;
}

/** How many of the dry run's records the status block lists. */
export const PLANNED_SHOWN = 20;
