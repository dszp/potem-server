// Per-version schema deltas, applied in order. New DBs run the bootstrap
// SCHEMA_DDL (the original shape) and then this ladder brings them — and any
// existing DB — up to the latest version. Each migration is gated by a stored
// version so an ALTER never runs twice.
//
// NOTE: PRAGMA user_version is NOT authorized in Workers DO SQLite
// (SQLITE_AUTH), so the schema version is tracked in a single-row schema_meta
// table instead.
//
// To add a migration: append a new entry with the next sequential version.
// Order matters; do not edit historical entries.

import type { SqlDb } from "../ports";
import { normalizeOrder } from "../util/order-format";

interface Migration {
  version: number;
  apply: (sql: SqlDb) => void;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    apply: (sql) => {
      // Substrate-only fields the cache now owns. Nullable — back-fill is a
      // later task's job (background scan / write-through); no synthetic
      // values written here.
      sql.exec("ALTER TABLE tasks ADD COLUMN committed_day TEXT");
      sql.exec("ALTER TABLE tasks ADD COLUMN committed_order TEXT");
      sql.exec("ALTER TABLE tasks ADD COLUMN order_datetime TEXT");
      // PostponedDay = bare date (YYYY-MM-DD). With CommittedDay set and
      // PostponedDay == that same day, the app suppresses the task from My Day.
      sql.exec("ALTER TABLE tasks ADD COLUMN postponed_day TEXT");
      // Hot path for the My Day read query; narrows to the right day.
      sql.exec("CREATE INDEX IF NOT EXISTS tasks_committed_day ON tasks(committed_day)");
      // Make the FTS update trigger column-specific so background-scan writes
      // (committed_*, order_datetime, postponed_day) don't churn the FTS index.
      sql.exec("DROP TRIGGER IF EXISTS tasks_au");
      sql.exec(`
        CREATE TRIGGER tasks_au AFTER UPDATE OF title, body_plain ON tasks BEGIN
          INSERT INTO tasks_fts(tasks_fts, rowid, title, body_plain)
            VALUES ('delete', old.rowid, old.title, old.body_plain);
          INSERT INTO tasks_fts(rowid, title, body_plain)
            VALUES (new.rowid, new.title, new.body_plain);
        END
      `);
    },
  },
  {
    version: 2,
    apply: (sql) => {
      // ROADMAP §4 — one row per active Graph change-notification subscription.
      // subscription_id is Graph's; list_id is the todoTaskList it covers;
      // client_state is the per-subscription secret echoed back in every
      // notification (authenticity check); expiration_ms drives renewal.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS subscriptions (
          subscription_id TEXT PRIMARY KEY,
          list_id         TEXT NOT NULL,
          client_state    TEXT NOT NULL,
          expiration_ms   INTEGER NOT NULL,
          created_at_ms   INTEGER NOT NULL
        )
      `);
      sql.exec("CREATE INDEX IF NOT EXISTS subscriptions_list ON subscriptions(list_id)");
    },
  },
  {
    version: 3,
    apply: (sql) => {
      // ROADMAP — checklist-item cache. One row per checklist item, joinable to
      // tasks by task_id, so checklist text/state is queryable ACROSS tasks
      // (today the cache holds only a single has_checklist 0/1 per task, itself
      // null on every delta upsert). is_checked is the open/closed flag; the
      // "waiting on X" follow-up use case sorts by the oldest open item.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS checklist_items (
          item_id      TEXT PRIMARY KEY,
          task_id      TEXT NOT NULL,
          list_id      TEXT NOT NULL,
          display_name TEXT,
          is_checked   INTEGER NOT NULL DEFAULT 0,
          created_at   INTEGER,
          checked_at   INTEGER
        )
      `);
      sql.exec("CREATE INDEX IF NOT EXISTS checklist_items_task ON checklist_items(task_id)");
      sql.exec(
        "CREATE INDEX IF NOT EXISTS checklist_items_open ON checklist_items(is_checked, task_id)",
      );

      // "needs (re)fetch" marker on tasks: NULL means "fetch this task's
      // checklist." Excluded from TASK_COLUMNS so the delta UPSERT never clobbers
      // it — same treatment as the Substrate committed_* columns (migration v1).
      sql.exec("ALTER TABLE tasks ADD COLUMN checklist_synced_at INTEGER");

      // External-content FTS over item text, mirroring tasks_fts (sql.ts:49-68).
      // Keyed to checklist_items.rowid; kept current by the three triggers below.
      sql.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS checklist_fts USING fts5(
          display_name,
          content='checklist_items', content_rowid='rowid',
          tokenize = 'unicode61 remove_diacritics 2'
        )
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS checklist_ai AFTER INSERT ON checklist_items BEGIN
          INSERT INTO checklist_fts(rowid, display_name) VALUES (new.rowid, new.display_name);
        END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS checklist_ad AFTER DELETE ON checklist_items BEGIN
          INSERT INTO checklist_fts(checklist_fts, rowid, display_name)
            VALUES ('delete', old.rowid, old.display_name);
        END
      `);
      // AFTER UPDATE OF display_name — so a check/uncheck toggle (is_checked only)
      // doesn't churn the FTS index.
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS checklist_au AFTER UPDATE OF display_name ON checklist_items BEGIN
          INSERT INTO checklist_fts(checklist_fts, rowid, display_name)
            VALUES ('delete', old.rowid, old.display_name);
          INSERT INTO checklist_fts(rowid, display_name) VALUES (new.rowid, new.display_name);
        END
      `);
    },
  },
  {
    version: 4,
    apply: (sql) => {
      // docs/SYNC-API.md section 18.2: task IDs switch to Graph's immutable form
      // (the GraphClient now always sends Prefer: IdType="ImmutableId"). Rows
      // and delta links stored under default REST IDs are dropped, so every
      // list re-baselines and every task is re-fetched with its immutable ID.
      // The My Day scan state is reset so it refills the Substrate fields. List
      // rows, subscriptions and config are kept: list IDs don't change form.
      sql.exec("DELETE FROM tasks");
      sql.exec("DELETE FROM checklist_items");
      sql.exec("DELETE FROM sync_state WHERE resource LIKE 'tasks:%' OR resource LIKE 'myday:%'");
    },
  },
  {
    version: 5,
    apply: (sql) => {
      // docs/SYNC-API.md sections 2, 3 and 18: the change log the sync API
      // serves. Written by triggers, so every writer is covered (delta, webhook
      // refreshes, scans, MCP write-throughs, and future app mutations).
      //
      // entity_map: a server-side stable ID (sid) per list, task and step.
      // Rows outlive their entity, so a re-inserted Graph ID keeps its sid.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS entity_map (
          kind       TEXT NOT NULL,
          sid        TEXT NOT NULL,
          graph_id   TEXT,
          created_ms INTEGER NOT NULL,
          PRIMARY KEY (kind, sid)
        )
      `);
      sql.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS entity_map_graph ON entity_map(kind, graph_id) WHERE graph_id IS NOT NULL",
      );
      // sync_log: one row per list or task; a change replaces the row, moving it
      // to a new, higher seq. Steps (and later links and attachments) don't get
      // rows of their own: a change to one bumps its task (section 18.3).
      sql.exec(`
        CREATE TABLE IF NOT EXISTS sync_log (
          seq      INTEGER PRIMARY KEY AUTOINCREMENT,
          kind     TEXT NOT NULL,
          sid      TEXT NOT NULL,
          deleted  INTEGER NOT NULL DEFAULT 0,
          list_sid TEXT,
          at_ms    INTEGER NOT NULL,
          UNIQUE (kind, sid)
        )
      `);
      // The cursor's epoch: replaced when every client must start over.
      sql.exec(
        "CREATE TABLE IF NOT EXISTS sync_meta (id INTEGER PRIMARY KEY CHECK (id = 1), epoch TEXT NOT NULL)",
      );
      sql.exec("INSERT OR IGNORE INTO sync_meta (id, epoch) VALUES (1, lower(hex(randomblob(8))))");
      // Filled by the mutation endpoint (build step 7); created now so the
      // schema lands in one migration.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS field_clock (
          kind TEXT NOT NULL, sid TEXT NOT NULL, field TEXT NOT NULL, at_ms INTEGER NOT NULL,
          PRIMARY KEY (kind, sid, field)
        )
      `);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS applied_mutations (
          mutation_id TEXT PRIMARY KEY,
          state       TEXT NOT NULL,
          result_json TEXT,
          principal   TEXT,
          lease_until INTEGER,
          at_ms       INTEGER NOT NULL
        )
      `);

      // Epoch ms inside SQL, without unixepoch() (SQLite 3.38+).
      const NOW = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
      const SID = "lower(hex(randomblob(16)))";
      const listSid = (col: string) =>
        `(SELECT sid FROM entity_map WHERE kind = 'list' AND graph_id = ${col})`;
      // Inside a trigger, a statement's own OR REPLACE / OR IGNORE is overridden
      // by the outer statement's conflict policy (the task UPSERT aborts on
      // conflict), so these never rely on one: a log write deletes the entity's
      // row and inserts a new one (which takes the next seq), and a sid is
      // minted only where none exists.
      const sidOf = (kind: string, col: string) =>
        `(SELECT sid FROM entity_map WHERE kind = '${kind}' AND graph_id = ${col})`;
      const writeLog = (kind: string, sidExpr: string, deleted: 0 | 1, listSidExpr: string) => `
          DELETE FROM sync_log WHERE kind = '${kind}' AND sid = ${sidExpr};
          INSERT INTO sync_log (kind, sid, deleted, list_sid, at_ms)
            SELECT '${kind}', ${sidExpr}, ${deleted}, ${listSidExpr}, ${NOW}
            WHERE ${sidExpr} IS NOT NULL;`;
      const logTask = (taskCol: string, listCol: string, deleted: 0 | 1) =>
        writeLog("task", sidOf("task", taskCol), deleted, listSid(listCol));
      const logList = (col: string, deleted: 0 | 1) =>
        writeLog("list", sidOf("list", col), deleted, sidOf("list", col));
      const mint = (kind: string, col: string) => `
          INSERT INTO entity_map (kind, sid, graph_id, created_ms)
            SELECT '${kind}', ${SID}, ${col}, ${NOW}
            WHERE NOT EXISTS (SELECT 1 FROM entity_map WHERE kind = '${kind}' AND graph_id = ${col});`;
      // The synced columns of each table, frozen as of this migration. A marker
      // column (checklist_synced_at) is deliberately absent, so writing it logs
      // nothing.
      const changed = (cols: string[]) => cols.map((c) => `old.${c} IS NOT new.${c}`).join(" OR ");
      const TASK_SYNCED = [
        "task_id", "list_id", "status", "title", "body_plain", "created_at", "due_at",
        "completed_at", "modified_at", "start_at", "reminder_at", "is_reminder_on",
        "importance", "has_checklist", "has_attachments", "categories_json",
        "recurrence_json", "committed_day", "committed_order", "order_datetime", "postponed_day",
      ];
      const LIST_SYNCED = ["display_name", "wellknown", "is_owner", "is_shared"];
      const STEP_SYNCED = ["task_id", "display_name", "is_checked", "created_at", "checked_at"];

      // One trigger per event, minting the sid and logging in order (SQLite
      // doesn't order separate triggers on the same event).
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS lists_sync_ai AFTER INSERT ON lists BEGIN
          ${mint("list", "new.list_id")}
          ${logList("new.list_id", 0)}
        END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS lists_sync_au AFTER UPDATE ON lists
          WHEN ${changed(LIST_SYNCED)} BEGIN
          ${logList("new.list_id", 0)}
        END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS lists_sync_ad AFTER DELETE ON lists BEGIN
          ${logList("old.list_id", 1)}
        END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS tasks_sync_ai AFTER INSERT ON tasks BEGIN
          ${mint("task", "new.task_id")}
          ${logTask("new.task_id", "new.list_id", 0)}
        END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS tasks_sync_au AFTER UPDATE ON tasks
          WHEN ${changed(TASK_SYNCED)} BEGIN
          ${logTask("new.task_id", "new.list_id", 0)}
        END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS tasks_sync_ad AFTER DELETE ON tasks BEGIN
          ${logTask("old.task_id", "old.list_id", 1)}
        END
      `);
      // A step change bumps its task's row, but only while the task exists: a
      // task delete cascades to its steps, and that must not revive the task.
      const bumpTask = (ref: "new" | "old") => {
        const live = `(SELECT m.sid FROM entity_map m JOIN tasks t ON t.task_id = m.graph_id
            WHERE m.kind = 'task' AND m.graph_id = ${ref}.task_id)`;
        return writeLog("task", live, 0, listSid(`(SELECT list_id FROM tasks WHERE task_id = ${ref}.task_id)`));
      };
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS steps_sync_ai AFTER INSERT ON checklist_items BEGIN
          ${mint("step", "new.item_id")}
          ${bumpTask("new")}
        END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS steps_sync_au AFTER UPDATE ON checklist_items
          WHEN ${changed(STEP_SYNCED)} BEGIN
          ${bumpTask("new")}
        END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS steps_sync_ad AFTER DELETE ON checklist_items BEGIN
          ${bumpTask("old")}
        END
      `);

      // Existing rows (a deployment upgrading in place): give every list, task
      // and step a sid and log every list and task once, lists first.
      sql.exec(`INSERT OR IGNORE INTO entity_map (kind, sid, graph_id, created_ms)
        SELECT 'list', ${SID}, list_id, ${NOW} FROM lists`);
      sql.exec(`INSERT OR IGNORE INTO entity_map (kind, sid, graph_id, created_ms)
        SELECT 'task', ${SID}, task_id, ${NOW} FROM tasks`);
      sql.exec(`INSERT OR IGNORE INTO entity_map (kind, sid, graph_id, created_ms)
        SELECT 'step', ${SID}, item_id, ${NOW} FROM checklist_items`);
      sql.exec(`INSERT OR IGNORE INTO sync_log (kind, sid, deleted, list_sid, at_ms)
        SELECT 'list', m.sid, 0, m.sid, ${NOW} FROM lists l
        JOIN entity_map m ON m.kind = 'list' AND m.graph_id = l.list_id`);
      sql.exec(`INSERT OR IGNORE INTO sync_log (kind, sid, deleted, list_sid, at_ms)
        SELECT 'task', m.sid, 0, ${listSid("t.list_id")}, ${NOW} FROM tasks t
        JOIN entity_map m ON m.kind = 'task' AND m.graph_id = t.task_id`);
    },
  },
  {
    version: 6,
    apply: (sql) => {
      // docs/SYNC-API.md section 3.3: a resync or an expired delta token
      // re-baselines without emptying the list first. sync_state.sweep_gen marks
      // a baseline in progress; every row the baseline (or a write-through during
      // it) touches is stamped with that generation, and rows left unstamped are
      // deleted when the baseline completes. baseline_gen isn't in v5's trigger
      // column lists, so stamping it logs nothing.
      const addColumn = (table: string, column: string) => {
        const cols = sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray();
        if (!cols.some((c) => c.name === column)) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} INTEGER`);
      };
      addColumn("tasks", "baseline_gen");
      addColumn("lists", "baseline_gen");
      addColumn("sync_state", "sweep_gen");
    },
  },
  {
    version: 7,
    apply: (sql) => {
      // docs/SYNC-API.md section 1: keep the task body as Graph stores it
      // (body_plain is stripped of HTML for search). Both columns join
      // TASK_COLUMNS, so the delta UPSERT fills them.
      const cols = sql.exec<{ name: string }>("PRAGMA table_info(tasks)").toArray().map((c) => c.name);
      if (!cols.includes("body_content")) sql.exec("ALTER TABLE tasks ADD COLUMN body_content TEXT");
      if (!cols.includes("body_type")) sql.exec("ALTER TABLE tasks ADD COLUMN body_type TEXT");

      // v5's update trigger lists its columns; add the body so a body edit is
      // logged. Same statement shape as v5 (delete the entity's log row, insert
      // a new one); see the note there on why no OR REPLACE.
      const NOW = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
      const sid = "(SELECT sid FROM entity_map WHERE kind = 'task' AND graph_id = new.task_id)";
      const listSid = "(SELECT sid FROM entity_map WHERE kind = 'list' AND graph_id = new.list_id)";
      const SYNCED = [
        "task_id", "list_id", "status", "title", "body_plain", "body_content", "body_type",
        "created_at", "due_at", "completed_at", "modified_at", "start_at", "reminder_at",
        "is_reminder_on", "importance", "has_checklist", "has_attachments", "categories_json",
        "recurrence_json", "committed_day", "committed_order", "order_datetime", "postponed_day",
      ];
      sql.exec("DROP TRIGGER IF EXISTS tasks_sync_au");
      sql.exec(`
        CREATE TRIGGER tasks_sync_au AFTER UPDATE ON tasks
          WHEN ${SYNCED.map((c) => `old.${c} IS NOT new.${c}`).join(" OR ")} BEGIN
          DELETE FROM sync_log WHERE kind = 'task' AND sid = ${sid};
          INSERT INTO sync_log (kind, sid, deleted, list_sid, at_ms)
            SELECT 'task', ${sid}, 0, ${listSid}, ${NOW} WHERE ${sid} IS NOT NULL;
        END
      `);

      // Existing rows have no body yet: re-baseline every synced list with mark
      // and sweep (migration v6) so delta re-delivers each task with its body.
      // Rows stay served throughout; bootstrap starts the cycle.
      sql.exec(
        `UPDATE sync_state SET delta_link = NULL, next_link = NULL, status = 'baseline',
           sweep_gen = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
         WHERE resource LIKE 'tasks:%' AND delta_link IS NOT NULL`,
      );
    },
  },
  {
    version: 8,
    apply: (sql) => {
      // docs/SYNC-API.md section 1.1: linked resources and attachment details
      // in the server's copy, filled by the per-task sub-resource scan. Bytes
      // stay in Graph; only metadata is kept.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS linked_resources (
          link_id          TEXT PRIMARY KEY,
          task_id          TEXT NOT NULL,
          list_id          TEXT NOT NULL,
          web_url          TEXT,
          display_name     TEXT,
          application_name TEXT,
          external_id      TEXT
        )
      `);
      sql.exec("CREATE INDEX IF NOT EXISTS linked_resources_task ON linked_resources(task_id)");
      sql.exec(`
        CREATE TABLE IF NOT EXISTS attachments (
          attachment_id TEXT PRIMARY KEY,
          task_id       TEXT NOT NULL,
          list_id       TEXT NOT NULL,
          name          TEXT,
          size          INTEGER,
          content_type  TEXT,
          kind          TEXT,
          modified_at   INTEGER
        )
      `);
      sql.exec("CREATE INDEX IF NOT EXISTS attachments_task ON attachments(task_id)");

      // Same trigger shape as v5's steps: mint a sid, and bump the parent
      // task's log row while the task exists (the task is the unit of sync).
      const NOW = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
      const bump = (ref: "new" | "old") => {
        const live = `(SELECT m.sid FROM entity_map m JOIN tasks t ON t.task_id = m.graph_id
            WHERE m.kind = 'task' AND m.graph_id = ${ref}.task_id)`;
        const listSid = `(SELECT sid FROM entity_map WHERE kind = 'list' AND graph_id =
            (SELECT list_id FROM tasks WHERE task_id = ${ref}.task_id))`;
        return `
          DELETE FROM sync_log WHERE kind = 'task' AND sid = ${live};
          INSERT INTO sync_log (kind, sid, deleted, list_sid, at_ms)
            SELECT 'task', ${live}, 0, ${listSid}, ${NOW} WHERE ${live} IS NOT NULL;`;
      };
      const mint = (kind: string, col: string) => `
          INSERT INTO entity_map (kind, sid, graph_id, created_ms)
            SELECT '${kind}', lower(hex(randomblob(16))), ${col}, ${NOW}
            WHERE NOT EXISTS (SELECT 1 FROM entity_map WHERE kind = '${kind}' AND graph_id = ${col});`;
      const tables = [
        { table: "linked_resources", kind: "link", key: "link_id", prefix: "links",
          cols: ["task_id", "web_url", "display_name", "application_name", "external_id"] },
        { table: "attachments", kind: "attachment", key: "attachment_id", prefix: "attachments",
          cols: ["task_id", "name", "size", "content_type", "kind", "modified_at"] },
      ];
      for (const t of tables) {
        sql.exec(`CREATE TRIGGER IF NOT EXISTS ${t.prefix}_sync_ai AFTER INSERT ON ${t.table} BEGIN
          ${mint(t.kind, `new.${t.key}`)}
          ${bump("new")}
        END`);
        sql.exec(`CREATE TRIGGER IF NOT EXISTS ${t.prefix}_sync_au AFTER UPDATE ON ${t.table}
          WHEN ${t.cols.map((c) => `old.${c} IS NOT new.${c}`).join(" OR ")} BEGIN
          ${bump("new")}
        END`);
        sql.exec(`CREATE TRIGGER IF NOT EXISTS ${t.prefix}_sync_ad AFTER DELETE ON ${t.table} BEGIN
          ${bump("old")}
        END`);
      }
      // Every task needs its links and attachments fetched once: clear the
      // sub-resource marker (checklist_synced_at) so the scan revisits them.
      sql.exec("UPDATE tasks SET checklist_synced_at = NULL");
    },
  },
  {
    version: 9,
    apply: (sql) => {
      // docs/SYNC-API.md section 1.1: step (checklist item) manual order, read
      // from Substrate by the sub-resource scan. Null until a step is dragged.
      const cols = sql.exec<{ name: string }>("PRAGMA table_info(checklist_items)").toArray().map((c) => c.name);
      if (!cols.includes("order_datetime")) sql.exec("ALTER TABLE checklist_items ADD COLUMN order_datetime TEXT");
      // Re-create v5's step update trigger with the new column, so a reorder is
      // logged on the parent task. Same statement shape as v5.
      const NOW = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
      const live = `(SELECT m.sid FROM entity_map m JOIN tasks t ON t.task_id = m.graph_id
          WHERE m.kind = 'task' AND m.graph_id = new.task_id)`;
      const listSid = `(SELECT sid FROM entity_map WHERE kind = 'list' AND graph_id =
          (SELECT list_id FROM tasks WHERE task_id = new.task_id))`;
      const STEP_SYNCED = ["task_id", "display_name", "is_checked", "created_at", "checked_at", "order_datetime"];
      sql.exec("DROP TRIGGER IF EXISTS steps_sync_au");
      sql.exec(`CREATE TRIGGER steps_sync_au AFTER UPDATE ON checklist_items
        WHEN ${STEP_SYNCED.map((c) => `old.${c} IS NOT new.${c}`).join(" OR ")} BEGIN
        DELETE FROM sync_log WHERE kind = 'task' AND sid = ${live};
        INSERT INTO sync_log (kind, sid, deleted, list_sid, at_ms)
          SELECT 'task', ${live}, 0, ${listSid}, ${NOW} WHERE ${live} IS NOT NULL;
      END`);
    },
  },
  {
    version: 10,
    apply: (sql) => {
      // Which sids the app chose (reserveSid / adoptSid). adoptSid never
      // retires one, and the ambiguous-create recovery never adopts an entity
      // that carries one: it belongs to another mutation (section 5.4). Rows
      // from before this migration count as minted.
      const cols = sql.exec<{ name: string }>("PRAGMA table_info(entity_map)").toArray().map((c) => c.name);
      if (!cols.includes("app_owned")) sql.exec("ALTER TABLE entity_map ADD COLUMN app_owned INTEGER NOT NULL DEFAULT 0");

      // v7's update trigger, plus the sub-resource marker becoming known or
      // unknown: subresources_complete in the feed flips then, and without a
      // log row a client would keep the old value (docs/SYNC-API.md 4.2).
      // Same statement shape as v5/v7.
      const NOW = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
      const sid = "(SELECT sid FROM entity_map WHERE kind = 'task' AND graph_id = new.task_id)";
      const listSid = "(SELECT sid FROM entity_map WHERE kind = 'list' AND graph_id = new.list_id)";
      const SYNCED = [
        "task_id", "list_id", "status", "title", "body_plain", "body_content", "body_type",
        "created_at", "due_at", "completed_at", "modified_at", "start_at", "reminder_at",
        "is_reminder_on", "importance", "has_checklist", "has_attachments", "categories_json",
        "recurrence_json", "committed_day", "committed_order", "order_datetime", "postponed_day",
      ];
      const when = [
        ...SYNCED.map((c) => `old.${c} IS NOT new.${c}`),
        "(old.checklist_synced_at IS NULL) IS NOT (new.checklist_synced_at IS NULL)",
      ].join(" OR ");
      sql.exec("DROP TRIGGER IF EXISTS tasks_sync_au");
      sql.exec(`
        CREATE TRIGGER tasks_sync_au AFTER UPDATE ON tasks
          WHEN ${when} BEGIN
          DELETE FROM sync_log WHERE kind = 'task' AND sid = ${sid};
          INSERT INTO sync_log (kind, sid, deleted, list_sid, at_ms)
            SELECT 'task', ${sid}, 0, ${listSid}, ${NOW} WHERE ${sid} IS NOT NULL;
        END
      `);
    },
  },
  {
    version: 11,
    apply: (sql) => {
      // docs/SYNC-API.md section 1.2: each list's sync setting (todo |
      // reference | excluded), copied from config:lists by the sync cycle and
      // by refreshListSync, so the change feed reads it from SQL. NULL until
      // the first cycle after this migration, and served as todo.
      const cols = sql.exec<{ name: string }>("PRAGMA table_info(lists)").toArray().map((c) => c.name);
      if (!cols.includes("sync")) sql.exec("ALTER TABLE lists ADD COLUMN sync TEXT");
      // v5's list update trigger, plus the new column: a changed setting logs
      // the list again, so clients get the new value, or drop an excluded list.
      // Same statement shape as v5.
      const NOW = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
      const sid = "(SELECT sid FROM entity_map WHERE kind = 'list' AND graph_id = new.list_id)";
      const SYNCED = ["display_name", "wellknown", "is_owner", "is_shared", "sync"];
      sql.exec("DROP TRIGGER IF EXISTS lists_sync_au");
      sql.exec(`
        CREATE TRIGGER lists_sync_au AFTER UPDATE ON lists
          WHEN ${SYNCED.map((c) => `old.${c} IS NOT new.${c}`).join(" OR ")} BEGIN
          DELETE FROM sync_log WHERE kind = 'list' AND sid = ${sid};
          INSERT INTO sync_log (kind, sid, deleted, list_sid, at_ms)
            SELECT 'list', ${sid}, 0, ${sid}, ${NOW} WHERE ${sid} IS NOT NULL;
        END
      `);
    },
  },
  {
    version: 12,
    apply: (sql) => {
      // docs/SYNC-API.md section 10.4: the To Do sidebar, mirrored read-only
      // from Substrate. Each list gets its group (the group's Substrate Id),
      // its sidebar position (OrderDateTime, a string as Substrate sends it)
      // and its theme (raw strings; the format isn't documented). All NULL
      // until the first Substrate read, and they stay NULL without Substrate.
      // appearance_synced_at is a marker, not data: NULL means "this list has
      // never been read from Substrate", which makes the next calm cycle read
      // the sidebar. It is not in the trigger's column list, so it logs nothing.
      const cols = sql.exec<{ name: string }>("PRAGMA table_info(lists)").toArray().map((c) => c.name);
      for (const [col, type] of [
        ["group_id", "TEXT"],
        ["order_datetime", "TEXT"],
        ["theme_color", "TEXT"],
        ["theme_background", "TEXT"],
        ["appearance_synced_at", "INTEGER"],
      ]) {
        if (!cols.includes(col)) sql.exec(`ALTER TABLE lists ADD COLUMN ${col} ${type}`);
      }
      sql.exec(`
        CREATE TABLE IF NOT EXISTS list_groups (
          group_id       TEXT PRIMARY KEY,
          name           TEXT,
          order_datetime TEXT
        )
      `);

      const NOW = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
      // v11's list update trigger, plus the appearance columns: a list moved
      // into a group, reordered or re-themed is logged again. Same statement
      // shape as v5.
      const listSid = "(SELECT sid FROM entity_map WHERE kind = 'list' AND graph_id = new.list_id)";
      const LIST_SYNCED = [
        "display_name", "wellknown", "is_owner", "is_shared", "sync",
        "group_id", "order_datetime", "theme_color", "theme_background",
      ];
      sql.exec("DROP TRIGGER IF EXISTS lists_sync_au");
      sql.exec(`
        CREATE TRIGGER lists_sync_au AFTER UPDATE ON lists
          WHEN ${LIST_SYNCED.map((c) => `old.${c} IS NOT new.${c}`).join(" OR ")} BEGIN
          DELETE FROM sync_log WHERE kind = 'list' AND sid = ${listSid};
          INSERT INTO sync_log (kind, sid, deleted, list_sid, at_ms)
            SELECT 'list', ${listSid}, 0, ${listSid}, ${NOW} WHERE ${listSid} IS NOT NULL;
        END
      `);

      // Groups are entities of their own in the change log (kind
      // 'list_group'), with a sid minted on insert and a deletion record on
      // delete. Same trigger shape as v5's lists; list_sid stays NULL because
      // a group belongs to no list.
      const groupSid = (ref: "new" | "old") =>
        `(SELECT sid FROM entity_map WHERE kind = 'list_group' AND graph_id = ${ref}.group_id)`;
      const logGroup = (ref: "new" | "old", deleted: 0 | 1) => `
          DELETE FROM sync_log WHERE kind = 'list_group' AND sid = ${groupSid(ref)};
          INSERT INTO sync_log (kind, sid, deleted, list_sid, at_ms)
            SELECT 'list_group', ${groupSid(ref)}, ${deleted}, NULL, ${NOW} WHERE ${groupSid(ref)} IS NOT NULL;`;
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS list_groups_sync_ai AFTER INSERT ON list_groups BEGIN
          INSERT INTO entity_map (kind, sid, graph_id, created_ms)
            SELECT 'list_group', lower(hex(randomblob(16))), new.group_id, ${NOW}
            WHERE NOT EXISTS (SELECT 1 FROM entity_map WHERE kind = 'list_group' AND graph_id = new.group_id);
          ${logGroup("new", 0)}
        END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS list_groups_sync_au AFTER UPDATE ON list_groups
          WHEN old.name IS NOT new.name OR old.order_datetime IS NOT new.order_datetime BEGIN
          ${logGroup("new", 0)}
        END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS list_groups_sync_ad AFTER DELETE ON list_groups BEGIN
          ${logGroup("old", 1)}
        END
      `);
    },
  },
  {
    version: 13,
    apply: (sql) => {
      // App-owned appearance (docs/SYNC-API.md section 4.8): theme images,
      // each list's image, and the smart lists' themes. To Do can't store any
      // of it, so this server is the only copy; the image bytes are in the
      // blob store under theme-images/<image_id>.
      //
      // theme_images: an image's id is derived from its bytes and is also its
      // sid (the insert trigger maps it to itself), so the id the app computes
      // offline is the id every device sees. unreferenced_since is the sweep's
      // marker (section 4.9), not data, and logs nothing.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS theme_images (
          image_id           TEXT PRIMARY KEY,
          content_type       TEXT NOT NULL,
          size               INTEGER NOT NULL,
          width              INTEGER NOT NULL,
          height             INTEGER NOT NULL,
          brightness         REAL,
          created_ms         INTEGER NOT NULL,
          unreferenced_since INTEGER
        )
      `);
      // list_images: a list's background image and how to show it
      // (image_style, JSON), keyed by the list's Graph ID (stable across
      // renames and moves). Either can be set alone; a row with neither is
      // deleted. A separate table, so no sync write to lists can drop it.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS list_images (
          list_id    TEXT PRIMARY KEY,
          image_id   TEXT,
          style_json TEXT
        )
      `);
      // app_settings: one row per smart list key, its theme as JSON.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS app_settings (
          key        TEXT PRIMARY KEY,
          value_json TEXT NOT NULL
        )
      `);

      const NOW = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
      const logImage = (ref: "new" | "old", deleted: 0 | 1) => `
          DELETE FROM sync_log WHERE kind = 'theme_image' AND sid = ${ref}.image_id;
          INSERT INTO sync_log (kind, sid, deleted, list_sid, at_ms)
            VALUES ('theme_image', ${ref}.image_id, ${deleted}, NULL, ${NOW});`;
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS theme_images_sync_ai AFTER INSERT ON theme_images BEGIN
          INSERT OR IGNORE INTO entity_map (kind, sid, graph_id, created_ms)
            VALUES ('theme_image', new.image_id, new.image_id, ${NOW});
          ${logImage("new", 0)}
        END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS theme_images_sync_au AFTER UPDATE ON theme_images
          WHEN old.width IS NOT new.width OR old.height IS NOT new.height OR old.brightness IS NOT new.brightness BEGIN
          ${logImage("new", 0)}
        END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS theme_images_sync_ad AFTER DELETE ON theme_images BEGIN
          ${logImage("old", 1)}
        END
      `);

      // A list's image is a field of the list: setting or clearing it logs
      // the list again, as v12's list trigger does for the theme.
      const listSid = (ref: "new" | "old") =>
        `(SELECT sid FROM entity_map WHERE kind = 'list' AND graph_id = ${ref}.list_id)`;
      const logList = (ref: "new" | "old") => `
          DELETE FROM sync_log WHERE kind = 'list' AND sid = ${listSid(ref)};
          INSERT INTO sync_log (kind, sid, deleted, list_sid, at_ms)
            SELECT 'list', ${listSid(ref)}, 0, ${listSid(ref)}, ${NOW}
             WHERE ${listSid(ref)} IS NOT NULL
               AND EXISTS (SELECT 1 FROM lists WHERE list_id = ${ref}.list_id);`;
      sql.exec(`CREATE TRIGGER IF NOT EXISTS list_images_sync_ai AFTER INSERT ON list_images BEGIN ${logList("new")} END`);
      sql.exec(`CREATE TRIGGER IF NOT EXISTS list_images_sync_au AFTER UPDATE ON list_images
          WHEN old.image_id IS NOT new.image_id OR old.style_json IS NOT new.style_json BEGIN ${logList("new")} END`);
      sql.exec(`CREATE TRIGGER IF NOT EXISTS list_images_sync_ad AFTER DELETE ON list_images BEGIN ${logList("old")} END`);
      // A deleted list takes its image setting with it.
      sql.exec(`CREATE TRIGGER IF NOT EXISTS lists_images_ad AFTER DELETE ON lists BEGIN
          DELETE FROM list_images WHERE list_id = old.list_id;
        END`);

      // The app_settings entity: one sid for the server's lifetime, minted
      // here, logged whenever any smart list's theme changes.
      seedAppSettings(sql);
      const settingsSid = "(SELECT sid FROM entity_map WHERE kind = 'app_settings')";
      const logSettings = `
          DELETE FROM sync_log WHERE kind = 'app_settings';
          INSERT INTO sync_log (kind, sid, deleted, list_sid, at_ms)
            SELECT 'app_settings', ${settingsSid}, 0, NULL, ${NOW} WHERE ${settingsSid} IS NOT NULL;`;
      sql.exec(`CREATE TRIGGER IF NOT EXISTS app_settings_sync_ai AFTER INSERT ON app_settings BEGIN ${logSettings} END`);
      sql.exec(`CREATE TRIGGER IF NOT EXISTS app_settings_sync_au AFTER UPDATE ON app_settings
          WHEN old.value_json IS NOT new.value_json BEGIN ${logSettings} END`);
      sql.exec(`CREATE TRIGGER IF NOT EXISTS app_settings_sync_ad AFTER DELETE ON app_settings BEGIN ${logSettings} END`);
    },
  },
  {
    version: 14,
    apply: (sql) => {
      // One form for every stored order value (util/order-format.ts, SYNC-API
      // 4.10). Rows written before it hold Substrate's seven digits, To Do's
      // whole seconds or toISOString's three, which sort wrong as text. Only a
      // value that changes is rewritten, and the change triggers log its row
      // (a step's logs its task), so devices get the new form on a normal
      // pull instead of a resync.
      for (const [table, key, col] of [
        ["tasks", "task_id", "order_datetime"],
        ["tasks", "task_id", "committed_order"],
        ["checklist_items", "item_id", "order_datetime"],
        ["lists", "list_id", "order_datetime"],
        ["list_groups", "group_id", "order_datetime"],
      ] as const) {
        const rows = sql
          .exec<{ k: string; v: string }>(`SELECT ${key} AS k, ${col} AS v FROM ${table} WHERE ${col} IS NOT NULL`)
          .toArray();
        for (const { k, v } of rows) {
          const n = normalizeOrder(v);
          if (n !== v) sql.exec(`UPDATE ${table} SET ${col} = ? WHERE ${key} = ?`, n, k);
        }
      }
    },
  },
  {
    version: 15,
    apply: (sql) => {
      // Adapters (packages/core/adapters). One credential per adapter, stored
      // as the SHA-256 of the token only; the lists each adapter may write
      // (created_by_adapter marks a list the adapter's own list.create made);
      // and each adapter's state as the settings screen shows it.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS adapter_credentials (
          adapter_id TEXT PRIMARY KEY,
          hash       TEXT NOT NULL,
          created_ms INTEGER NOT NULL
        )
      `);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS adapter_scopes (
          adapter_id         TEXT NOT NULL,
          list_sid           TEXT NOT NULL,
          created_by_adapter INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (adapter_id, list_sid)
        )
      `);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS adapter_state (
          adapter_id    TEXT PRIMARY KEY,
          state         TEXT NOT NULL,
          synced_fields TEXT NOT NULL DEFAULT '[]'
        )
      `);
      // A mutation id is bound to the op and sid it was first sent with, so a
      // replay of the id with another op, another sid or by another caller is
      // refused rather than answered with the stored result. Rows from before
      // have NULL here and are matched on principal alone.
      const cols = sql.exec<{ name: string }>("PRAGMA table_info(applied_mutations)").toArray().map((c) => c.name);
      for (const col of ["op", "sid"]) {
        if (!cols.includes(col)) sql.exec(`ALTER TABLE applied_mutations ADD COLUMN ${col} TEXT`);
      }
    },
  },
  {
    version: 16,
    apply: (sql) => {
      // Which adapter owns a task: the only authority (a link whose external_id
      // looks like a mark owns nothing). Keyed by the task's sid, so the row
      // follows the task through a move that changes its Graph ID. external_id
      // is the upstream id without the adapter's prefix. comments is the
      // adapter's comment list as JSON, already capped; comments_dropped counts
      // what the cap left out. prior_status is the task's status before the
      // adapter completed it, restored on reopen. A row stays when its task is
      // deleted: the sid is spent, and the deletion still belongs to the adapter.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS task_source (
          task_sid         TEXT PRIMARY KEY,
          adapter_id       TEXT NOT NULL,
          external_id      TEXT NOT NULL,
          comments         TEXT NOT NULL DEFAULT '[]',
          comments_dropped INTEGER NOT NULL DEFAULT 0,
          prior_status     TEXT,
          UNIQUE (adapter_id, external_id)
        )
      `);
      // The adapter a logged change belongs to, for the adapter's feed.
      const cols = sql.exec<{ name: string }>("PRAGMA table_info(sync_log)").toArray().map((c) => c.name);
      if (!cols.includes("adapter_id")) sql.exec("ALTER TABLE sync_log ADD COLUMN adapter_id TEXT");
    },
  },
  {
    version: 17,
    apply: (sql) => {
      // Every task's log row names the adapter that owns the task when it is
      // logged, so a deletion still reaches the adapter's feed. One trigger
      // on the log covers every writer of it (the task triggers and the
      // explicit inserts alike).
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS sync_log_task_adapter AFTER INSERT ON sync_log
        WHEN new.kind = 'task'
        BEGIN
          UPDATE sync_log SET adapter_id = (SELECT adapter_id FROM task_source WHERE task_sid = new.sid)
           WHERE seq = new.seq;
        END
      `);
      // The Graph body came back with the comments separator somewhere the
      // server can't cut it (adapters/comments-body.ts); the description kept
      // is the last one read.
      const cols = sql.exec<{ name: string }>("PRAGMA table_info(task_source)").toArray().map((c) => c.name);
      if (!cols.includes("body_unreadable")) sql.exec("ALTER TABLE task_source ADD COLUMN body_unreadable INTEGER NOT NULL DEFAULT 0");
      // Bumped whenever an adapter's scope changes. Its feed cursors carry the
      // generation they were issued under; an older one answers 410.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS adapter_scope_gen (
          adapter_id TEXT PRIMARY KEY,
          gen        INTEGER NOT NULL
        )
      `);
    },
  },
  {
    version: 18,
    apply: (sql) => {
      // An enable in progress: when it began and the state it began from, so
      // one cut off before it finished or undid itself (a cancelled request,
      // a restart) can be told apart from a live one and started again
      // (IndexCore.beginAdapterEnable). NULL when no enable is in progress.
      const cols = sql.exec<{ name: string }>("PRAGMA table_info(adapter_state)").toArray().map((c) => c.name);
      if (!cols.includes("enable_started_ms")) sql.exec("ALTER TABLE adapter_state ADD COLUMN enable_started_ms INTEGER");
      if (!cols.includes("enable_prior_state")) sql.exec("ALTER TABLE adapter_state ADD COLUMN enable_prior_state TEXT");
    },
  },
  {
    version: 19,
    apply: (sql) => {
      // Consecutive failed sub-resource fetches per task: at
      // CHECKLIST_SCAN_MAX_FAILURES the scan stops retrying it and the
      // backfill counts it as failing (change-feed.ts backfillCounts). Not in
      // TASK_COLUMNS, so the delta UPSERT never writes it, and not in the
      // tasks_sync_au trigger's columns, so a failure logs nothing.
      const cols = sql.exec<{ name: string }>("PRAGMA table_info(tasks)").toArray().map((c) => c.name);
      if (!cols.includes("checklist_fail_count")) sql.exec("ALTER TABLE tasks ADD COLUMN checklist_fail_count INTEGER NOT NULL DEFAULT 0");
    },
  },
  {
    version: 20,
    apply: (sql) => {
      // The owner's latest settings save for an adapter: a counter the server
      // keeps (the adapter's own revision is never used to order anything), and
      // the lists that save named, which join the scope only once the adapter
      // confirms it (IndexCore.beginAdapterScopeUpdate). `confirmed` is 1 once
      // they have joined. No row means no save yet.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS adapter_scope_owner (
          adapter_id TEXT PRIMARY KEY,
          rev        INTEGER NOT NULL,
          pending    TEXT NOT NULL,
          confirmed  INTEGER NOT NULL DEFAULT 0
        )
      `);
    },
  },
  {
    version: 21,
    apply: (sql) => {
      // A change to a task's task_source row is a change to the task: its feed
      // record carries `source`. The same statement shape as the other task
      // triggers (delete the task's log row, insert a new one). sync_log's own
      // trigger (v17) stamps adapter_id from task_source, so after a delete the
      // log row names no adapter. Only a live task is logged; a deleted task
      // stays as logged. comments, prior_status and body_unreadable are not part of
      // the ownership change (comments log through setTaskSourceComments).
      const NOW = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
      const live = (r: string) => `(SELECT m.sid FROM entity_map m JOIN tasks t ON t.task_id = m.graph_id
          WHERE m.kind = 'task' AND m.sid = ${r}.task_sid)`;
      const listSid = (r: string) => `(SELECT sid FROM entity_map WHERE kind = 'list' AND graph_id =
          (SELECT t.list_id FROM entity_map m JOIN tasks t ON t.task_id = m.graph_id WHERE m.kind = 'task' AND m.sid = ${r}.task_sid))`;
      const log = (r: string) => `
        DELETE FROM sync_log WHERE kind = 'task' AND sid = ${live(r)};
        INSERT INTO sync_log (kind, sid, deleted, list_sid, at_ms)
          SELECT 'task', ${live(r)}, 0, ${listSid(r)}, ${NOW} WHERE ${live(r)} IS NOT NULL;`;
      sql.exec(`CREATE TRIGGER IF NOT EXISTS task_source_sync_ai AFTER INSERT ON task_source BEGIN ${log("new")} END`);
      sql.exec(`CREATE TRIGGER IF NOT EXISTS task_source_sync_ad AFTER DELETE ON task_source BEGIN ${log("old")} END`);
      sql.exec(`CREATE TRIGGER IF NOT EXISTS task_source_sync_au AFTER UPDATE OF adapter_id, external_id ON task_source
        WHEN old.adapter_id IS NOT new.adapter_id OR old.external_id IS NOT new.external_id BEGIN ${log("new")} END`);
    },
  },
  {
    version: 22,
    apply: (sql) => {
      // What an adapter reports is wrong while it stays in its state (a token
      // that expired or was refused, a budget too small): a short code the
      // apps show across the main window. NULL when nothing is.
      const cols = sql.exec<{ name: string }>("PRAGMA table_info(adapter_state)").toArray().map((c) => c.name);
      if (!cols.includes("problem")) sql.exec("ALTER TABLE adapter_state ADD COLUMN problem TEXT");
    },
  },
];

// Gives the server its app_settings entity (section 4.8): a sid, and a row in
// the change log so a full sync always carries it. Idempotent; resetIdentity
// calls it again after wiping entity_map and the log.
export function seedAppSettings(sql: SqlDb): void {
  const now = Date.now();
  sql.exec(
    `INSERT INTO entity_map (kind, sid, graph_id, created_ms)
       SELECT 'app_settings', lower(hex(randomblob(16))), 'app_settings', ?
        WHERE NOT EXISTS (SELECT 1 FROM entity_map WHERE kind = 'app_settings')`,
    now,
  );
  sql.exec(
    `INSERT OR IGNORE INTO sync_log (kind, sid, deleted, list_sid, at_ms)
       SELECT 'app_settings', sid, 0, NULL, ? FROM entity_map WHERE kind = 'app_settings'`,
    now,
  );
}

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

// Read the stored schema version, creating + seeding the schema_meta table on
// first use. PRAGMA user_version is unavailable here (see file header).
function currentVersion(sql: SqlDb): number {
  sql.exec(
    "CREATE TABLE IF NOT EXISTS schema_meta (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)",
  );
  sql.exec("INSERT OR IGNORE INTO schema_meta (id, version) VALUES (1, 0)");
  return sql
    .exec<{ version: number }>("SELECT version FROM schema_meta WHERE id = 1")
    .one().version;
}

// Returns the stored version before this call and the versions applied, so
// the caller can react (v4 on an existing database cleared sync state and
// needs the next sync cycle started). `upTo` stops at that version; tests use
// it to build an older database.
export function applyMigrations(sql: SqlDb, upTo = LATEST_SCHEMA_VERSION): { from: number; applied: number[] } {
  const cur = currentVersion(sql);
  const applied: number[] = [];
  for (const m of MIGRATIONS) {
    if (cur >= m.version || m.version > upTo) continue;
    m.apply(sql);
    sql.exec("UPDATE schema_meta SET version = ? WHERE id = 1", m.version);
    applied.push(m.version);
  }
  return { from: cur, applied };
}
