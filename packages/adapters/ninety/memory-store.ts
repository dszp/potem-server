// An AdapterStore held in memory, for tests and as the reference the host
// stores are held to (store-contract.ts). Everything is kept as the JSON or
// sealed text a host would write to its tables, so reads return copies and
// `dump` shows exactly what was stored.

import { checkSealKey, openAtRest, sealAtRest } from "../at-rest";
import { StaleSettings, UnreadableSecret, type AdapterStore, type NinetySettings, type SecretName, type Snapshot } from "./ports";
import { DEFAULT_SETTINGS } from "./settings";

const ADAPTER_ID = "ninety";

export function createMemoryStore(o: { sealKey: string }): { store: AdapterStore; dump(): string; corrupt(n: SecretName): void } {
  checkSealKey(o.sealKey);
  let settings: { json: string; rev: number } | null = null;
  const secrets = new Map<SecretName, string>(); // sealed
  const snapshots = new Map<string, string>(); // JSON
  const meta = new Map<string, string>();

  const store: AdapterStore = {
    async getSettings() {
      if (!settings) return { settings: structuredClone(DEFAULT_SETTINGS) as NinetySettings, rev: 0 };
      return { settings: JSON.parse(settings.json) as NinetySettings, rev: settings.rev };
    },
    async putSettings(s, rev) {
      const current = settings?.rev ?? 0;
      if (rev !== current) throw new StaleSettings(current, rev);
      settings = { json: JSON.stringify(s), rev: current + 1 };
      return settings.rev;
    },
    async getSecret(n) {
      const sealed = secrets.get(n);
      if (sealed === undefined) return null;
      try {
        return await openAtRest(o.sealKey, ADAPTER_ID, n, sealed);
      } catch {
        throw new UnreadableSecret(n);
      }
    },
    async putSecret(n, v) {
      secrets.set(n, await sealAtRest(o.sealKey, ADAPTER_ID, n, v));
    },
    async deleteSecret(n) {
      secrets.delete(n);
    },
    async snapshot(id) {
      const j = snapshots.get(id);
      return j === undefined ? null : (JSON.parse(j) as Snapshot);
    },
    async putSnapshot(s) {
      snapshots.set(s.id, JSON.stringify(s));
    },
    async deleteSnapshot(id) {
      snapshots.delete(id);
    },
    async snapshots() {
      return [...snapshots.values()].map((j) => JSON.parse(j) as Snapshot);
    },
    async getMeta(k) {
      return meta.get(k) ?? null;
    },
    async putMeta(k, v) {
      meta.set(k, v);
    },
    async wipe() {
      settings = null;
      secrets.clear();
      snapshots.clear();
      meta.clear();
    },
  };

  const dump = () => JSON.stringify({ settings, secrets: [...secrets], snapshots: [...snapshots], meta: [...meta] });
  // For the contract: leaves a value that no seal key opens.
  const corrupt = (n: SecretName) => void secrets.set(n, "v1:AAAA");
  return { store, dump, corrupt };
}
