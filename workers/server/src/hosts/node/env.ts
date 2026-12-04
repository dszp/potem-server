import type { DatabaseSync } from "node:sqlite";
import type { AppEnv, BlobStore, IndexBackend } from "@potem/core/ports";
import { IndexCore, announcing } from "@potem/core/index/index-core";
import { log } from "@potem/core/log";
import { SocketHub } from "./ws-push";
import { sqlDb, transactor } from "./sqlite-db";
import { sqliteKv, type OAuthKvStore } from "./sqlite-kv";
import { stateStore } from "./state-store";
import { inProcessAdapters } from "./adapter-transport";
import { AdaptersConfigError, parseAdapters } from "@potem/core/adapters/registry";
import { SealKeyError, checkSealKey } from "@potem/adapters/at-rest";

// The env the Node host hands core and the OAuth library. OAUTH_KV carries the
// extra Workers KV spellings the library calls (see OAuthKvStore).
export type NodeEnv = AppEnv & { OAUTH_KV: OAuthKvStore };

// The in-process IndexCore seen through the same surface core gets from the
// Durable Object stub on Cloudflare: every method returns a Promise (a few are
// synchronous in-process, so `.then()` on their raw result would throw), and
// the host lifecycle methods — alarm() is the scheduler's, bootstrap() runs
// once below — are not reachable through it, as they are not over DO RPC.
const NOT_ON_SURFACE = new Set<PropertyKey>(["alarm", "bootstrap", "constructor"]);

export function indexBackend(core: IndexCore): IndexBackend {
  return new Proxy({} as IndexBackend, {
    get(_target, key) {
      if (NOT_ON_SURFACE.has(key)) return undefined;
      const member: unknown = Reflect.get(core, key);
      if (typeof member !== "function") return undefined;
      return async (...args: unknown[]) => (member as (...a: unknown[]) => unknown).apply(core, args);
    },
  });
}

// Secrets core cannot run without. Checked here rather than in main.ts so no
// caller can build an env whose crypto keys derive from an empty secret or
// whose owner gate compares against nothing.
export const REQUIRED_VARS = ["MS_TENANT_ID", "MS_CLIENT_ID", "MS_CLIENT_SECRET", "OWNER_EMAIL"] as const;

export class MissingConfigError extends Error {
  constructor(readonly missing: string[]) {
    super(`Missing required configuration: ${missing.join(", ")}`);
  }
}

export class InvalidConfigError extends Error {
  constructor(
    readonly key: string,
    readonly reason: string,
  ) {
    super(`Invalid configuration ${key}: ${reason}`);
  }
}

// The public origin the OAuth front is served under (SERVICE_BASE_URL). It
// becomes the token audience, the Microsoft redirect_uri and the cookie
// context, so it comes from configuration only, never from a request's Host.
// https is required; plain http only for a loopback host during local dev.
// Origin only: OAuth and routing serve at the root, so a path would leave the
// upload, download and webhook links (built from SERVICE_BASE_URL as given)
// pointing at URLs this server does not answer. A trailing "/" is accepted.
export function parsePublicOrigin(raw: string | undefined, key = "SERVICE_BASE_URL"): string {
  if (!raw) throw new MissingConfigError([key]);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new InvalidConfigError(key, "not an absolute URL");
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new InvalidConfigError(key, "must be https (http is allowed only for localhost or 127.0.0.1)");
  }
  if (url.pathname !== "/" || url.search || url.hash || raw.includes("?") || raw.includes("#")) {
    throw new InvalidConfigError(key, "must be an origin only (no path, query or fragment)");
  }
  if (url.username || url.password) throw new InvalidConfigError(key, "must not contain credentials");
  return url.origin;
}

// Adapters are enabled by ADAPTERS naming at least one; each seals its secrets
// at rest under ADAPTER_SEAL_KEY, so the process refuses to start without a
// usable one. An ADAPTERS that doesn't parse enables none (the adapter paths
// answer the configuration error), so it needs no key. Names only, never the
// value. main.ts calls it with the other configuration checks, before the
// database is opened.
export function checkAdapterSealKey(vars: Record<string, string | undefined>): void {
  try {
    if (parseAdapters(vars.ADAPTERS).length === 0) return;
  } catch (e) {
    if (e instanceof AdaptersConfigError) return;
    throw e;
  }
  if (!vars.ADAPTER_SEAL_KEY) throw new MissingConfigError(["ADAPTER_SEAL_KEY"]);
  try {
    checkSealKey(vars.ADAPTER_SEAL_KEY);
  } catch (e) {
    if (!(e instanceof SealKeyError)) throw e;
    throw new InvalidConfigError("ADAPTER_SEAL_KEY", "at least 32 characters");
  }
}

// vars: process.env on a real start. Throws MissingConfigError (names only,
// never values) when a required secret is absent or empty. blobs: the blob
// store (main.ts passes the filesystem one); without it attachment bytes and
// theme images have nowhere to live.
export function buildNodeEnv(db: DatabaseSync, vars: Record<string, string | undefined>, blobs?: BlobStore) {
  const missing = REQUIRED_VARS.filter((k) => !vars[k]);
  if (missing.length) throw new MissingConfigError(missing);
  const state = stateStore(db);
  // Assigned below; IndexCore needs env, and env.ownerIndex needs the core.
  let backend: IndexBackend;
  // Adapters in this process register their settings relay (registerAdapter).
  const adapters = inProcessAdapters();
  const env: NodeEnv = {
    ...(vars as Partial<AppEnv>),
    TIMEZONE: vars.TIMEZONE || "UTC",
    MS_TENANT_ID: vars.MS_TENANT_ID!,
    MS_CLIENT_ID: vars.MS_CLIENT_ID!,
    MS_CLIENT_SECRET: vars.MS_CLIENT_SECRET!,
    OWNER_EMAIL: vars.OWNER_EMAIL!,
    TODO_CACHE: sqliteKv(db, "TODO_CACHE"),
    OAUTH_KV: sqliteKv(db, "OAUTH_KV"),
    ...(blobs ? { BLOBS: blobs } : {}),
    ownerIndex: () => backend,
    adapterTransport: adapters.transport,
  };
  // Push sockets (docs/SYNC-API.md section 7.3). The core is wrapped so every
  // call — RPC-style from core, and the scheduler's alarm — announces changes.
  const push = new SocketHub();
  const core = announcing(new IndexCore({ sql: sqlDb(db), transact: transactor(db), state, alarms: state, env, notifier: push }));
  backend = indexBackend(core);
  core.bootstrap();
  return { env, core, state, push, registerAdapter: adapters.register };
}

// buildNodeEnv plus the sync-source decision, which must be made before anything
// can write tokens or rows: a sign-in that lands first would make an empty
// SYNC_SOURCE=standalone index look populated and store "graph". The Durable Object
// constructor does the same inside blockConcurrencyWhile.
export async function prepareNodeEnv(db: DatabaseSync, vars: Record<string, string | undefined>, blobs?: BlobStore) {
  const built = buildNodeEnv(db, vars, blobs);
  const { stored } = await built.core.syncSource();
  // In standalone mode this server holds the only copy of the tasks. It keeps
  // daily copies of the database (db-backup.ts) unless BACKUP_KEEP is 0; then
  // it says, once per start where an operator reading the logs will see it,
  // that it makes no backup of its own.
  const keep = backupKeep(vars.BACKUP_KEEP, stored);
  if (stored === "standalone" && keep === 0) {
    log.warn("standalone_mode_no_backup", {
      message: "This server keeps the only copy of its tasks and does not back them up. Back up the database file and BLOB_DIR.",
    });
  }
  return { ...built, backupKeep: keep };
}

const DEFAULT_KEEP_STANDALONE = 7;
const MAX_KEEP = 365;

/** How many daily copies to keep: BACKUP_KEEP, else 7 in standalone mode and 0 (off) with Microsoft To Do. */
export function backupKeep(value: string | undefined, source: "graph" | "standalone"): number {
  if (value === undefined || value === "") return source === "standalone" ? DEFAULT_KEEP_STANDALONE : 0;
  if (!/^\d{1,3}$/.test(value) || Number(value) > MAX_KEEP) {
    throw new InvalidConfigError("BACKUP_KEEP", `a whole number from 0 to ${MAX_KEEP}`);
  }
  return Number(value);
}
