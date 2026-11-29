import { sweepBlobs } from "@potem/core/blobs";
import { log } from "@potem/core/log";
import type { BlobStore, IndexBackend, StateStore } from "@potem/core/ports";

// The Node host's blob sweep (docs/SYNC-API.md section 4.9): the Worker's cron
// runs it daily; here the scheduler's heartbeat calls this every 15 minutes and
// the last attempt's time, kept in the state store, limits it to once a day
// across restarts. An attempt counts when it starts, so a failing sweep is
// retried tomorrow, not every heartbeat.
const DAY_MS = 24 * 3_600_000;
const LAST = "blobs:last_sweep_ms";

export function dailyBlobSweep(deps: {
  blobs: BlobStore | undefined;
  index: IndexBackend;
  state: StateStore;
  now?: () => number;
}): () => Promise<void> {
  let running = false;
  return async () => {
    if (!deps.blobs || running) return;
    const now = (deps.now ?? Date.now)();
    const last = await deps.state.get<number>(LAST);
    if (last !== undefined && now - last < DAY_MS) return;
    running = true;
    try {
      await deps.state.put(LAST, now);
      await sweepBlobs(deps.blobs, deps.index, now);
    } catch (e) {
      log.error("blob_sweep_failed", { error: e instanceof Error ? e.message : String(e) });
    } finally {
      running = false;
    }
  };
}
