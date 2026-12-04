import { env, runInDurableObject } from "cloudflare:test";
import { storeContract } from "@potem/adapters/ninety/store-contract";
import type { AdapterStore } from "@potem/adapters/ninety/ports";
import { DoAdapterStore, type AdapterEnv } from "../src/state-do";

const e = env as unknown as AdapterEnv;

// The store's SQLite belongs to one object and can only be used from inside
// it, so each call the contract makes runs in the object (runInDurableObject).
// Nothing else is faked: the store is the one the object builds.
const METHODS = ["getSettings", "putSettings", "getSecret", "putSecret", "deleteSecret", "snapshot", "putSnapshot", "deleteSnapshot", "snapshots", "getMeta", "putMeta", "wipe"] as const;

storeContract("Durable Object", async () => {
  const stub = e.NINETY_STATE.get(e.NINETY_STATE.newUniqueId());
  const inside = <T>(fn: (s: DoAdapterStore) => T | Promise<T>): Promise<T> =>
    runInDurableObject(stub, (_i, state) => fn(new DoAdapterStore(state.storage.sql, e.ADAPTER_SEAL_KEY)));
  const store = Object.fromEntries(
    METHODS.map((m) => [m, (...args: unknown[]) => inside((s) => (s[m] as (...a: unknown[]) => unknown)(...args))]),
  ) as unknown as AdapterStore;
  // Everything in the tables, as text, for the contract's clear-text check.
  const dump = async () => {
    await inside(() => undefined); // makes the tables
    return runInDurableObject(stub, (_i, state) => {
      const out: Record<string, unknown[]> = {};
      for (const t of ["settings", "secrets", "snapshots", "meta"]) out[t] = state.storage.sql.exec(`SELECT * FROM ${t}`).toArray();
      return JSON.stringify(out);
    });
  };
  const corrupt = async (n: string) => {
    await inside(() => undefined);
    await runInDurableObject(stub, (_i, state) => void state.storage.sql.exec("UPDATE secrets SET sealed = ? WHERE name = ?", "v1:AAAA", n));
  };
  return { store, dump, corrupt };
});
