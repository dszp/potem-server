// The Ninety adapter's one Durable Object: its SQLite is the AdapterStore
// (settings, sealed secrets, snapshots, meta), and everything the adapter does
// runs inside this one instance, so the handler's promise chain is the only
// serialization a tick and an owner's action need. A Durable Object's input
// gate doesn't hold across an await on an outgoing call, so a request can
// arrive while a tick waits for Ninety; the chain in handler.ts is what makes
// it queue.
import { DurableObject } from "cloudflare:workers";
import type { NinetyClient } from "@potem/ninety/client";
import { createNinetyClient } from "@potem/ninety/client";
import { createNinetyAdapter, type NinetyAdapter } from "@potem/adapters/ninety/handler";
import { createPotemApi } from "@potem/adapters/ninety/potem-api";
import type { Logger } from "@potem/adapters/ninety/ports";
import { guardRelay } from "@potem/adapters/ninety/relay-guard";
import { SqlAdapterStore } from "@potem/adapters/ninety/sql-store";

export interface AdapterEnv {
  NINETY_STATE: DurableObjectNamespace<NinetyAdapterState>;
  // The server's AdapterApi entrypoint.
  SERVER: Fetcher;
  // Seals the Ninety token, the Potem credential and the private key at rest.
  ADAPTER_SEAL_KEY: string;
}

// Ids, counts and codes only (the Logger contract); never a message.
const log: Logger = (event, fields) => console.info(JSON.stringify({ event, ...fields }));

// The AdapterStore over a Durable Object's SQLite: the shared SQL and sealing
// (sql-store.ts) on the object's `sql.exec`.
export class DoAdapterStore extends SqlAdapterStore {
  constructor(sql: SqlStorage, sealKey: string) {
    super((query, ...params) => sql.exec<Record<string, SqlStorageValue>>(query, ...params).toArray(), sealKey);
  }
}

export class NinetyAdapterState extends DurableObject<AdapterEnv> {
  // Made on first use, so a missing or short ADAPTER_SEAL_KEY fails the
  // request that needs it (and is logged by name) rather than the object.
  #adapter: NinetyAdapter | null = null;

  #get(): NinetyAdapter {
    if (this.#adapter) return this.#adapter;
    const env = this.env;
    const store = new DoAdapterStore(this.ctx.storage.sql, env.ADAPTER_SEAL_KEY);
    this.#adapter = createNinetyAdapter({
      store,
      potem: (credential) => createPotemApi({ send: (req) => env.SERVER.fetch(req), credential }),
      // The host never sets allowWrites; outbound.ts asks for the writing client.
      ninety: (token, o): NinetyClient => createNinetyClient({ token, fetch: (url, init) => fetch(url, init), allowWrites: o?.allowWrites === true, ...(o?.timeoutMs ? { timeoutMs: o.timeoutMs } : {}), ...(o?.signal ? { signal: o.signal } : {}), ...(o?.beforeRequest ? { beforeRequest: o.beforeRequest } : {}) }),
      now: () => new Date(),
      log,
    });
    return this.#adapter;
  }

  // The owner's settings and actions, relayed by the NinetyRelay entrypoint.
  // The request's signal is the server's: handler.ts doesn't start an action
  // whose request was given up while it waited.
  override fetch(req: Request): Promise<Response> {
    return guardRelay((r) => this.#get().relay(r), log)(req);
  }

  // The cron's once-a-minute call (worker.ts). A failure is logged by name
  // only and the next tick tries again.
  async tick(now: Date): Promise<void> {
    try {
      await this.#get().tick(now);
    } catch (e) {
      log("tick_failed", { error: e instanceof Error ? e.name : "unknown" });
    }
  }
}
