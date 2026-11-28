// Drag and drop: the pure parts (where a drop lands, what the screen reader
// hears) and the sensors the views share. The views turn a drop into one of
// Edits' placement calls; Edits sends nothing for a drop that changes nothing.

import {
  type Announcements,
  KeyboardSensor,
  PointerSensor,
  type PointerSensorOptions,
  type ScreenReaderInstructions,
  TouchSensor,
  type TouchSensorOptions,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";

/**
 * The index among `ids` without `active` that a drop of `active` on `over`
 * gives: `over`'s place, as dnd-kit's sortable moves an item. Moving down
 * lands below `over`, moving up above it, and from another container (when
 * `ids` doesn't hold `active`) above it. A drop on itself returns `active`'s
 * current index: the no-op. A drop on a row `ids` doesn't hold returns
 * `active`'s current index too, or null when `ids` doesn't hold `active`
 * either: there is no place for it, and the caller sends nothing.
 */
export function dropIndex(ids: readonly string[], active: string, over: string): number | null {
  const to = ids.indexOf(over);
  if (to !== -1) return to;
  const from = ids.indexOf(active);
  return from === -1 ? null : from;
}

export type Relation = "above" | "below" | "same" | "into";

/** Where a drop of `active` on `over` puts it relative to `over`, as dropIndex places it. */
export function dropRelation(ids: readonly string[], active: string, over: string): Exclude<Relation, "into"> {
  if (active === over) return "same";
  const from = ids.indexOf(active);
  return from !== -1 && ids.indexOf(over) > from ? "below" : "above";
}

/**
 * The sidebar as drags see it. `top` holds the top-level lists and groups in
 * order, without the default list (it never moves, and nothing goes above
 * it); `groups` holds each group's lists in order. Reference lists are in
 * neither: they don't move. `fixed` names group members that don't move: a
 * default list inside a group, which keeps its place at the group's top.
 */
export interface SidebarLayout {
  top: string[];
  groups: ReadonlyMap<string, string[]>;
  fixed?: ReadonlySet<string>;
}

/** A sidebar row: a list (in a group or at the top level), a group, or the default list. */
export type SideRef = { kind: "list" | "group" | "default"; id: string; groupId: string | null };

export type SidebarPlacement =
  | { kind: "list"; sid: string; groupId: string | null; index: number; shown: string[]; relation: Relation }
  | { kind: "group"; sid: string; index: number; shown: string[]; relation: Relation };

export type Zone = "above" | "into" | "below";

/**
 * Which part of the row under the pointer a drop is on. `fraction` is the
 * pointer's height within the row (0 at the top, 1 at the bottom), or null
 * without a pointer (a keyboard drag). A group's row, for a list (`into`
 * true): the top quarter is above it, the bottom quarter below it, and the
 * middle into it. Any other row: halves. The default list: always below.
 */
export function dropZone(over: SideRef, fraction: number | null, into: boolean): Zone | null {
  if (over.kind === "default") return "below";
  if (fraction === null) return null;
  if (over.kind === "group" && into) return fraction < 0.25 ? "above" : fraction > 0.75 ? "below" : "into";
  return fraction < 0.5 ? "above" : "below";
}

/**
 * The pointer's height within a row, 0 at its top and 1 at its bottom (a
 * pointer outside the row gives a value outside 0–1), or null without a
 * pointer (a keyboard drag) or a measured row. Both in viewport coordinates,
 * as dnd-kit's collision detection gets them: the drag event's delta also
 * counts scrolling, so a pointer worked out from it drifts once the list
 * autoscrolls.
 */
export function pointerFraction(
  pointer: { x: number; y: number } | null,
  row: { top: number; height: number } | undefined,
): number | null {
  if (pointer === null || row === undefined || row.height === 0) return null;
  return (pointer.y - row.top) / row.height;
}

const without = (ids: readonly string[], id: string) => ids.filter((x) => x !== id);

/**
 * Where a drop of `active` on `over` puts it, as Edits.placeList or
 * placeGroup take it. `fraction` is as for dropZone; `showsLists` says whether
 * a group is open (its lists show under its row unless the dragged list is
 * its only one).
 *
 * - On the default list: just below it, never above.
 * - A list on a group's row: above the group, into it at the top (below any
 *   fixed default list), or below it. Below an open group with lists is its
 *   top, since that is where its first list is; below a closed or empty
 *   group is the top level, after it.
 * - A list on a list: above or below it, in that list's container.
 * - A group on a row: above or below it at the top level; on a list inside a
 *   group, below that group.
 * - Without a pointer (a keyboard drag), a list on a group's row goes into it,
 *   and on any other row takes that row's place (dropIndex).
 *
 * `relation` is "same" for a drop that leaves it where it is: the view sends
 * nothing then.
 */
export function sidebarDrop(
  layout: SidebarLayout,
  active: SideRef,
  over: SideRef,
  fraction: number | null = null,
  showsLists: (groupId: string) => boolean = () => false,
): SidebarPlacement | null {
  const p = place(layout, active, over, dropZone(over, fraction, active.kind !== "group"), showsLists);
  if (p === null) return null;
  // In place: the same container, at the index it already has. Edits would
  // judge that by sort keys, which can be tied; the view knows for sure.
  const from = p.kind === "group" ? null : active.groupId;
  const to = p.kind === "group" ? null : p.groupId;
  const ids = from === null ? layout.top : (layout.groups.get(from) ?? []);
  return from === to && ids.indexOf(active.id) === p.index ? { ...p, relation: "same" } : p;
}

function place(layout: SidebarLayout, active: SideRef, over: SideRef, zone: Zone | null, showsLists: (id: string) => boolean): SidebarPlacement | null {
  const members = (g: string) => layout.groups.get(g) ?? [];
  const fixed = (id: string) => layout.fixed?.has(id) === true;
  // A group's top: below the fixed lists that lead it.
  const groupTop = (g: string) => {
    const ids = without(members(g), active.id);
    const i = ids.findIndex((id) => !fixed(id));
    return i === -1 ? ids.length : i;
  };
  const top = without(layout.top, active.id);
  const near = (ids: string[], id: string, z: "above" | "below") => {
    const i = ids.indexOf(id);
    return i === -1 ? null : z === "above" ? i : i + 1;
  };

  if (active.kind === "group") {
    const group = (index: number | null, relation: Relation): SidebarPlacement | null =>
      index === null ? null : { kind: "group", sid: active.id, index, shown: top, relation };
    if (over.kind === "default" && over.groupId === null) return group(0, "below");
    const target = over.groupId ?? over.id;
    if (target === active.id) return group(layout.top.indexOf(active.id), "same");
    if (zone === null) {
      const index = dropIndex(layout.top, active.id, target);
      return group(index, dropRelation(layout.top, active.id, target));
    }
    const z = over.groupId !== null || zone === "into" ? "below" : zone;
    return group(near(top, target, z), z);
  }

  const list = (groupId: string | null, index: number | null, relation: Relation): SidebarPlacement | null => {
    if (index === null) return null;
    const shown = groupId === null ? top : without(members(groupId), active.id);
    return { kind: "list", sid: active.id, groupId, index, shown, relation };
  };
  if (over.kind === "default") {
    return over.groupId === null
      ? list(null, 0, "below")
      : list(over.groupId, near(without(members(over.groupId), active.id), over.id, "below"), "below");
  }
  if (over.kind === "group") {
    // Below a group whose lists show is its top; the dragged list doesn't count as one.
    const listsShow = showsLists(over.id) && without(members(over.id), active.id).length > 0;
    if (zone === null || zone === "into" || (zone === "below" && listsShow)) return list(over.id, groupTop(over.id), "into");
    return list(null, near(top, over.id, zone), zone);
  }
  const ids = over.groupId === null ? layout.top : members(over.groupId);
  if (zone === null) return list(over.groupId, dropIndex(ids, active.id, over.id), dropRelation(ids, active.id, over.id));
  const z = zone === "into" ? "below" : zone;
  return list(over.groupId, near(without(ids, active.id), over.id, z), z);
}

type Closest = { closest(selector: string): unknown };

// Controls that keep their own press: the sidebar's ⋯ button (data-no-drag),
// and text being edited, where a drag would fight text selection.
const NO_DRAG = "[data-no-drag], input, textarea, select, [contenteditable='true']";

/** Whether a press on `target` may start a drag. */
export function startsDrag(target: Closest | null): boolean {
  return target === null || target.closest(NO_DRAG) === null;
}

const targetOf = (e: Event) => (e.target instanceof Element ? e.target : null);

// A mouse or pen drag. Touch goes to TouchSensor, whose delay lets a swipe
// scroll; PointerSensor would take a touch's pointerdown first. Ctrl-click is
// the Mac's right-click: a pending drag would swallow its context menu.
class MousePointerSensor extends PointerSensor {
  static activators = [
    {
      eventName: "onPointerDown" as const,
      handler: ({ nativeEvent: e }: { nativeEvent: PointerEvent }, { onActivation }: PointerSensorOptions) => {
        if (!e.isPrimary || e.button !== 0 || e.ctrlKey || e.pointerType === "touch" || !startsDrag(targetOf(e))) return false;
        onActivation?.({ event: e });
        return true;
      },
    },
  ];
}

class GuardedTouchSensor extends TouchSensor {
  static activators = [
    {
      eventName: "onTouchStart" as const,
      handler: ({ nativeEvent: e }: { nativeEvent: TouchEvent }, { onActivation }: TouchSensorOptions) => {
        if (e.touches.length > 1 || !startsDrag(targetOf(e))) return false;
        onActivation?.({ event: e });
        return true;
      },
    },
  ];
}

/**
 * The sensors every list shares: a mouse drag starts after 5 px, so a click
 * still opens the row; a touch after a 250 ms press, so a swipe still
 * scrolls; the keyboard with Space or Enter on the row's handle.
 */
export function useDragSensors() {
  return useSensors(
    useSensor<PointerSensorOptions>(MousePointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor<TouchSensorOptions>(GuardedTouchSensor, { activationConstraint: { delay: 250, tolerance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
}

/**
 * Stops the click that can follow a drop. dnd-kit stops its propagation, but
 * not its default: a drop back on a task's own link would follow the href and
 * reload the page. Call it from onDragEnd and onDragCancel.
 */
export function swallowClickAfterDrop(win: Window = window): void {
  const stop = (e: Event) => e.preventDefault();
  win.addEventListener("click", stop, { capture: true });
  win.setTimeout(() => win.removeEventListener("click", stop, { capture: true }), 100);
}

// The sentences a screen reader hears during a drag (nbj-write-clearly: short,
// the item named first).
export const announce = {
  start: (a: string) => `Picked up ${a}.`,
  over: (a: string, rel: Relation | null, o = "") =>
    rel === null
      ? `${a} is not over a place to drop.`
      : rel === "same"
        ? `${a} is in its place.`
        : rel === "into"
          ? `${a} is over the group ${o}.`
          : `${a} is ${rel} ${o}.`,
  end: (a: string, rel: Relation | null, o = "") =>
    rel === null || rel === "same" ? `Dropped ${a} in its place.` : rel === "into" ? `Moved ${a} into ${o}.` : `Moved ${a} ${rel} ${o}.`,
  cancel: (a: string) => `Put ${a} back in its place.`,
};

export const screenReaderInstructions: ScreenReaderInstructions = {
  draggable: "To move this item, press Space. Use the arrow keys to move it, Space to drop it, or Escape to cancel.",
};

/**
 * dnd-kit's announcements from a name lookup and a relation lookup: `name`
 * gives an item's title, `relation` where a drop of `active` on `over` would
 * put it.
 */
export function announcements(
  name: (id: string) => string,
  relation: (active: string, over: string) => Relation,
): Announcements {
  const rel = (a: string, o: { id: string | number } | null) => (o === null ? null : relation(a, String(o.id)));
  return {
    onDragStart: ({ active }) => announce.start(name(String(active.id))),
    onDragOver: ({ active, over }) => announce.over(name(String(active.id)), rel(String(active.id), over), over ? name(String(over.id)) : ""),
    onDragEnd: ({ active, over }) => announce.end(name(String(active.id)), rel(String(active.id), over), over ? name(String(over.id)) : ""),
    onDragCancel: ({ active }) => announce.cancel(name(String(active.id))),
  };
}

/**
 * Keeps a file dragged over the page from opening in the tab. A browser
 * handles a file dropped anywhere nobody claimed by navigating to it, which
 * would leave the app; only the task detail pane takes files. Listening on
 * the window, this runs after any pane's handler: a drag a pane accepted
 * (defaultPrevented) keeps its drop effect, any other drag carrying files is
 * refused (dropEffect "none") and its drop swallowed. Drags without files
 * (dnd-kit's pointer drags, dragged text) are left alone. Returns a function
 * that stops it.
 */
export function blockStrayFileDrops(target: EventTarget): () => void {
  const onDrag = (e: Event) => {
    const dt = (e as DragEvent).dataTransfer;
    if (!dt || !Array.from(dt.types).includes("Files") || e.defaultPrevented) return;
    e.preventDefault();
    if (e.type === "dragover") dt.dropEffect = "none";
  };
  target.addEventListener("dragover", onDrag);
  target.addEventListener("drop", onDrag);
  return () => {
    target.removeEventListener("dragover", onDrag);
    target.removeEventListener("drop", onDrag);
  };
}
