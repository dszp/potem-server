import type { FeedList, FeedTask, FeedThemeImage, SmartList } from "./feed";
import { compareSidebarOrder, formatKey, instantKey } from "./order-key";
import type { MirrorGroup, MirrorList, MirrorStore } from "./store";

// Export All Tasks: everything the person sees, as one `potem-tasks` file
// (version 1), the format the Apple apps' Import Tasks reads (potem-apple
// docs/EXPORT-FORMAT.md; decoded by SyncKit's TaskArchive). Lists and tasks
// carry their feed records unchanged as `data`, because the Apple app decodes
// those with the same types it decodes the feed with.

export const ARCHIVE_FORMAT = "potem-tasks";
export const ARCHIVE_VERSION = 1;

/** Where the file's data came from. The web app is always a server account. */
export interface ArchiveSource {
  kind: "server";
  /** The sync server's origin, when the app knows it. */
  server?: string;
}

export interface TaskArchive {
  format: typeof ARCHIVE_FORMAT;
  version: typeof ARCHIVE_VERSION;
  /** UTC ISO 8601 with milliseconds. */
  exported_at: string;
  app: string;
  source: ArchiveSource;
  groups: { sid: string; name: string; sort_key: string | null }[];
  lists: { sid: string; data: FeedList }[];
  tasks: { sid: string; data: FeedTask }[];
  smart_lists: Partial<Record<SmartList, unknown>>;
  /** `jpeg` is the picture's bytes in base64; absent when they couldn't be read. */
  pictures: { id: string; info: FeedThemeImage; jpeg?: string }[];
}

/** What the export reads: the store's views, pending edits applied. */
export type ArchiveContent = Pick<MirrorStore, "groups" | "lists" | "tasks" | "themeImages" | "appSettings">;

export interface ArchiveOptions {
  now: Date;
  /** The app's name and version, such as "Potem Web". */
  app: string;
  source: ArchiveSource;
  /** A theme image's bytes as base64, or null when they couldn't be read. */
  jpeg: (id: string) => string | null;
}

// The Apple decoder requires a string for a step's title and an attachment's
// name, where the feed allows null; one null would make the whole file fail to
// import, so it is written as "". Copies: the store's records are left as they are.
function decodable(t: Omit<FeedTask, "id">): Omit<FeedTask, "id"> {
  return {
    ...t,
    steps: t.steps.map((st) => ({ ...st, title: st.title ?? "" })),
    attachments: t.attachments.map((at) => ({ ...at, name: at.name ?? "" })),
  };
}

export function buildArchive(content: ArchiveContent, opts: ArchiveOptions): TaskArchive {
  const groups = content.groups();
  const lists = content.lists();
  const keys = filledSortKeys(groups, lists, opts.now);
  const strip = <T extends { id: string }>({ id: _id, ...rest }: T): Omit<T, "id"> => rest;

  // Oldest first, a task without created_at first, as the Apple app orders
  // its export (SQLite sorts NULL first). Only the file's order: readers sort
  // by `order`.
  const tasks = content
    .tasks()
    .map((t, i) => ({ t, i }))
    .sort((a, b) => {
      const x = a.t.created_at, y = b.t.created_at;
      if (x === y) return a.i - b.i;
      if (x === null) return -1;
      if (y === null) return 1;
      return Date.parse(x) - Date.parse(y) || a.i - b.i;
    })
    .map(({ t }) => ({ sid: t.id, data: decodable(strip(t)) }));

  return {
    format: ARCHIVE_FORMAT,
    version: ARCHIVE_VERSION,
    exported_at: opts.now.toISOString(),
    app: opts.app,
    source: opts.source,
    // A group's name is never null from a server; "" keeps the decoder's
    // required string if one were.
    groups: groups.map((g) => ({ sid: g.id, name: g.name ?? "", sort_key: keys.get(g.id) ?? g.sort_key })),
    lists: lists.map((l) => {
      const data = { ...strip(l), name: l.name ?? "" };
      return { sid: l.id, data: keys.has(l.id) ? { ...data, sort_key: keys.get(l.id)! } : data };
    }),
    tasks,
    smart_lists: { ...(content.appSettings()?.smart_lists ?? {}) },
    pictures: content.themeImages().map((p) => {
      const jpeg = opts.jpeg(p.id);
      return jpeg === null ? { id: p.id, info: strip(p) } : { id: p.id, info: strip(p), jpeg };
    }),
  };
}

const SECOND = 10_000_000n;
const isDefault = (l: MirrorList) => l.wellknown === "defaultList";

/**
 * The keys the file gives lists and groups that lack one: a port of the Apple
 * app's AccountDatabase.fillSortKeys. A list can arrive without a sort_key (a
 * server without Substrate sends none), and the sidebar then shows it by
 * name, an order another reader wouldn't repeat. So when any member of a
 * container (the top level of lists and groups, each group's lists, the
 * reference lists) has no readable key, every member gets one, in the
 * sidebar's order, one second apart, starting from the later of now and the
 * container's latest key. The default list keeps its own key (it has none).
 * Containers whose members are all keyed are left alone.
 */
function filledSortKeys(groups: readonly MirrorGroup[], lists: readonly MirrorList[], now: Date): Map<string, string> {
  type Member = { id: string; key: string | null; name: string };
  const byOrder = (a: Member, b: Member) => compareSidebarOrder(a, b);
  const member = (x: MirrorList | MirrorGroup): Member => ({ id: x.id, key: x.sort_key, name: x.name ?? "" });

  // The same containers as the sidebar (app/model.ts sidebarTree).
  const groupIds = new Set(groups.map((g) => g.id));
  const todo = lists.filter((l) => l.sync !== "reference");
  const groupOf = (l: MirrorList) => (l.group_id !== null && groupIds.has(l.group_id) ? l.group_id : null);
  const top: Member[] = groups.map(member);
  const members = new Map<string, Member[]>();
  for (const l of todo) {
    const g = groupOf(l);
    if (g !== null) members.set(g, [...(members.get(g) ?? []), member(l)]);
    else if (!isDefault(l)) top.push(member(l));
  }
  const containers = [top, ...members.values(), lists.filter((l) => l.sync === "reference").map(member)];

  const out = new Map<string, string>();
  const nowTicks = BigInt(now.getTime()) * 10_000n;
  for (const c of containers) {
    const ticks = c.map((m) => (m.key === null ? null : instantKey(m.key)));
    if (!ticks.includes(null)) continue;
    const highest = ticks.reduce<bigint>((max, t) => (t !== null && t > max ? t : max), nowTicks);
    c.sort(byOrder).forEach((m, i) => out.set(m.id, formatKey(highest - BigInt(i) * SECOND)));
  }
  for (const l of lists) if (isDefault(l)) out.delete(l.id);
  return out;
}
