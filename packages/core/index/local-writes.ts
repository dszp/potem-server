// Local mode writes (the index is the source of truth, no Microsoft calls).
// applyLocalChange is a plain SQL function: IndexCore.applyLocal runs it inside
// one #transact, so a change is either wholly in the feed or not at all. The
// sync_log rows come from the existing triggers; this file only writes the
// tables. Later tasks add task, step, link, My Day and attachment ops as more
// branches of the same union and switch.
import type { SqlDb } from "../ports";

// The sid for a row this server created, the Graph ID for a row inherited from
// Graph mode (entity_map.graph_id holds the key either way).
export type RowKey = string;

export type LocalChange =
  | { op: "list.create"; sid: string; name: string }
  | { op: "list.rename"; list: RowKey; name: string }
  | { op: "list.delete"; list: RowKey }
  | { op: "list.appearance"; list: RowKey; theme_color?: string | null; group_id?: RowKey | null; order?: string }
  | { op: "list_group.create"; sid: string; name: string; order: string }
  | { op: "list_group.update"; group: RowKey; name?: string; order?: string }
  | { op: "list_group.delete"; group: RowKey };

export type LocalResult =
  | { ok: true; key: RowKey }
  | { ok: false; reason: "not_found" | "sid_in_use" | "not_local" | "invalid"; field?: string };

export interface LocalDeps {
  // Mints a sid for a row the op creates on its own (tasks, steps: Task 4).
  mintSid: () => string;
  nowMs?: number;
}

const notFound = (field?: string): LocalResult => (field ? { ok: false, reason: "not_found", field } : { ok: false, reason: "not_found" });
const invalid = (field: string): LocalResult => ({ ok: false, reason: "invalid", field });

const exists = (sql: SqlDb, table: string, col: string, key: string): boolean =>
  sql.exec(`SELECT 1 FROM ${table} WHERE ${col} = ?`, key).toArray().length > 0;

// reserveSid's semantics for a row whose key is its own sid: false when the sid
// already names another entity of that kind.
function claimSid(sql: SqlDb, kind: string, sid: string, nowMs: number): boolean {
  if (sql.exec("SELECT 1 FROM entity_map WHERE kind = ? AND sid = ?", kind, sid).toArray().length) return false;
  if (sql.exec("SELECT 1 FROM entity_map WHERE kind = ? AND graph_id = ?", kind, sid).toArray().length) return false;
  sql.exec(
    "INSERT INTO entity_map (kind, sid, graph_id, created_ms, app_owned) VALUES (?, ?, ?, ?, 1)",
    kind, sid, sid, nowMs,
  );
  return true;
}

export function applyLocalChange(sql: SqlDb, change: LocalChange, deps: LocalDeps): LocalResult {
  const nowMs = deps.nowMs ?? Date.now();
  switch (change.op) {
    case "list.create": {
      if (!change.sid) return invalid("sid");
      if (!claimSid(sql, "list", change.sid, nowMs)) return { ok: false, reason: "sid_in_use" };
      sql.exec(
        `INSERT INTO lists (list_id, display_name, wellknown, is_owner, is_shared) VALUES (?, ?, 'none', 1, 0)`,
        change.sid, change.name,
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
  }
}
