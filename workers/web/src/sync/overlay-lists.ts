import type { Mutation } from "./mutation";
import { compareSidebarOrder, orderBetween } from "./order-key";
import { between, mutationTime } from "./replay";
import type { MirrorGroup, MirrorList } from "./store";

// Pending list and list_group ops as the sidebar shows them before the server
// answers (SYNC-API 5.2, 10.4). Like overlay.ts for tasks, it only displays:
// a pull replaces every value with the server's.
//
// Lists number in the tens, so the store replays every list op over the base
// lists and groups on any change, instead of caching per entity as it does
// for tasks.

export const LIST_OPS = new Set([
  "list.create", "list.update", "list.delete", "list.reorder",
  "list_group.create", "list_group.update", "list_group.reorder", "list_group.delete",
]);

export interface ListView {
  lists: readonly MirrorList[];
  groups: readonly MirrorGroup[];
  byId: ReadonlyMap<string, MirrorList>;
  // Lists a pending list.delete or list.update {sync: "excluded"} takes away.
  // The server drops their tasks with them (1.2, 5.2), so the store hides
  // those tasks too.
  hidden: ReadonlySet<string>;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const has = (f: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(f, k);

type Entry = { id: string; sort_key: string | null; name: string | null };
const byOrder = (a: Entry, b: Entry) =>
  compareSidebarOrder({ key: a.sort_key, name: a.name ?? "" }, { key: b.sort_key, name: b.name ?? "" });

/**
 * The base lists and groups with every pending list and group op applied in
 * queue order; null when the queue holds none, so the base shows as is.
 */
export function overlayLists(
  baseLists: ReadonlyMap<string, MirrorList>,
  baseGroups: ReadonlyMap<string, MirrorGroup>,
  pending: readonly Mutation[],
): ListView | null {
  if (!pending.some((m) => LIST_OPS.has(m.op))) return null;
  const lists = new Map(baseLists);
  const groups = new Map(baseGroups);
  // Excluded lists are set aside rather than dropped, so a later
  // list.update {sync: "todo"} in the same queue brings one back.
  const excluded = new Map<string, MirrorList>();
  const deleted = new Set<string>();

  // A list whose group isn't shown sits at top level, as in the sidebar.
  const containerOf = (l: MirrorList) => (l.group_id !== null && groups.has(l.group_id) ? l.group_id : null);
  // The moved item's siblings in display order, itself left out. At top level
  // lists and groups share one ordering (10.4). The default list has no key
  // and can't move (5.2), so it is never a neighbour.
  const container = (groupId: string | null, except: string): Entry[] => {
    const out: Entry[] = [];
    for (const l of lists.values()) {
      if (l.id !== except && l.wellknown !== "defaultList" && containerOf(l) === groupId) out.push(l);
    }
    if (groupId === null) for (const g of groups.values()) if (g.id !== except) out.push(g);
    return out.sort(byOrder);
  };
  const topKey = (shown: readonly Entry[], now: Date) => orderBetween(null, shown[0]?.sort_key ?? null, now);

  for (const m of pending) {
    if (!LIST_OPS.has(m.op)) continue;
    const f = m.fields ?? {};
    const now = mutationTime(m);
    switch (m.op) {
      case "list.create": {
        // Already in the mirror: the server applied it and a pull brought it.
        if (baseLists.has(m.sid) || lists.has(m.sid)) break;
        lists.set(m.sid, {
          id: m.sid, name: str(f["name"]) ?? null, sync: "todo", wellknown: null, group_id: null,
          sort_key: topKey(container(null, m.sid), now),
          // The feed's theme is an object; a new list has neither value yet.
          theme: { color: null, background: null },
          image_id: null, image_style: null, is_owner: true, is_shared: false,
        });
        break;
      }
      case "list.update": {
        const l = lists.get(m.sid) ?? excluded.get(m.sid);
        if (l === undefined) break;
        const next: MirrorList = { ...l };
        if (has(f, "name")) next.name = str(f["name"]) ?? null;
        if (has(f, "group_id")) next.group_id = str(f["group_id"]) ?? null;
        // Only the color is writable; a color-only write keeps the background (5.2).
        const theme = f["theme"];
        if (theme !== null && typeof theme === "object" && has(theme as Record<string, unknown>, "color")) {
          next.theme = { ...l.theme, color: str((theme as Record<string, unknown>)["color"]) ?? null };
        }
        if (has(f, "image_id")) next.image_id = str(f["image_id"]) ?? null;
        if (has(f, "image_style")) next.image_style = (f["image_style"] ?? null) as MirrorList["image_style"];
        const sync = f["sync"];
        if (sync === "excluded") {
          lists.delete(m.sid);
          excluded.set(m.sid, next);
        } else {
          if (sync === "todo" || sync === "reference") next.sync = sync;
          excluded.delete(m.sid);
          lists.set(m.sid, next);
        }
        break;
      }
      case "list.delete":
        // Hidden by sid even when the mirror doesn't hold the list: after a
        // 410 resync its tasks can arrive before its own page.
        lists.delete(m.sid);
        excluded.delete(m.sid);
        deleted.add(m.sid);
        break;
      case "list.reorder": {
        const l = lists.get(m.sid);
        if (l === undefined || l.wellknown === "defaultList") break;
        const k = between(container(containerOf(l), m.sid), m, (e) => e.sort_key, now);
        if (k !== undefined) lists.set(m.sid, { ...l, sort_key: k });
        break;
      }
      case "list_group.create": {
        if (baseGroups.has(m.sid) || groups.has(m.sid)) break;
        const shown = container(null, m.sid);
        const k = m.position === undefined ? topKey(shown, now) : between(shown, m, (e) => e.sort_key, now);
        groups.set(m.sid, { id: m.sid, name: str(f["name"]) ?? null, sort_key: k ?? topKey(shown, now) });
        break;
      }
      case "list_group.update": {
        const g = groups.get(m.sid);
        if (g !== undefined && has(f, "name")) groups.set(m.sid, { ...g, name: str(f["name"]) ?? null });
        break;
      }
      case "list_group.reorder": {
        const g = groups.get(m.sid);
        if (g === undefined) break;
        const k = between(container(null, m.sid), m, (e) => e.sort_key, now);
        if (k !== undefined) groups.set(m.sid, { ...g, sort_key: k });
        break;
      }
      case "list_group.delete": {
        if (!groups.delete(m.sid)) break;
        // Its lists move to top level and keep their sort_key (10.4).
        for (const set of [lists, excluded]) {
          for (const l of set.values()) if (l.group_id === m.sid) set.set(l.id, { ...l, group_id: null });
        }
        break;
      }
      default:
        break;
    }
  }
  return {
    lists: [...lists.values()],
    groups: [...groups.values()],
    byId: lists,
    hidden: new Set([...deleted, ...excluded.keys()]),
  };
}
