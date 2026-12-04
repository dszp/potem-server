import { log } from "@potem/core/log";
import type { StateStore } from "@potem/core/ports";
import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// The Node host's daily database backup (ROADMAP section 16). In standalone
// mode the database is the only copy of the tasks, so the host keeps dated
// copies of it beside the database by default. With Microsoft To Do the tasks
// live in To Do and the database is a cache, so the backup is off unless
// BACKUP_KEEP asks for it. A Cloudflare deployment needs none of this: Durable
// Object storage has its own 30-day point-in-time recovery.
//
// Like the blob sweep, the heartbeat calls this every 15 minutes and the last
// attempt's time, kept in the state store, limits it to once a day across
// restarts. An attempt counts when it starts, so a failing backup is retried
// an hour later, not every heartbeat.
//
// Attachment bytes (BLOB_DIR) are not copied: they are files already, and the
// operator backs them up with the backups directory. BACKUP_KEEP is read in
// env.ts (backupKeep), with the rest of the configuration.

const DAY_MS = 24 * 3_600_000;
const LAST = "backup:last_ms";
const RETRY_MS = 3_600_000;
// 2026-12-01T03:04:05.678Z -> 20261201T030405Z: sorts as text in time order.
const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/**
 * Creates `dir` (0700, tightening an existing one) and checks that a file can be
 * written in it, so a bad BACKUP_DIR stops the start instead of failing a day later.
 */
export function prepareBackupDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch (e) {
    // A directory the server can write but doesn't own (a shared mount) can't
    // be tightened; the write probe below decides whether it is usable.
    log.warn("backup_dir_mode_unchanged", { error: e instanceof Error ? e.message : String(e) });
  }
  const probe = join(dir, `.write-probe-${process.pid}`);
  writeFileSync(probe, "");
  rmSync(probe, { force: true });
}

export function dailyDatabaseBackup(deps: {
  db: DatabaseSync;
  /** The database file; its name, without the extension, starts each copy's name. */
  dbPath: string;
  dir: string;
  keep: number;
  state: StateStore;
  /** Where the last attempt's time is kept; each database copied needs its own. */
  stateKey?: string;
  now?: () => number;
}): () => Promise<void> {
  const prefix = basename(deps.dbPath, extname(deps.dbPath)).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Only files this backup wrote are ever removed: finished copies, and the
  // temporary file (with SQLite's journal beside it) a failed or killed copy
  // left behind.
  const ours = new RegExp(`^${prefix}-\\d{8}T\\d{6}Z\\.sqlite$`);
  const leftover = new RegExp(`^${prefix}-\\d{8}T\\d{6}Z\\.sqlite\\.tmp(?:-journal)?$`);
  const files = (re: RegExp) =>
    readdirSync(deps.dir, { withFileTypes: true }).filter((e) => e.isFile() && re.test(e.name)).map((e) => e.name);
  let running = false;
  return async () => {
    if (deps.keep === 0 || running) return;
    const now = (deps.now ?? Date.now)();
    const last = await deps.state.get<number>(deps.stateKey ?? LAST);
    // A clock set back (now < last) counts as due, or no copy is made until it catches up.
    if (last !== undefined && now >= last && now - last < DAY_MS) return;
    running = true;
    const tmp = join(deps.dir, `${basename(deps.dbPath, extname(deps.dbPath))}-${stamp(now)}.sqlite.tmp`);
    try {
      await deps.state.put(deps.stateKey ?? LAST, now);
      prepareBackupDir(deps.dir);
      for (const f of files(leftover)) rmSync(join(deps.dir, f), { force: true });
      // VACUUM INTO writes a consistent, compacted copy from one read
      // transaction; writers carry on in WAL. node:sqlite is synchronous, so
      // this holds the event loop for the copy, a moment for a task database.
      // The copy is written under a temporary name and renamed only once it is
      // complete, so a failed copy never takes a finished copy's name (and its
      // place in the count of copies kept).
      deps.db.prepare("VACUUM INTO ?").run(tmp);
      chmodSync(tmp, 0o600);
      prepareForRestore(tmp);
      const file = tmp.slice(0, -".tmp".length);
      renameSync(tmp, file);
      // Oldest name first; the copy just written always stays, even when a copy
      // made while the clock ran ahead sorts after it.
      const others = files(ours).filter((f) => f !== basename(file)).sort();
      const copies = [...others, basename(file)];
      const removed = others.slice(0, Math.max(0, copies.length - deps.keep));
      for (const f of removed) rmSync(join(deps.dir, f), { force: true });
      log.info("db_backup_done", { file: basename(file), kept: copies.length - removed.length, removed: removed.length });
    } catch (e) {
      for (const f of [tmp, `${tmp}-journal`]) {
        try {
          rmSync(f, { force: true });
        } catch {
          // The directory itself is what failed; there is nothing to clean.
        }
      }
      // Try again in an hour rather than tomorrow: a full disk or a bad mount
      // is often fixed soon after the failure is noticed.
      await deps.state.put(deps.stateKey ?? LAST, now - DAY_MS + RETRY_MS).catch(() => {});
      log.error("db_backup_failed", { error: e instanceof Error ? e.message : String(e) });
    } finally {
      running = false;
    }
  };
}

// A copy is made ready to be restored as it is. A new cursor epoch makes every
// client run a full sync against the restored database (docs/SYNC-API.md
// section 3.1): without it, a client whose cursor is still below the restored
// log's top would pull from a timeline that no longer exists and keep rows the
// server no longer has. The instance lock row is the running process's and
// means nothing in a copy.
function prepareForRestore(path: string): void {
  const copy = new DatabaseSync(path);
  try {
    const has = (table: string) =>
      copy.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
    if (has("sync_meta")) copy.exec("UPDATE sync_meta SET epoch = lower(hex(randomblob(8))) WHERE id = 1");
    if (has("instance_lock")) copy.exec("DELETE FROM instance_lock");
  } finally {
    copy.close();
  }
}
