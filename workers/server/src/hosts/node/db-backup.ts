import { log } from "@potem/core/log";
import type { StateStore } from "@potem/core/ports";
import { chmodSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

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
// tomorrow, not every heartbeat.
//
// Attachment bytes (BLOB_DIR) are not copied: they are files already, and the
// operator backs them up with the backups directory. BACKUP_KEEP is read in
// env.ts (backupKeep), with the rest of the configuration.

const DAY_MS = 24 * 3_600_000;
const LAST = "backup:last_ms";
// 2026-12-01T03:04:05.678Z -> 20261201T030405Z: sorts as text in time order.
const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

export function dailyDatabaseBackup(deps: {
  db: DatabaseSync;
  /** The database file; its name, without the extension, starts each copy's name. */
  dbPath: string;
  dir: string;
  keep: number;
  state: StateStore;
  now?: () => number;
}): () => Promise<void> {
  const prefix = basename(deps.dbPath, extname(deps.dbPath));
  // Only files this backup wrote are ever removed.
  const ours = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-\\d{8}T\\d{6}Z\\.sqlite$`);
  let running = false;
  return async () => {
    if (deps.keep === 0 || running) return;
    const now = (deps.now ?? Date.now)();
    const last = await deps.state.get<number>(LAST);
    if (last !== undefined && now - last < DAY_MS) return;
    running = true;
    try {
      await deps.state.put(LAST, now);
      mkdirSync(deps.dir, { recursive: true, mode: 0o700 });
      chmodSync(deps.dir, 0o700);
      const file = join(deps.dir, `${prefix}-${stamp(now)}.sqlite`);
      // VACUUM INTO writes a consistent, compacted copy from one read
      // transaction; writers carry on in WAL. node:sqlite is synchronous, so
      // this holds the event loop for the copy, a moment for a task database.
      // It refuses to overwrite a file, so a second run in the same second fails
      // instead of clobbering a copy.
      deps.db.prepare("VACUUM INTO ?").run(file);
      const copies = readdirSync(deps.dir).filter((f) => ours.test(f)).sort();
      const removed = copies.slice(0, Math.max(0, copies.length - deps.keep));
      for (const f of removed) rmSync(join(deps.dir, f), { force: true });
      log.info("db_backup_done", { file: basename(file), kept: copies.length - removed.length, removed: removed.length });
    } catch (e) {
      log.error("db_backup_failed", { error: e instanceof Error ? e.message : String(e) });
    } finally {
      running = false;
    }
  };
}
