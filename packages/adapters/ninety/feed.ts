// The adapter's copy of its change feed: the cursor, the scope lists the feed
// sends, and per task only what inbound decides with (where it is, whose it
// is, its Ninety-looking links, whether the server has read them), kept in
// meta as one JSON value and saved after each page.
//
// Deletion records are not taken at their word. A task leaves the adapter's
// feed when the owner deletes it, but also when its list is excluded (the
// list's own deletion record may come later in the same pull), and an owned
// task leaves it when the ownership row is gone. So a task deletion record is
// only noted; once the pull has reached the end, wasDeleted decides: the
// task's last list is still in the feed and GET /tasks/{sid} answers 404.

import { ADAPTER } from "./ids";
import type { AdapterStore, FeedList, FeedTask, PotemApi } from "./ports";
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
  // subresources_complete: the server has read its steps, links and attachments.
  complete: boolean;
  completed: boolean;
}
export interface MirrorList {
  sync: FeedList["sync"];
  wellknown: string | null;
}
export interface Mirror {
  cursor: string | null;
  tasks: Record<string, MirrorTask>;
  // The lists the feed carries now; an excluded or out-of-scope list isn't here.
  lists: Record<string, MirrorList>;
  // Each task's last known list, kept across its deletion record and a 410
  // restart, so a deletion can be judged by the list it left.
  last_list: Record<string, string>;
  // Task deletion records not yet judged (see the top of this file).
  deleted: string[];
  // How many 410 restarts the feed has had.
  resets: number;
}

const empty = (): Mirror => ({ cursor: null, tasks: {}, lists: {}, last_list: {}, deleted: [], resets: 0 });

export function summarize(t: FeedTask): MirrorTask {
  return {
    list: t.list_id?.toLowerCase() ?? null,
    owner: t.source?.adapter ?? null,
    external_id: t.source?.adapter === ADAPTER ? t.source.external_id : null,
    links: t.links
      .filter((l) => l.url?.startsWith(NINETY_ORIGIN) || l.external_id?.startsWith(`${ADAPTER}:`))
      .map((l) => ({ id: l.id.toLowerCase(), url: l.url, external_id: l.external_id })),
    complete: t.subresources_complete,
    completed: t.status === "completed",
  };
}

export class Feed {
  mirror: Mirror = empty();
  // Full tasks seen by pulls in this run, for snapshot hashes.
  private fresh = new Map<string, FeedTask>();

  constructor(
    private readonly store: AdapterStore,
    private readonly potem: PotemApi,
  ) {}

  async load(): Promise<void> {
    const raw = await this.store.getMeta(FEED_META);
    if (raw) this.mirror = { ...empty(), ...(JSON.parse(raw) as Partial<Mirror>) };
  }

  private save(): Promise<void> {
    return this.store.putMeta(FEED_META, JSON.stringify(this.mirror));
  }

  // Pulls to the end of the feed. True when it read from no cursor: then the
  // feed carried every task and list it has, and no deletion records.
  async pull(): Promise<boolean> {
    let full = this.mirror.cursor === null;
    if (full) this.startOver();
    for (let resets = 0; ; ) {
      const page = await this.potem.changes(this.mirror.cursor);
      if ("reset" in page) {
        if (++resets > MAX_RESETS) throw new PotemError(410, "cursor_reset_loop");
        this.mirror.resets++;
        this.startOver();
        full = true;
        continue;
      }
      for (const c of page.changes) {
        const sid = c.id.toLowerCase();
        if (c.kind === "list") {
          if (c.deleted) delete this.mirror.lists[sid];
          else this.mirror.lists[sid] = { sync: c.data.sync, wellknown: c.data.wellknown };
        } else if (c.kind === "task") {
          if (c.deleted) {
            delete this.mirror.tasks[sid];
            this.fresh.delete(sid);
            if (!this.mirror.deleted.includes(sid)) this.mirror.deleted.push(sid);
          } else {
            const t = summarize(c.data);
            this.mirror.tasks[sid] = t;
            if (t.list) this.mirror.last_list[sid] = t.list;
            this.mirror.deleted = this.mirror.deleted.filter((d) => d !== sid);
            this.fresh.set(sid, c.data);
          }
        }
      }
      this.mirror.cursor = page.cursor;
      await this.save();
      if (!page.has_more) return full;
    }
  }

  // A full pull rebuilds the tasks and lists; last lists and unjudged
  // deletions stay.
  private startOver(): void {
    this.mirror.cursor = null;
    this.mirror.tasks = {};
    this.mirror.lists = {};
  }

  // Hands each noted task deletion to `judge`, which answers whether it was
  // a task it knows; those are forgotten (with their last lists). The rest
  // stay noted until the end of the run (forgetDeletions), so a create
  // settled later in the run can still be judged by its record (noted).
  async settleDeletions(judge: (sid: string) => Promise<boolean>): Promise<void> {
    if (this.mirror.deleted.length === 0) return;
    const keep: string[] = [];
    for (const sid of this.mirror.deleted) {
      if (await judge(sid)) delete this.mirror.last_list[sid];
      else keep.push(sid);
    }
    this.mirror.deleted = keep;
    await this.save();
  }

  noted(sid: string): boolean {
    return this.mirror.deleted.includes(sid);
  }

  // Forgets the noted deletions, then prunes (keeping `keep`).
  async forgetDeletions(keep: Set<string>): Promise<void> {
    this.mirror.deleted = [];
    await this.prune(keep);
  }

  // Keeps the last list only of tasks in the mirror, noted as deleted, or in
  // `keep` (the inbound's snapshots); a task that left the feed without a
  // deletion record (a full pull, a 410 restart) is otherwise kept forever.
  async prune(keep: Set<string>): Promise<void> {
    const deleted = new Set(this.mirror.deleted);
    let dropped = false;
    for (const sid of Object.keys(this.mirror.last_list)) {
      if (this.mirror.tasks[sid] || deleted.has(sid) || keep.has(sid)) continue;
      delete this.mirror.last_list[sid];
      dropped = true;
    }
    if (dropped) await this.save();
  }

  // The owner deleted it: its last list is still in the feed (so it wasn't
  // excluded or dropped from the scope) and the server answers 404.
  async wasDeleted(sid: string): Promise<boolean> {
    const list = this.mirror.last_list[sid];
    if (!list || !this.mirror.lists[list]) return false;
    return (await this.potem.task(sid)) === null;
  }

  async task(sid: string): Promise<FeedTask | null> {
    return this.fresh.get(sid) ?? (await this.potem.task(sid));
  }

  // Reads one task again and puts it in the mirror, for a change the feed
  // may not carry: adopting a task again whose link already holds the mark
  // writes only the ownership row, so the server logs nothing new for it
  // (core index-core.ts claimTaskSource retags the task's old log rows).
  async refresh(sid: string): Promise<MirrorTask | null> {
    const t = await this.potem.task(sid);
    if (!t) return null;
    const m = summarize(t);
    this.mirror.tasks[sid] = m;
    if (m.list) this.mirror.last_list[sid] = m.list;
    this.fresh.set(sid, t);
    await this.save();
    return m;
  }
}
