// Where the index's data comes from. "graph": Microsoft To Do is the source of
// truth and the index mirrors it. "standalone": the index is the source of truth.
// The source is decided once per index (IndexCore.syncSource) and then stored;
// SYNC_SOURCE only seeds an empty index, so a changed variable can never switch
// a populated one.
export type SyncSource = "graph" | "standalone";

// undefined and "" mean the default, "graph". Anything unrecognized is null so
// the caller can refuse to sync rather than guess.
export function parseSyncSource(v: string | undefined): SyncSource | null {
  if (v === undefined || v === "") return "graph";
  return v === "graph" || v === "standalone" ? v : null;
}
