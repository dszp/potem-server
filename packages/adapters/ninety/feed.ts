// The adapter's copy of its change feed: the cursor and, per task, only what
// inbound decides with (where a task is, whose it is, its Ninety-looking
// links), kept in meta as one JSON value and saved after each page.

import { ADAPTER } from "./ids";
import type { AdapterStore, FeedTask, PotemApi } from "./ports";
import { PotemError } from "./potem-api";

export const FEED_META = "inbound_feed";
const MAX_RESETS = 2;
const NINETY_ORIGIN = "https://app.ninety.io/";

export interface MirrorLink {
  id: string;
  url: string | null;
  external_id: string | null;
}
export interface MirrorTask {
  list: string | null;
  owner: string | null;
  external_id: string | null;
  links: MirrorLink[];
  complete: boolean;
}
export interface Mirror {
  cursor: string | null;
  tasks: Record<string, MirrorTask>;
}

export function summarize(t: FeedTask): MirrorTask {
  return {
    list: t.list_id?.toLowerCase() ?? null,
    owner: t.source?.adapter ?? null,
    external_id: t.source?.adapter === ADAPTER ? t.source.external_id : null,
    links: t.links
      .filter((l) => l.url?.startsWith(NINETY_ORIGIN) || l.external_id?.startsWith(`${ADAPTER}:`))
      .map((l) => ({ id: l.id.toLowerCase(), url: l.url, external_id: l.external_id })),
    complete: t.subresources_complete,
  };
}

export class Feed {
  mirror: Mirror = { cursor: null, tasks: {} };
  // Full tasks seen by pulls in this run, for snapshot hashes.
  private fresh = new Map<string, FeedTask>();

  constructor(
    private readonly store: AdapterStore,
    private readonly potem: PotemApi,
  ) {}

  async load(): Promise<void> {
    const raw = await this.store.getMeta(FEED_META);
    if (raw) this.mirror = JSON.parse(raw) as Mirror;
  }

  // Pulls to the end of the feed, calling onDeleted for each task deletion
  // record. True when it read from no cursor.
  async pull(onDeleted: (sid: string) => Promise<void>): Promise<boolean> {
    let full = this.mirror.cursor === null;
    if (full) this.mirror.tasks = {};
    for (let resets = 0; ; ) {
      const page = await this.potem.changes(this.mirror.cursor);
      if ("reset" in page) {
        if (++resets > MAX_RESETS) throw new PotemError(410, "cursor_reset_loop");
        this.mirror = { cursor: null, tasks: {} };
        full = true;
        continue;
      }
      for (const c of page.changes) {
        if (c.kind !== "task") continue;
        const sid = c.id.toLowerCase();
        if (c.deleted) {
          delete this.mirror.tasks[sid];
          this.fresh.delete(sid);
          await onDeleted(sid);
        } else {
          this.mirror.tasks[sid] = summarize(c.data);
          this.fresh.set(sid, c.data);
        }
      }
      this.mirror.cursor = page.cursor;
      await this.store.putMeta(FEED_META, JSON.stringify(this.mirror));
      if (!page.has_more) return full;
    }
  }

  async task(sid: string): Promise<FeedTask | null> {
    return this.fresh.get(sid) ?? (await this.potem.task(sid));
  }
}
