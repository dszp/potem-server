// Standalone mode writes (the index is the source of truth, no Microsoft calls).
// applyStandaloneChange is a plain SQL function: IndexCore.applyStandalone runs it inside
// one #transact, so a change is either wholly in the feed or not at all. The
// sync_log rows come from the existing triggers; this file only writes the
// tables. Later tasks add task, step, link, My Day and attachment ops as more
// branches of the same union and switch.
import { normalizeOrder } from "../util/order-format";
import type { SqlDb } from "../ports";
import type { UpdateTaskInput } from "../ops/tasks";
import { toGraphDate, toGraphDateTime, zonedWallTimeToUtc } from "../util/dates";
import type { PatternedRecurrence } from "../graph/types";
import { nextOccurrence } from "../standalone/recurrence";
import { bareDate } from "./change-feed";
import { stripHtml } from "../util/html";

// What a client may set on a task: the update input without its addressing.
export type TaskFields = Omit<UpdateTaskInput, "list_id" | "task_id" | "if_match">;
type RuleLink = { sid: string; url: string; title: string; application_name?: string; external_id?: string };

// The sid for a row this server created, the Graph ID for a row inherited from
// Graph mode (entity_map.graph_id holds the key either way).
export type RowKey = string;

export type StandaloneChange =
  // order: the list's sidebar position. A standalone list always has one; only the
  // default list goes without (its null sort_key marks it, SYNC-API 10.4).
  | { op: "list.create"; sid: string; name: string; order?: string }
  | { op: "list.rename"; list: RowKey; name: string }
  | { op: "list.delete"; list: RowKey }
  | { op: "list.appearance"; list: RowKey; theme_color?: string | null; group_id?: RowKey | null; order?: string }
  | { op: "list_group.create"; sid: string; name: string; order: string }
  | { op: "list_group.update"; group: RowKey; name?: string; order?: string }
  | { op: "list_group.delete"; group: RowKey }
  // source: an adapter's create; its task_source row is written with the task.
  | { op: "task.create"; sid: string; list: RowKey; fields: TaskFields; order: string; now_ms: number; rule_link?: RuleLink; source?: { adapter_id: string; external_id: string } }
  | { op: "task.update"; task: RowKey; fields: TaskFields; now_ms: number; rule_link?: RuleLink }
  | { op: "task.delete"; task: RowKey }
  | { op: "task.move"; task: RowKey; list: RowKey }
  | { op: "task.order"; task: RowKey; order: string }
  | { op: "step.create"; sid: string; task: RowKey; title: string; checked: boolean; now_ms: number }
  | { op: "step.update"; step: RowKey; title?: string; checked?: boolean; now_ms: number }
  | { op: "step.delete"; step: RowKey }
  | { op: "step.order"; step: RowKey; order: string }
  | { op: "link.create"; sid: string; task: RowKey; url: string; title: string; application_name?: string; external_id?: string }
  | { op: "link.update"; link: RowKey; url?: string; title?: string; application_name?: string; external_id?: string | null }
  | { op: "link.delete"; link: RowKey }
  // Writes only the keys present: absent leaves the value, null clears it.
  | { op: "myday"; task: RowKey; committed_day?: string | null; committed_order?: string | null; postponed_day?: string | null }
  | { op: "attachment.create"; sid: string; task: RowKey; name: string; size: number; content_type: string }
  | { op: "attachment.delete"; attachment: RowKey };

export type StandaloneResult =
  | { ok: true; key: RowKey }
  | { ok: false; reason: "not_found" | "sid_in_use" | "not_standalone" | "invalid" | "duplicate_source"; field?: string };

export interface StandaloneDeps {
  // Mints a sid for a row the op creates on its own (tasks, steps: Task 4).
  mintSid: () => string;
  nowMs?: number;
  // The owner's IANA zone: "today" for a completion, and bare dates, follow it.
  timeZone: string;
}

// Thrown from inside a change to abort it after it has already written: the
// transaction rolls back, and IndexCore.applyStandalone turns this into the result.
export class StandaloneAbort extends Error {
  constructor(readonly result: StandaloneResult) {
    super(`standalone change aborted: ${result.ok ? "ok" : result.reason}`);
  }
}

const notFound = (field?: string): StandaloneResult => (field ? { ok: false, reason: "not_found", field } : { ok: false, reason: "not_found" });
const invalid = (field: string): StandaloneResult => ({ ok: false, reason: "invalid", field });

const exists = (sql: SqlDb, table: string, col: string, key: string): boolean =>
  sql.exec(`SELECT 1 FROM ${table} WHERE ${col} = ?`, key).toArray().length > 0;

// reserveSid's semantics for a row whose key is its own sid: false when the sid
// already names another entity of that kind.
const sidFree = (sql: SqlDb, kind: string, sid: string): boolean =>
  !sql.exec("SELECT 1 FROM entity_map WHERE kind = ? AND sid = ?", kind, sid).toArray().length &&
  !sql.exec("SELECT 1 FROM entity_map WHERE kind = ? AND graph_id = ?", kind, sid).toArray().length;

function claimSid(sql: SqlDb, kind: string, sid: string, nowMs: number): boolean {
  if (!sidFree(sql, kind, sid)) return false;
  sql.exec(
    "INSERT INTO entity_map (kind, sid, graph_id, created_ms, app_owned) VALUES (?, ?, ?, ?, 1)",
    kind, sid, sid, nowMs,
  );
  return true;
}

// The default list a standalone index starts with: the apps and the web client
// assume one exists (smart views add tasks to it). Keyed by its sid like every
// standalone row, with no order (the default list's marker), written through the
// same triggers so the feed carries it. A no-op when the index has any list.
export const DEFAULT_LIST_NAME = "Tasks";
export function insertDefaultList(sql: SqlDb, sid: string, nowMs: number): boolean {
  if (sql.exec("SELECT 1 FROM lists LIMIT 1").toArray().length > 0) return false;
  if (!claimSid(sql, "list", sid, nowMs)) return false;
  sql.exec(
    `INSERT INTO lists (list_id, display_name, wellknown, is_owner, is_shared, order_datetime) VALUES (?, ?, 'defaultList', 1, 0, NULL)`,
    sid, DEFAULT_LIST_NAME,
  );
  return true;
}

// ---- Tasks -----------------------------------------------------------------

type TaskColumns = {
  status: string; title: string; body_plain: string | null; body_content: string | null; body_type: string | null;
  due_at: number | null; completed_at: number | null; start_at: number | null; reminder_at: number | null;
  is_reminder_on: number | null; importance: string | null; categories_json: string | null; recurrence_json: string | null;
};

const dateMs = (dateTime: string): number => Date.parse(`${dateTime}Z`);

// Today's date in the zone at nowMs, as UTC midnight: the way the Graph mapper
// stores a completion date.
function todayMs(nowMs: number, timeZone: string): number {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(nowMs);
  return Date.parse(`${day}T00:00:00Z`);
}

// The task's columns after `fields` apply over `current` (undefined = a new
// task), converted the way the Graph mapper stores them. The refusal names the
// offending field. Nothing is written here.
function taskColumns(
  fields: TaskFields, current: TaskColumns | undefined, nowMs: number, timeZone: string,
): { ok: true; cols: TaskColumns } | { ok: false; field: string } {
  const cols: TaskColumns = current ?? {
    status: "notStarted", title: "", body_plain: null, body_content: null, body_type: null,
    due_at: null, completed_at: null, start_at: null, reminder_at: null, is_reminder_on: null,
    importance: null, categories_json: null, recurrence_json: null,
  };
  if (fields.title !== undefined) cols.title = fields.title;
  if (fields.body !== undefined) {
    // Stored as the Graph mapper stores a body: its type, and the plain text
    // the search index reads.
    const type = fields.body_type ?? "text";
    cols.body_content = fields.body;
    cols.body_type = type;
    cols.body_plain = stripHtml(fields.body, type);
  }
  for (const [field, col, convert] of [
    ["due", "due_at", toGraphDate],
    ["start", "start_at", toGraphDate],
    ["reminder", "reminder_at", toGraphDateTime],
  ] as const) {
    const v = fields[field];
    if (v === undefined) continue;
    if (v === null) { cols[col] = null; continue; }
    const converted = convert(v, timeZone);
    if (!converted) return { ok: false, field };
    cols[col] = dateMs(converted.dateTime);
  }
  if (fields.importance !== undefined) cols.importance = fields.importance;
  if (fields.isReminderOn !== undefined) cols.is_reminder_on = fields.isReminderOn ? 1 : 0;
  if (fields.categories !== undefined) cols.categories_json = fields.categories.length ? JSON.stringify(fields.categories) : null;
  if (fields.recurrence !== undefined) cols.recurrence_json = fields.recurrence ? JSON.stringify(fields.recurrence) : null;

  // A backdate implies completion unless the caller set a status.
  const status = fields.status ?? (fields.completed_date ? "completed" : undefined);
  if (status !== undefined) cols.status = status;
  if (fields.completed_date !== undefined && fields.completed_date !== null) {
    const done = toGraphDate(fields.completed_date, "UTC");
    if (!done) return { ok: false, field: "completed_date" };
    cols.completed_at = dateMs(done.dateTime);
  } else if (fields.completed_date === null || cols.status !== "completed") {
    cols.completed_at = null;
  } else if (cols.completed_at === null) {
    cols.completed_at = todayMs(nowMs, timeZone);
  }
  return { ok: true, cols };
}

const TASK_WRITE_COLUMNS = [
  "status", "title", "body_plain", "body_content", "body_type", "due_at", "completed_at", "start_at",
  "reminder_at", "is_reminder_on", "importance", "categories_json", "recurrence_json",
] as const;

function insertRuleLink(sql: SqlDb, link: RuleLink, taskId: string, listId: string, nowMs: number): void {
  claimSid(sql, "link", link.sid, nowMs);
  sql.exec(
    "INSERT INTO linked_resources (link_id, task_id, list_id, web_url, display_name, application_name, external_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
    link.sid, taskId, listId, link.url, link.title, link.application_name ?? null, link.external_id ?? null,
  );
}

// Moves a reminder by whole calendar days keeping its wall-clock time in the
// owner's zone, so a DST change between the instances doesn't shift it an hour.
// Falls back to a plain ms shift when the wall time can't be converted back.
function shiftReminder(ms: number, days: number, timeZone: string): number {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(ms).map((x) => [x.type, x.value]),
  );
  const date = new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day) + days)).toISOString().slice(0, 10);
  const wall = `${date}T${p.hour}:${p.minute}:${p.second}.${String(ms % 1000).padStart(3, "0")}`;
  return zonedWallTimeToUtc(wall, timeZone) ?? ms + days * 86_400_000;
}

// A task just completed with a recurrence: insert the next instance in the same
// transaction (SYNC-API section 10.1). The finished instance keeps its
// recurrence. What carries over is "my call, verify against To Do": list,
// title, body, importance, categories, the next recurrence, the steps unchecked
// and a reminder shifted by the days the due date moved. My Day, start date,
// links and attachments do not. A sid the minter hands out twice aborts the
// whole change, completion included.
function insertNextInstance(
  sql: SqlDb, deps: StandaloneDeps,
  done: { taskId: string; listId: string; order: string | null; cols: TaskColumns; nowMs: number },
): void {
  const c = done.cols;
  const rec = JSON.parse(c.recurrence_json as string) as PatternedRecurrence;
  const base = bareDate(c.due_at, deps.timeZone) ?? bareDate(c.completed_at, deps.timeZone);
  if (!base) return;
  const next = nextOccurrence(rec, base);
  if (!next) return;
  const dueMs = Date.parse(`${next.due}T00:00:00Z`);
  const days = Math.round((dueMs - Date.parse(`${base}T00:00:00Z`)) / 86_400_000);
  const sid = deps.mintSid();
  if (!claimSid(sql, "task", sid, done.nowMs)) throw new StandaloneAbort({ ok: false, reason: "sid_in_use" });
  const cols: TaskColumns = {
    ...c,
    status: "notStarted", completed_at: null, start_at: null,
    due_at: dueMs,
    reminder_at: c.reminder_at === null ? null : shiftReminder(c.reminder_at, days, deps.timeZone),
    recurrence_json: JSON.stringify(next.rec),
  };
  const steps = sql.exec<{ display_name: string | null }>(
    "SELECT display_name FROM checklist_items WHERE task_id = ? ORDER BY created_at, item_id", done.taskId,
  ).toArray();
  sql.exec(
    `INSERT INTO tasks (task_id, list_id, ${TASK_WRITE_COLUMNS.join(", ")}, created_at, modified_at,
       has_checklist, has_attachments, order_datetime, checklist_synced_at)
     VALUES (?, ?, ${TASK_WRITE_COLUMNS.map(() => "?").join(", ")}, ?, ?, ?, 0, ?, ?)`,
    sid, done.listId, ...TASK_WRITE_COLUMNS.map((k) => cols[k]), done.nowMs, done.nowMs, steps.length ? 1 : 0, done.order, done.nowMs,
  );
  // One ms apart: the feed orders steps by created_at, and minted sids are random.
  for (const [i, step] of steps.entries()) {
    const stepSid = deps.mintSid();
    if (!claimSid(sql, "step", stepSid, done.nowMs)) throw new StandaloneAbort({ ok: false, reason: "sid_in_use" });
    sql.exec(
      "INSERT INTO checklist_items (item_id, task_id, list_id, display_name, is_checked, created_at, checked_at) VALUES (?, ?, ?, ?, 0, ?, NULL)",
      stepSid, sid, done.listId, step.display_name, done.nowMs + i,
    );
  }
}

// The list a task is in, or undefined when the task doesn't exist.
const listOf = (sql: SqlDb, taskId: string): string | undefined =>
  sql.exec<{ list_id: string }>("SELECT list_id FROM tasks WHERE task_id = ?", taskId).toArray()[0]?.list_id;

// After a step write: the steps are known (checklist_synced_at, a marker the
// feed triggers ignore) and has_checklist follows whether any remain.
function syncStepFlags(sql: SqlDb, taskId: string, nowMs: number): void {
  sql.exec(
    `UPDATE tasks SET checklist_synced_at = ?,
       has_checklist = EXISTS (SELECT 1 FROM checklist_items WHERE task_id = ?) WHERE task_id = ?`,
    nowMs, taskId, taskId,
  );
}

type StepRow = { task_id: string; is_checked: number; checked_at: number | null };
const stepRow = (sql: SqlDb, step: string): StepRow | undefined =>
  sql.exec<StepRow>("SELECT task_id, is_checked, checked_at FROM checklist_items WHERE item_id = ?", step).toArray()[0];

// Every order value in the one stored form (util/order-format.ts), whichever
// op carries it, before any of them is written or compared.
function withNormalizedOrders(change: StandaloneChange): StandaloneChange {
  if ("order" in change && typeof change.order === "string") change = { ...change, order: normalizeOrder(change.order) };
  if (change.op === "myday" && typeof change.committed_order === "string") {
    change = { ...change, committed_order: normalizeOrder(change.committed_order) };
  }
  return change;
}

export function applyStandaloneChange(sql: SqlDb, raw: StandaloneChange, deps: StandaloneDeps): StandaloneResult {
  const change = withNormalizedOrders(raw);
  const nowMs = deps.nowMs ?? Date.now();
  switch (change.op) {
    case "list.create": {
      if (!change.sid) return invalid("sid");
      if (!claimSid(sql, "list", change.sid, nowMs)) return { ok: false, reason: "sid_in_use" };
      sql.exec(
        `INSERT INTO lists (list_id, display_name, wellknown, is_owner, is_shared, order_datetime) VALUES (?, ?, 'none', 1, 0, ?)`,
        change.sid, change.name, change.order ?? null,
      );
      return { ok: true, key: change.sid };
    }
    case "list.rename": {
      if (!exists(sql, "lists", "list_id", change.list)) return notFound();
      sql.exec("UPDATE lists SET display_name = ? WHERE list_id = ?", change.name, change.list);
      return { ok: true, key: change.list };
    }
    case "list.delete": {
      if (!exists(sql, "lists", "list_id", change.list)) return notFound();
      // Children first, then the list; the delete triggers log every row. Blob
      // bytes behind attachment rows are the caller's job.
      sql.exec("DELETE FROM tasks WHERE list_id = ?", change.list);
      for (const table of ["checklist_items", "linked_resources", "attachments"]) {
        sql.exec(`DELETE FROM ${table} WHERE list_id = ?`, change.list);
      }
      sql.exec("DELETE FROM lists WHERE list_id = ?", change.list);
      sql.exec("DELETE FROM sync_state WHERE resource IN (?, ?)", `tasks:${change.list}`, `myday:${change.list}`);
      return { ok: true, key: change.list };
    }
    case "list.appearance": {
      if (!exists(sql, "lists", "list_id", change.list)) return notFound();
      const sets: string[] = [];
      const params: Array<string | null> = [];
      if (change.theme_color !== undefined) { sets.push("theme_color = ?"); params.push(change.theme_color); }
      if (change.group_id !== undefined) {
        if (change.group_id !== null && !exists(sql, "list_groups", "group_id", change.group_id)) return notFound("group_id");
        sets.push("group_id = ?");
        params.push(change.group_id);
      }
      if (change.order !== undefined) { sets.push("order_datetime = ?"); params.push(change.order); }
      if (sets.length) sql.exec(`UPDATE lists SET ${sets.join(", ")} WHERE list_id = ?`, ...params, change.list);
      return { ok: true, key: change.list };
    }
    case "list_group.create": {
      if (!change.sid) return invalid("sid");
      if (!claimSid(sql, "list_group", change.sid, nowMs)) return { ok: false, reason: "sid_in_use" };
      sql.exec("INSERT INTO list_groups (group_id, name, order_datetime) VALUES (?, ?, ?)", change.sid, change.name, change.order);
      return { ok: true, key: change.sid };
    }
    case "list_group.update": {
      if (!exists(sql, "list_groups", "group_id", change.group)) return notFound();
      const sets: string[] = [];
      const params: string[] = [];
      if (change.name !== undefined) { sets.push("name = ?"); params.push(change.name); }
      if (change.order !== undefined) { sets.push("order_datetime = ?"); params.push(change.order); }
      if (sets.length) sql.exec(`UPDATE list_groups SET ${sets.join(", ")} WHERE group_id = ?`, ...params, change.group);
      return { ok: true, key: change.group };
    }
    case "list_group.delete": {
      if (!exists(sql, "list_groups", "group_id", change.group)) return notFound();
      // Member lists keep their order_datetime and move to the top level
      // (SYNC-API section 10.4); the update trigger logs each one again.
      sql.exec("UPDATE lists SET group_id = NULL WHERE group_id = ?", change.group);
      sql.exec("DELETE FROM list_groups WHERE group_id = ?", change.group);
      return { ok: true, key: change.group };
    }
    case "task.create": {
      if (!change.sid) return invalid("sid");
      if (!exists(sql, "lists", "list_id", change.list)) return notFound("list");
      const made = taskColumns(change.fields, undefined, change.now_ms, deps.timeZone);
      if (!made.ok) return invalid(made.field);
      if (change.rule_link && !change.rule_link.sid) return invalid("rule_link");
      if (change.rule_link && !sidFree(sql, "link", change.rule_link.sid)) return { ok: false, reason: "sid_in_use" };
      if (
        change.source &&
        sql.exec("SELECT 1 FROM task_source WHERE adapter_id = ? AND external_id = ?", change.source.adapter_id, change.source.external_id).toArray().length
      ) {
        return { ok: false, reason: "duplicate_source" };
      }
      if (!claimSid(sql, "task", change.sid, nowMs)) return { ok: false, reason: "sid_in_use" };
      if (change.source) {
        sql.exec("INSERT INTO task_source (task_sid, adapter_id, external_id) VALUES (?, ?, ?)", change.sid, change.source.adapter_id, change.source.external_id);
      }
      const c = made.cols;
      // checklist_synced_at marks the steps, links and attachments as known:
      // in standalone mode the index is the only copy.
      sql.exec(
        `INSERT INTO tasks (task_id, list_id, ${TASK_WRITE_COLUMNS.join(", ")}, created_at, modified_at,
           has_checklist, has_attachments, order_datetime, checklist_synced_at)
         VALUES (?, ?, ${TASK_WRITE_COLUMNS.map(() => "?").join(", ")}, ?, ?, 0, 0, ?, ?)`,
        change.sid, change.list, ...TASK_WRITE_COLUMNS.map((k) => c[k]), change.now_ms, change.now_ms, change.order, change.now_ms,
      );
      if (change.rule_link) insertRuleLink(sql, change.rule_link, change.sid, change.list, nowMs);
      if (c.recurrence_json && c.status === "completed") {
        insertNextInstance(sql, deps, { taskId: change.sid, listId: change.list, order: change.order, cols: c, nowMs: change.now_ms });
      }
      return { ok: true, key: change.sid };
    }
    case "task.update": {
      const row = sql.exec<TaskColumns & { list_id: string }>(
        `SELECT list_id, ${TASK_WRITE_COLUMNS.join(", ")} FROM tasks WHERE task_id = ?`, change.task,
      ).toArray()[0];
      if (!row) return notFound();
      const made = taskColumns(change.fields, { ...row }, change.now_ms, deps.timeZone);
      if (!made.ok) return invalid(made.field);
      if (change.rule_link && !change.rule_link.sid) return invalid("rule_link");
      if (change.rule_link && !sidFree(sql, "link", change.rule_link.sid)) return { ok: false, reason: "sid_in_use" };
      const c = made.cols;
      sql.exec(
        `UPDATE tasks SET ${TASK_WRITE_COLUMNS.map((k) => `${k} = ?`).join(", ")}, modified_at = ? WHERE task_id = ?`,
        ...TASK_WRITE_COLUMNS.map((k) => c[k]), change.now_ms, change.task,
      );
      if (change.rule_link) insertRuleLink(sql, change.rule_link, change.task, row.list_id, nowMs);
      if (c.recurrence_json && c.status === "completed" && row.status !== "completed") {
        const order = sql.exec<{ order_datetime: string | null }>("SELECT order_datetime FROM tasks WHERE task_id = ?", change.task).toArray()[0]?.order_datetime ?? null;
        insertNextInstance(sql, deps, { taskId: change.task, listId: row.list_id, order, cols: c, nowMs: change.now_ms });
      }
      return { ok: true, key: change.task };
    }
    case "task.delete": {
      if (!exists(sql, "tasks", "task_id", change.task)) return notFound();
      // Children first; the delete triggers log the task as deleted. Blob bytes
      // behind attachment rows are the caller's job.
      for (const table of ["checklist_items", "linked_resources", "attachments"]) {
        sql.exec(`DELETE FROM ${table} WHERE task_id = ?`, change.task);
      }
      sql.exec("DELETE FROM tasks WHERE task_id = ?", change.task);
      return { ok: true, key: change.task };
    }
    case "task.move": {
      if (!exists(sql, "tasks", "task_id", change.task)) return notFound();
      if (!exists(sql, "lists", "list_id", change.list)) return notFound("list");
      // Same key, same sid: only the list changes, on the task and every child row.
      sql.exec("UPDATE tasks SET list_id = ? WHERE task_id = ?", change.list, change.task);
      for (const table of ["checklist_items", "linked_resources", "attachments"]) {
        sql.exec(`UPDATE ${table} SET list_id = ? WHERE task_id = ?`, change.list, change.task);
      }
      return { ok: true, key: change.task };
    }
    case "task.order": {
      if (!exists(sql, "tasks", "task_id", change.task)) return notFound();
      sql.exec("UPDATE tasks SET order_datetime = ? WHERE task_id = ?", change.order, change.task);
      return { ok: true, key: change.task };
    }
    case "step.create": {
      if (!change.sid) return invalid("sid");
      const listId = listOf(sql, change.task);
      if (listId === undefined) return notFound();
      if (!claimSid(sql, "step", change.sid, nowMs)) return { ok: false, reason: "sid_in_use" };
      sql.exec(
        "INSERT INTO checklist_items (item_id, task_id, list_id, display_name, is_checked, created_at, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        change.sid, change.task, listId, change.title, change.checked ? 1 : 0, change.now_ms, change.checked ? change.now_ms : null,
      );
      syncStepFlags(sql, change.task, change.now_ms);
      return { ok: true, key: change.sid };
    }
    case "step.update": {
      const row = stepRow(sql, change.step);
      if (!row) return notFound();
      const sets: string[] = [];
      const params: Array<string | number | null> = [];
      if (change.title !== undefined) { sets.push("display_name = ?"); params.push(change.title); }
      if (change.checked !== undefined) {
        sets.push("is_checked = ?", "checked_at = ?");
        // Checking an already checked step keeps the moment it was first checked.
        params.push(change.checked ? 1 : 0, change.checked ? (row.is_checked ? row.checked_at ?? change.now_ms : change.now_ms) : null);
      }
      if (sets.length) sql.exec(`UPDATE checklist_items SET ${sets.join(", ")} WHERE item_id = ?`, ...params, change.step);
      syncStepFlags(sql, row.task_id, change.now_ms);
      return { ok: true, key: change.step };
    }
    case "step.delete": {
      const row = stepRow(sql, change.step);
      if (!row) return notFound();
      sql.exec("DELETE FROM checklist_items WHERE item_id = ?", change.step);
      syncStepFlags(sql, row.task_id, nowMs);
      return { ok: true, key: change.step };
    }
    case "step.order": {
      if (!stepRow(sql, change.step)) return notFound();
      sql.exec("UPDATE checklist_items SET order_datetime = ? WHERE item_id = ?", change.order, change.step);
      return { ok: true, key: change.step };
    }
    case "link.create": {
      if (!change.sid) return invalid("sid");
      const listId = listOf(sql, change.task);
      if (listId === undefined) return notFound();
      if (!claimSid(sql, "link", change.sid, nowMs)) return { ok: false, reason: "sid_in_use" };
      insertRuleLink(
        sql,
        { sid: change.sid, url: change.url, title: change.title, application_name: change.application_name, external_id: change.external_id },
        change.task, listId, nowMs,
      );
      return { ok: true, key: change.sid };
    }
    case "link.update": {
      if (!exists(sql, "linked_resources", "link_id", change.link)) return notFound();
      const sets: string[] = [];
      const params: Array<string | null> = [];
      if (change.url !== undefined) { sets.push("web_url = ?"); params.push(change.url); }
      if (change.title !== undefined) { sets.push("display_name = ?"); params.push(change.title); }
      if (change.application_name !== undefined) { sets.push("application_name = ?"); params.push(change.application_name); }
      if (change.external_id !== undefined) { sets.push("external_id = ?"); params.push(change.external_id); }
      if (sets.length) sql.exec(`UPDATE linked_resources SET ${sets.join(", ")} WHERE link_id = ?`, ...params, change.link);
      return { ok: true, key: change.link };
    }
    case "link.delete": {
      if (!exists(sql, "linked_resources", "link_id", change.link)) return notFound();
      sql.exec("DELETE FROM linked_resources WHERE link_id = ?", change.link);
      return { ok: true, key: change.link };
    }
    case "myday": {
      if (!exists(sql, "tasks", "task_id", change.task)) return notFound();
      const sets: string[] = [];
      const params: Array<string | null> = [];
      for (const k of ["committed_day", "committed_order", "postponed_day"] as const) {
        const v = change[k];
        if (v !== undefined) { sets.push(`${k} = ?`); params.push(v); }
      }
      if (sets.length) sql.exec(`UPDATE tasks SET ${sets.join(", ")} WHERE task_id = ?`, ...params, change.task);
      return { ok: true, key: change.task };
    }
    case "attachment.create": {
      if (!change.sid) return invalid("sid");
      const listId = listOf(sql, change.task);
      if (listId === undefined) return notFound();
      if (!claimSid(sql, "attachment", change.sid, nowMs)) return { ok: false, reason: "sid_in_use" };
      sql.exec(
        "INSERT INTO attachments (attachment_id, task_id, list_id, name, size, content_type, kind, modified_at) VALUES (?, ?, ?, ?, ?, ?, 'file', ?)",
        change.sid, change.task, listId, change.name, change.size, change.content_type, nowMs,
      );
      sql.exec("UPDATE tasks SET has_attachments = 1 WHERE task_id = ?", change.task);
      return { ok: true, key: change.sid };
    }
    case "attachment.delete": {
      const row = sql.exec<{ task_id: string }>("SELECT task_id FROM attachments WHERE attachment_id = ?", change.attachment).toArray()[0];
      if (!row) return notFound();
      sql.exec("DELETE FROM attachments WHERE attachment_id = ?", change.attachment);
      sql.exec(
        "UPDATE tasks SET has_attachments = EXISTS (SELECT 1 FROM attachments WHERE task_id = ?) WHERE task_id = ?",
        row.task_id, row.task_id,
      );
      return { ok: true, key: change.attachment };
    }
  }
}
