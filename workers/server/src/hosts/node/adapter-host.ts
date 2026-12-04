// The Ninety adapter inside the Node process. When ADAPTERS names `ninety`,
// the adapter runs here beside the server: its calls to Potem go straight to
// the adapter door (createHandler().adapterApi, an in-process call that no
// socket reaches), the server's settings relay reaches it through the
// in-process transport, and its own 60-second timer drives the sync tick (the
// 15-minute heartbeat is the server's, not this).
import type { BudgetLimits } from "@potem/adapters/ninety/budget";
import { parseAdapters, AdaptersConfigError } from "@potem/core/adapters/registry";
import { log as hostLog } from "@potem/core/log";
import type { NinetyClient } from "@potem/ninety/client";
import { createNinetyClient } from "@potem/ninety/client";
import { createNinetyAdapter, type NinetyAdapter } from "@potem/adapters/ninety/handler";
import { createPotemApi } from "@potem/adapters/ninety/potem-api";
import type { Logger } from "@potem/adapters/ninety/ports";
import { guardRelay } from "@potem/adapters/ninety/relay-guard";
import { basename, dirname, extname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { SealKeyError } from "@potem/adapters/at-rest";
import { InvalidConfigError } from "./env";
import { NodeAdapterStore, openAdapterDatabase } from "./adapter-store";
import type { AdapterRelay } from "./adapter-transport";

export const ADAPTER_ID = "ninety";
export const TICK_MS = 60_000;
// What one tick may spend (adapters/ninety/budget.ts); not limited by a platform here, only bounded.
export const NODE_BUDGET: BudgetLimits = { potem: 1000, ninety: 1000, reserve: 2 };

// Beside the server's database and named after it, so two servers in one
// directory don't share an adapter database.
export const adapterDbPath = (vars: Record<string, string | undefined>, serverDbPath: string) =>
  vars.ADAPTER_DB || join(dirname(serverDbPath), `${basename(serverDbPath, extname(serverDbPath))}-adapter-ninety.db`);

// Ids, counts and codes only (the Logger contract); never a message.
const log: Logger = (event, fields) => (/failed|error/.test(event) ? hostLog.warn(event, fields) : hostLog.info(event, fields));

export interface AdapterHostOptions {
  vars: Record<string, string | undefined>;
  // The server's database file; ADAPTER_DB defaults to a file beside it.
  serverDbPath: string;
  // The adapter door of createHandler: handleAdapterApi, in process.
  adapterApi: (req: Request) => Promise<Response>;
  register: (id: string, relay: AdapterRelay) => void;
  // Test seams.
  createAdapter?: typeof createNinetyAdapter;
  interval?: { set: typeof setInterval; clear: typeof clearInterval };
  now?: () => Date;
}

export interface AdapterHost {
  // The adapter's database and file, for the daily backup (db-backup.ts).
  db: DatabaseSync;
  dbPath: string;
  // Stops the timer and cuts off a tick in progress (its Ninety requests abort
  // and it makes no further call to the server), and waits for it to settle.
  // The database stays open: an owner's request still in flight needs it.
  quiesce(): Promise<void>;
  // Closes the adapter's database. After quiesce(), and after the server has
  // finished its in-flight requests.
  close(): Promise<void>;
  // quiesce(), then close().
  stop(): Promise<void>;
}

// null when ADAPTERS doesn't name the Ninety adapter.
export function startAdapterHost(o: AdapterHostOptions): AdapterHost | null {
  let entries;
  try {
    entries = parseAdapters(o.vars.ADAPTERS);
  } catch (e) {
    if (!(e instanceof AdaptersConfigError)) throw e;
    // The adapter paths answer the configuration error; nothing starts.
    return null;
  }
  const entry = entries.find((a) => a.id === ADAPTER_ID);
  if (!entry) return null;

  // main.ts has already checked the key (checkAdapterSealKey); a key refused
  // here is still named as ADAPTER_SEAL_KEY, and a file that can't be opened
  // as ADAPTER_DB.
  const sealKey = o.vars.ADAPTER_SEAL_KEY ?? "";
  const dbPath = adapterDbPath(o.vars, o.serverDbPath);
  let db: DatabaseSync;
  try {
    db = openAdapterDatabase(dbPath);
  } catch (e) {
    throw new InvalidConfigError("ADAPTER_DB", e instanceof Error ? e.message : String(e));
  }
  let store: NodeAdapterStore;
  try {
    store = new NodeAdapterStore(db, sealKey);
  } catch (e) {
    db.close();
    if (e instanceof SealKeyError) throw new InvalidConfigError("ADAPTER_SEAL_KEY", "at least 32 characters");
    throw new InvalidConfigError("ADAPTER_DB", e instanceof Error ? e.message : String(e));
  }
  // Aborted by stop(): every Ninety request ends and no call reaches the server.
  const stopping = new AbortController();
  const adapter: NinetyAdapter = (o.createAdapter ?? createNinetyAdapter)({
    store,
    potem: (credential) =>
      createPotemApi({
        send: (req) => (stopping.signal.aborted ? Promise.reject(new Error("adapter_stopped")) : o.adapterApi(req)),
        credential,
      }),
    // outbound.ts asks for the writing client; this host never sets allowWrites.
    ninety: (token, opts): NinetyClient =>
      createNinetyClient({
        token,
        fetch: (url, init) => fetch(url, init),
        allowWrites: opts?.allowWrites === true,
        ...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts?.beforeRequest ? { beforeRequest: opts.beforeRequest } : {}),
        signal: opts?.signal ? AbortSignal.any([opts.signal, stopping.signal]) : stopping.signal,
      }),
    now: o.now ?? (() => new Date()),
    log,
    // A process has no subrequest limit: a big import finishes in few ticks.
    budget: NODE_BUDGET,
    name: entry.name,
  });

  // The relay gets the Request as the server's relay made it, with the signal
  // the server aborts at its 10 s deadline (core/api/adapters.ts callAdapter),
  // so an action still waiting then never starts. A throw answers a fixed 500
  // and logs only the error's name.
  o.register(ADAPTER_ID, guardRelay((req) => adapter.relay(req), log));

  const set = o.interval?.set ?? setInterval;
  const clear = o.interval?.clear ?? clearInterval;
  let running: Promise<void> | null = null;
  const tick = () => {
    // A tick that hasn't finished (Ninety is slow) isn't stacked behind itself.
    if (running || stopping.signal.aborted) return;
    running = adapter
      .tick((o.now ?? (() => new Date()))())
      .catch((e: unknown) => log("tick_failed", { error: e instanceof Error ? e.name : "unknown" }))
      .finally(() => {
        running = null;
      });
  };
  const timer = set(tick, TICK_MS);
  // The timer alone never keeps the process alive.
  (timer as { unref?: () => void }).unref?.();
  log("adapter_started", { adapter: ADAPTER_ID, db: dbPath });

  let quiesced: Promise<void> | null = null;
  let closed = false;
  const quiesce = () =>
    (quiesced ??= (async () => {
      clear(timer);
      stopping.abort();
      await running;
    })());
  const close = async () => {
    if (closed) return;
    closed = true;
    db.close();
  };
  return {
    db,
    dbPath,
    quiesce,
    close,
    async stop() {
      await quiesce();
      await close();
    },
  };
}
