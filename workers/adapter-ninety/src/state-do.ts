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
import { checkSealKey, openAtRest, sealAtRest } from "@potem/adapters/at-rest";
import { createNinetyAdapter, type NinetyAdapter } from "@potem/adapters/ninety/handler";
import { ADAPTER } from "@potem/adapters/ninety/ids";
import { createPotemApi } from "@potem/adapters/ninety/potem-api";
import { StaleSettings, type AdapterStore, type Logger, type NinetySettings, type SecretName, type Snapshot } from "@potem/adapters/ninety/ports";
import { guardRelay } from "@potem/adapters/ninety/relay-guard";
import { DEFAULT_SETTINGS } from "@potem/adapters/ninety/settings";

export interface AdapterEnv {
  NINETY_STATE: DurableObjectNamespace<NinetyAdapterState>;
  // The server's AdapterApi entrypoint.
  SERVER: Fetcher;
  // Seals the Ninety token, the Potem credential and the private key at rest.
  ADAPTER_SEAL_KEY: string;
}

// Ids, counts and codes only (the Logger contract); never a message.
const log: Logger = (event, fields) => console.info(JSON.stringify({ event, ...fields }));

type Row = Record<string, SqlStorageValue>;

// The AdapterStore over a Durable Object's SQLite. Every method reads and
// writes synchronously before it awaits anything, so a settings save checks
// and moves the rev with no other request in between.
export class DoAdapterStore implements AdapterStore {
  readonly #sql: SqlStorage;
  readonly #sealKey: string;

  constructor(sql: SqlStorage, sealKey: string) {
    checkSealKey(sealKey);
    this.#sql = sql;
    this.#sealKey = sealKey;
    sql.exec("CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, rev INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS secrets (name TEXT PRIMARY KEY, sealed TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS snapshots (id TEXT PRIMARY KEY, json TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
  }

  async getSettings(): Promise<{ settings: NinetySettings; rev: number }> {
    const row = this.#sql.exec<Row>("SELECT json, rev FROM settings WHERE id = 1").toArray()[0];
    if (!row) return { settings: structuredClone(DEFAULT_SETTINGS), rev: 0 };
    return { settings: JSON.parse(row.json as string) as NinetySettings, rev: row.rev as number };
  }

  async putSettings(s: NinetySettings, rev: number): Promise<number> {
    const row = this.#sql.exec<Row>("SELECT rev FROM settings WHERE id = 1").toArray()[0];
    const current = (row?.rev as number | undefined) ?? 0;
    if (rev !== current) throw new StaleSettings(current, rev);
    this.#sql.exec("INSERT INTO settings (id, json, rev) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json, rev = excluded.rev", JSON.stringify(s), current + 1);
    return current + 1;
  }

  async getSecret(n: SecretName): Promise<string | null> {
    const row = this.#sql.exec<Row>("SELECT sealed FROM secrets WHERE name = ?", n).toArray()[0];
    return row ? openAtRest(this.#sealKey, ADAPTER, n, row.sealed as string) : null;
  }

  async putSecret(n: SecretName, v: string): Promise<void> {
    const sealed = await sealAtRest(this.#sealKey, ADAPTER, n, v);
    this.#sql.exec("INSERT INTO secrets (name, sealed) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET sealed = excluded.sealed", n, sealed);
  }

  async deleteSecret(n: SecretName): Promise<void> {
    this.#sql.exec("DELETE FROM secrets WHERE name = ?", n);
  }

  async snapshot(id: string): Promise<Snapshot | null> {
    const row = this.#sql.exec<Row>("SELECT json FROM snapshots WHERE id = ?", id).toArray()[0];
    return row ? (JSON.parse(row.json as string) as Snapshot) : null;
  }

  async putSnapshot(s: Snapshot): Promise<void> {
    this.#sql.exec("INSERT INTO snapshots (id, json) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json", s.id, JSON.stringify(s));
  }

  async deleteSnapshot(id: string): Promise<void> {
    this.#sql.exec("DELETE FROM snapshots WHERE id = ?", id);
  }

  async snapshots(): Promise<Snapshot[]> {
    return this.#sql.exec<Row>("SELECT json FROM snapshots").toArray().map((r) => JSON.parse(r.json as string) as Snapshot);
  }

  async getMeta(k: string): Promise<string | null> {
    const row = this.#sql.exec<Row>("SELECT v FROM meta WHERE k = ?", k).toArray()[0];
    return row ? (row.v as string) : null;
  }

  async putMeta(k: string, v: string): Promise<void> {
    this.#sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", k, v);
  }

  async wipe(): Promise<void> {
    for (const t of ["settings", "secrets", "snapshots", "meta"]) this.#sql.exec(`DELETE FROM ${t}`);
  }

  // Everything held in the tables, as text, for the store contract's
  // clear-text check.
  dump(): string {
    const out: Record<string, Row[]> = {};
    for (const t of ["settings", "secrets", "snapshots", "meta"]) out[t] = this.#sql.exec<Row>(`SELECT * FROM ${t}`).toArray();
    return JSON.stringify(out);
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
      ninety: (token, o): NinetyClient => createNinetyClient({ token, fetch: (url, init) => fetch(url, init), allowWrites: o?.allowWrites === true, ...(o?.timeoutMs ? { timeoutMs: o.timeoutMs } : {}) }),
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
