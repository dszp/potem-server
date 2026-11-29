// Stored sync source checks (the source is decided once, then kept), run on both
// hosts' SQLite through IndexCore. `make` builds an IndexCore over the storage
// named by `key` with the given vars; calling it again with the same key
// re-creates the core over the same storage. Returns named facts.
import type { IndexCore } from "@potem/core/index/index-core";

// withTokens stores Microsoft tokens in the core's TODO_CACHE, so a sync that
// wrongly runs would have a reason to call Microsoft.
type Make = (key: string, vars: Record<string, string>, withTokens?: boolean) => Promise<IndexCore>;

export async function runSyncSourceChecks(make: Make): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};

  const dflt = await (await make("default", {})).syncSource();
  out["default is graph"] = dflt.stored === "graph" && dflt.mismatch === false;

  const standalone = await make("empty-standalone", { SYNC_SOURCE: "standalone" });
  const info = await standalone.syncInfo();
  out["empty index takes standalone"] =
    (await standalone.syncSource()).stored === "standalone" && info.capabilities.source === "standalone";

  const first = await make("populated", {});
  await first.syncSource();
  first.upsertList({ id: "L1", displayName: "Example" } as never);
  const populated = await make("populated", { SYNC_SOURCE: "standalone" });
  const p = await populated.syncSource();
  out["standalone env on a populated index stays graph and reports a mismatch"] =
    p.stored === "graph" && p.configured === "standalone" && p.mismatch === true;

  await (await make("flip", { SYNC_SOURCE: "standalone" })).syncSource();
  const flip = await (await make("flip", {})).syncSource();
  out["stored standalone never flips back"] = flip.stored === "standalone" && flip.configured === "graph" && flip.mismatch === true;

  // In the mismatched state the alarm must not reach Microsoft, even with tokens.
  const fetched: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    fetched.push(String(input));
    throw new Error("fetch must not be called");
  }) as typeof fetch;
  try {
    const mismatched = await make("flip", {}, true);
    await mismatched.alarm();
    await mismatched.ensureSyncing();
  } finally {
    globalThis.fetch = realFetch;
  }
  out["mismatch stops the alarm"] = fetched.length === 0;

  const bad = await (await make("invalid", { SYNC_SOURCE: "remote" })).syncSource();
  out["invalid value"] = bad.configured === null && bad.mismatch === true;

  return out;
}
