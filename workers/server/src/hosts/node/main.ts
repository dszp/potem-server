import { retryPendingForgets } from "@potem/core/api/adapters";
import { serve } from "@hono/node-server";
import { log } from "@potem/core/log";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { startAdapterHost } from "./adapter-host";
import { dailyBlobSweep } from "./blob-sweep";
import { dailyDatabaseBackup, prepareBackupDir } from "./db-backup";
import { fsBlobStore } from "./fs-blobs";
import { openDatabase } from "./sqlite-db";
import { checkAdapterSealKey, prepareNodeEnv, InvalidConfigError, MissingConfigError, parsePublicOrigin } from "./env";
import { createHandler, startScheduler } from "./http";
import { acquireInstanceLock, type InstanceLock } from "./single-instance";
import { sweepKv } from "./sqlite-kv";
import { upgradeHeaders } from "./ws-push";
import { installProcessHandlers, withTimeout } from "./lifecycle";

// Node entry point. Configuration comes from process.env under the same names
// the Worker uses, plus MSTODO_DB (SQLite file), BACKUP_KEEP and BACKUP_DIR (the
// daily database copies, db-backup.ts), BLOB_DIR, PORT and HOST. SERVICE_BASE_URL
// is required: it is this deployment's public origin (https, or http on
// localhost for dev), and every request is served as if addressed to it. Only
// key names are ever logged, never values.

// Files this process creates are owner-only. The database holds the plaintext
// task cache and OAuth grant records, and SQLite gives its -wal and -shm files
// the main file's mode. Set before the database is opened.
process.umask(0o077);

const dbPath = process.env.MSTODO_DB ?? "/data/mstodo.sqlite";
// Attachment bytes and theme images (docs/SYNC-API.md section 4.9): one
// directory beside the database unless BLOB_DIR names another, created 0700
// now so a bad path stops the start; the umask above keeps its files 0600.
const blobDir = process.env.BLOB_DIR || join(dirname(dbPath), "blobs");
// Daily copies of the database (db-backup.ts): BACKUP_DIR, or a directory
// beside the database. Checked at startup when backups are on, created 0700.
const backupDir = process.env.BACKUP_DIR || join(dirname(dbPath), "backups");
mkdirSync(blobDir, { recursive: true, mode: 0o700 });
chmodSync(blobDir, 0o700); // an existing directory is tightened too
const port = Number(process.env.PORT ?? 8787);
// Loopback by default, so a bare-metal start is not reachable from the network
// until HOST says so. The container image sets HOST=0.0.0.0, and Compose still
// publishes the port on 127.0.0.1 only.
const hostname = process.env.HOST || "127.0.0.1";
// Shutdown budget, at most 29 s, under Compose's 40 s stop_grace_period: the
// adapter's tick 5 s, in-flight requests 10 s, a running sync alarm 10 s,
// deferred webhook work 4 s.
const ADAPTER_STOP_TIMEOUT_MS = 5_000;
const SERVER_CLOSE_TIMEOUT_MS = 10_000;
const SCHEDULER_STOP_TIMEOUT_MS = 10_000;
const DRAIN_TIMEOUT_MS = 4_000;

function configError(e: unknown): never {
  if (e instanceof MissingConfigError) log.error("config_missing", { missing: e.missing });
  else if (e instanceof InvalidConfigError) log.error("config_invalid", { key: e.key, reason: e.reason });
  else throw e;
  process.exit(1);
}

let publicOrigin: string;
try {
  // Checked before the database is opened, so a bad config touches nothing.
  publicOrigin = parsePublicOrigin(process.env.SERVICE_BASE_URL);
  checkAdapterSealKey(process.env);
} catch (e) {
  configError(e);
}
const db = openDatabase(dbPath);
// Claimed before anything else touches the database: a second process on the
// same file would run its own token refreshes and sync loop alongside ours.
let lock: InstanceLock;
try {
  lock = acquireInstanceLock(db, undefined, () => {
    log.error("instance_lock_lost", { db: dbPath });
    process.exit(1);
  });
} catch (e) {
  log.error("instance_lock_refused", { db: dbPath, error: e instanceof Error ? e.message : String(e) });
  db.close();
  process.exit(1);
}
// From here on every exit path releases the lock (see lifecycle.ts).
installProcessHandlers(lock);
let built: Awaited<ReturnType<typeof prepareNodeEnv>>;
try {
  built = await prepareNodeEnv(db, process.env, fsBlobStore(blobDir));
} catch (e) {
  lock.release();
  db.close();
  configError(e);
}
const { env, core, state, push, backupKeep, registerAdapter } = built;

sweepKv(db);
const sweepBlobsDaily = dailyBlobSweep({ blobs: env.BLOBS, index: env.ownerIndex(), state });
if (backupKeep > 0) {
  // A bad path stops the start, as BLOB_DIR's does, rather than failing a
  // day later where nobody is looking.
  try {
    prepareBackupDir(backupDir);
  } catch (e) {
    configError(new InvalidConfigError("BACKUP_DIR", e instanceof Error ? e.message : String(e)));
  }
}
const backupDaily = dailyDatabaseBackup({ db, dbPath, dir: backupDir, keep: backupKeep, state });
if (backupKeep > 0) log.info("db_backup_on", { dir: backupDir, keep: backupKeep });
// The adapter database's own daily copy, set once the adapter host runs.
let backupAdapterDaily: () => Promise<void> = async () => {};
const scheduler = startScheduler(core, state, {
  maintenance: async () => {
    sweepKv(db);
    await backupDaily();
    await backupAdapterDaily();
    await sweepBlobsDaily();
    // A forget the adapter hasn't confirmed (an identity change) is retried here.
    await retryPendingForgets(env);
  },
});
const handler = createHandler(env, { publicOrigin });
// The Ninety adapter, when ADAPTERS names it: in this process, its own file
// (ADAPTER_DB), its own 60 s timer (adapter-host.ts).
let adapterHost: ReturnType<typeof startAdapterHost>;
try {
  adapterHost = startAdapterHost({ vars: process.env, serverDbPath: dbPath, adapterApi: handler.adapterApi, register: registerAdapter });
} catch (e) {
  // A bad key or a file that can't be opened stops the start, like BLOB_DIR's;
  // startAdapterHost names the variable.
  scheduler.stop().catch(() => undefined);
  lock.release();
  db.close();
  configError(e);
}
if (adapterHost && backupKeep > 0) {
  backupAdapterDaily = dailyDatabaseBackup({
    db: adapterHost.db,
    dbPath: adapterHost.dbPath,
    dir: backupDir,
    keep: backupKeep,
    state,
    stateKey: "backup:adapter_last_ms",
  });
}
const server = serve({ fetch: handler.fetch, port, hostname });
// Push sockets at /api/v1/sync/socket (docs/SYNC-API.md section 7.3).
push.attach(server as unknown as import("node:http").Server, {
  authorize: (req) => handler.authorizeSocket(upgradeHeaders(req.headers)),
  cursor: () => core.syncCursor(),
});
// A failed listen (EADDRINUSE, EACCES) is fatal; exiting runs the lock release.
server.once("error", (e) => {
  log.error("listen_failed", { host: hostname, port, error: e.message });
  process.exit(1);
});
server.once("listening", () => log.info("listening", { host: hostname, port, db: dbPath, public_origin: publicOrigin }));

// Resolves when the server has closed (in-flight requests done) or after the
// timeout, whichever is first, so a hung connection cannot block shutdown.
function closeServer(): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      log.warn("shutdown_server_close_timeout", { timeout_ms: SERVER_CLOSE_TIMEOUT_MS });
      resolve();
    }, SERVER_CLOSE_TIMEOUT_MS);
    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

// Stop taking requests, let in-flight and deferred work finish, then close the
// database so the WAL is checkpointed.
async function shutdown(signal: string) {
  log.info("shutdown", { signal });
  // The adapter is a client of this server: end its ticks first, so none is
  // calling a server that is closing. Its backup stops with them. Its database
  // stays open until the server has finished its in-flight requests, which
  // include the owner's settings and actions relayed to the adapter.
  backupAdapterDaily = async () => {};
  await withTimeout(adapterHost?.quiesce() ?? Promise.resolve(), ADAPTER_STOP_TIMEOUT_MS, () =>
    log.warn("shutdown_adapter_timeout", { timeout_ms: ADAPTER_STOP_TIMEOUT_MS }),
  );
  await closeServer();
  await withTimeout(scheduler.stop(), SCHEDULER_STOP_TIMEOUT_MS, () =>
    log.warn("shutdown_scheduler_timeout", { timeout_ms: SCHEDULER_STOP_TIMEOUT_MS }),
  );
  await withTimeout(handler.drain(), DRAIN_TIMEOUT_MS, () =>
    log.warn("shutdown_drain_timeout", { timeout_ms: DRAIN_TIMEOUT_MS }),
  );
  await adapterHost?.close();
  lock.release();
  db.close();
  process.exit(0);
}
process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.once("SIGINT", () => void shutdown("SIGINT"));
