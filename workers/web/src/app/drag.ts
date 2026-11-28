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
 * `ids` doesn't hold `active`) above it. A drop on itself, or on a row `ids`
 * doesn't hold, returns `active`'s current index: the no-op.
 */
export function dropIndex(ids: readonly string[], active: string, over: string): number {
  const to = ids.indexOf(over);
  return to === -1 ? ids.indexOf(active) : to;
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
 * neither: they don't move.
 */
export interface SidebarLayout {
  top: string[];
  groups: ReadonlyMap<string, string[]>;
}

/** A sidebar row: a list (in a group or at the top level), a group, or the default list. */
export type SideRef = { kind: "list" | "group" | "default"; id: string; groupId: string | null };

export type SidebarPlacement =
  | { kind: "list"; sid: string; groupId: string | null; index: number; shown: string[]; relation: Relation }
  | { kind: "group"; sid: string; index: number; shown: string[]; relation: Relation };

const without = (ids: readonly string[], id: string) => ids.filter((x) => x !== id);

/**
 * Where a drop of `active` on `over` puts it, as Edits.placeList or
 * placeGroup take it.
 *
 * - On the default list: the top of the top level, just below it.
 * - A list on a group's row: that group, at the top.
 * - A list on a list: that list's container, at its place (dropIndex).
 * - A group on anything: the top level, at the place of the top-level row
 *   it is over (for a list in a group, that group).
 *
 * `relation` is "same" for a drop that leaves it where it is: the view sends
 * nothing then.
 */
export function sidebarDrop(layout: SidebarLayout, active: SideRef, over: SideRef): SidebarPlacement {
  const p = place(layout, active, over);
  // In place: the same container, at the index it already has. Edits would
  // judge that by sort keys, which can be tied; the view knows for sure.
  const from = p.kind === "group" ? null : active.groupId;
  const to = p.kind === "group" ? null : p.groupId;
  const ids = from === null ? layout.top : (layout.groups.get(from) ?? []);
  return from === to && ids.indexOf(active.id) === p.index ? { ...p, relation: "same" } : p;
}

function place(layout: SidebarLayout, active: SideRef, over: SideRef): SidebarPlacement {
  if (active.kind === "group") {
    const target = over.kind === "list" && over.groupId !== null ? over.groupId : over.id;
    const shown = without(layout.top, active.id);
    if (over.kind === "default") return { kind: "group", sid: active.id, index: 0, shown, relation: "below" };
    return {
      kind: "group",
      sid: active.id,
      index: dropIndex(layout.top, active.id, target),
      shown,
      relation: dropRelation(layout.top, active.id, target),
    };
  }
  if (over.kind === "default") {
    return { kind: "list", sid: active.id, groupId: null, index: 0, shown: without(layout.top, active.id), relation: "below" };
  }
  if (over.kind === "group") {
    const members = layout.groups.get(over.id) ?? [];
    return { kind: "list", sid: active.id, groupId: over.id, index: 0, shown: without(members, active.id), relation: "into" };
  }
  const ids = over.groupId === null ? layout.top : (layout.groups.get(over.groupId) ?? []);
  return {
    kind: "list",
    sid: active.id,
    groupId: over.groupId,
    index: dropIndex(ids, active.id, over.id),
    shown: without(ids, active.id),
    relation: dropRelation(ids, active.id, over.id),
  };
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
