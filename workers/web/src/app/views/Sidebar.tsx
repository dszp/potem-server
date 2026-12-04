import {
  type CollisionDetection,
  DndContext,
  type DragEndEvent,
  type DragMoveEvent,
  MeasuringStrategy,
  closestCenter,
  pointerWithin,
  useDroppable,
} from "@dnd-kit/core";
import { SortableContext } from "@dnd-kit/sortable";
import { type MouseEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SmartList } from "../../sync/feed.ts";
import { smartCounts } from "../../sync/smart-lists.ts";
import type { MirrorStore } from "../../sync/store.ts";
import {
  type Relation,
  type SideRef,
  type SidebarLayout,
  type SidebarPlacement,
  announcements,
  screenReaderInstructions,
  pointerFraction,
  sidebarDrop,
  swallowClickAfterDrop,
  useDragSensors,
} from "../drag.ts";
import type { Edits } from "../edits.ts";
import { type SidebarListItem, type SidebarTree, sidebarTree } from "../model.ts";
import type { Route } from "../route.ts";
import { useStoreKey } from "../use-store.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import {
  CalendarIcon,
  CheckCircleIcon,
  ChevronIcon,
  FolderIcon,
  HomeIcon,
  InfinityIcon,
  ListIcon,
  MoreIcon,
  PlusIcon,
  StarIcon,
  SunIcon,
} from "./icons.tsx";
import { NamePrompt } from "./NamePrompt.tsx";
import { RouteLink } from "./RouteLink.tsx";
import { SearchBox } from "./SearchBox.tsx";
import { type MenuAction, type MenuEntry, type MenuItem, SidebarMenu, menuItems } from "./SidebarMenu.tsx";
import { DragGhost, DragHandle, useSortableRow } from "./Sortable.tsx";

export const SMART_NAMES: Record<SmartList, string> = {
  my_day: "My Day",
  important: "Important",
  planned: "Planned",
  all: "All",
  completed: "Completed",
};

const SMART_ICONS: Record<SmartList, ReactNode> = {
  my_day: <SunIcon />,
  important: <StarIcon />,
  planned: <CalendarIcon />,
  all: <InfinityIcon />,
  completed: <CheckCircleIcon />,
};

const SMART_ORDER: SmartList[] = ["my_day", "important", "planned", "all", "completed"];

/** A list or group being renamed or deleted, by the name the sidebar shows. */
export type Target = { kind: "list" | "group"; id: string; name: string };

export function deleteMessage(t: Target): string {
  return t.kind === "list" ? `Delete “${t.name}”? Its tasks are deleted too.` : `Delete the group “${t.name}”? Its lists stay.`;
}

export function confirmDelete(t: Target, edits: Pick<Edits, "deleteList" | "deleteGroup">): void {
  if (t.kind === "list") edits.deleteList(t.id);
  else edits.deleteGroup(t.id);
}

const MY_DAY: Route = { view: "smart", list: "my_day" };

/**
 * The list of the task open in `route`, as shown (a pending move or create
 * counts), or null when no task is open or the store doesn't have it. Read it
 * before a list delete is sent: once the delete is pending, the overlay hides
 * that list's tasks.
 */
export function openTaskListId(route: Route, store: Pick<MirrorStore, "task" | "baseTask">): string | null {
  if (route.view === "adapter" || route.task === undefined) return null;
  return (store.task(route.task) ?? store.baseTask(route.task))?.list_id ?? null;
}

/**
 * Where to go after a list is deleted, given the list of the task open
 * before the delete (`openTaskList`, from openTaskListId). The deleted list's
 * own view goes to My Day with no task open. In any other view, a task from
 * the deleted list closes, since it goes with its list. Otherwise `route`
 * itself, unchanged.
 */
export function afterListDelete(route: Route, deletedSid: string, openTaskList: string | null): Route {
  if (route.view === "list" && route.id === deletedSid) return MY_DAY;
  if (route.view === "adapter" || route.task === undefined || openTaskList !== deletedSid) return route;
  const { task: _closed, ...rest } = route;
  return rest;
}

/**
 * Whether a pointerleave on the ⋯ button means the press won't end in a
 * click. Only for a mouse: a touch or pen pointer leaves after every tap,
 * between pointerup and the click, so clearing then would make a tap on ⋯
 * reopen the menu it should close.
 */
export function leaveEndsPress(pointerType: string): boolean {
  return pointerType === "mouse";
}

/**
 * The sidebar as drags see it (drag.ts SidebarLayout), and each draggable or
 * droppable row by id. The default list and reference lists don't move. The
 * default list is a drop target meaning "just below it"; inside a group it
 * stays in the group's members as a fixed first entry, so nothing is placed
 * above it there either.
 */
export function sidebarDragModel(tree: SidebarTree): { layout: SidebarLayout; refs: Map<string, SideRef>; names: Map<string, string> } {
  const top: string[] = [];
  const groups = new Map<string, string[]>();
  const refs = new Map<string, SideRef>();
  const names = new Map<string, string>();
  const fixed = new Set<string>();
  for (const e of tree.top) {
    if (e.kind === "list") {
      names.set(e.list.id, e.list.name);
      if (e.list.isDefault) refs.set(e.list.id, { kind: "default", id: e.list.id, groupId: null });
      else {
        top.push(e.list.id);
        refs.set(e.list.id, { kind: "list", id: e.list.id, groupId: null });
      }
      continue;
    }
    top.push(e.id);
    names.set(e.id, e.name);
    refs.set(e.id, { kind: "group", id: e.id, groupId: null });
    const members: string[] = [];
    for (const l of e.lists) {
      members.push(l.id);
      names.set(l.id, l.name);
      if (l.isDefault) fixed.add(l.id);
      refs.set(l.id, { kind: l.isDefault ? "default" : "list", id: l.id, groupId: e.id });
    }
    groups.set(e.id, members);
  }
  return { layout: { top, groups, fixed }, refs, names };
}

type Dialog =
  | { kind: "create_list"; groupId: string | null }
  | { kind: "create_group" }
  | { kind: "rename"; target: Target; initial: string }
  | { kind: "delete"; target: Target };

type OpenMenu = { entry: MenuEntry; items: MenuItem[]; at: { x: number; y: number }; returnFocus: HTMLElement | null };

/**
 * The smart lists with their counts, then the lists: the default list, groups
 * (open and closed with a click) and top-level lists in the server's sidebar
 * order, then reference lists. A list's theme colour tints its icon.
 */
export function Sidebar({
  store,
  route,
  today,
  onNavigate,
  footer,
  edits,
  canArrange,
  onListCreated,
  onDeletingList,
}: {
  store: MirrorStore;
  route: Route;
  today: string;
  onNavigate: () => void;
  footer: ReactNode;
  edits: Edits;
  /** Whether lists can be grouped (canArrangeLists): shows New group and the group menus. */
  canArrange: boolean;
  /** A list was created here; the page opens it. */
  onListCreated: (sid: string) => void;
  /**
   * A list is about to be deleted here. It runs before the delete is sent,
   * while the store still shows the list's tasks, so the page can close the
   * list and any task of it that is open (afterListDelete).
   */
  onDeletingList: (sid: string) => void;
}) {
  const tasksV = useStoreKey(store, "tasks");
  const listsV = useStoreKey(store, "lists");
  const counts = useMemo(() => smartCounts(store, { today }), [store, today, tasksV]);
  const tree = useMemo(() => sidebarTree(store), [store, tasksV, listsV]);
  const drag = useMemo(() => sidebarDragModel(tree), [tree]);
  // Which groups are closed; kept for this page only, as Microsoft keeps none.
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) =>
    setClosed((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const openGroup = (id: string) =>
    setClosed((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });

  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const dismissMenu = useCallback(() => setMenu(null), []);
  // The entry whose menu was open when a ⋯ button was pressed: the press
  // dismisses the menu (SidebarMenu's outside-press check runs first), and
  // the click that follows must not open it again.
  const pressedOpen = useRef<string | null>(null);

  // After a delete, the row (and ⋯ button) that opened the dialog is gone and
  // focus would fall to <body>. It goes to the selected row instead, else to
  // New list. This effect runs after the dialog's own focus return (an
  // unmount cleanup in the same commit), so it has the last word.
  const navRef = useRef<HTMLElement>(null);
  const newListRef = useRef<HTMLButtonElement>(null);
  const [deletedCount, setDeletedCount] = useState(0);
  useEffect(() => {
    if (deletedCount === 0) return;
    const selected = navRef.current?.querySelector<HTMLElement>('.side-row[aria-current="page"]');
    (selected ?? newListRef.current)?.focus();
  }, [deletedCount]);

  // Dragging lists and groups (only when lists can be arranged). The rows
  // don't move aside while dragging, since a drop can change container: the
  // row under the pointer shows where the drop lands instead (drop-above,
  // drop-below, or drop-into for a group's row). Where on that row the
  // pointer is picks the side (drag.ts dropZone).
  const sensors = useDragSensors();
  const [dragging, setDragging] = useState<string | null>(null);
  const [marker, setMarker] = useState<{ id: string; relation: Relation } | null>(null);
  // The placement the last move computed: the drop and the announcements use
  // it, since they don't see the pointer.
  const last = useRef<{ active: string; over: string; p: SidebarPlacement | null } | null>(null);
  const showsLists = (id: string) => !closed.has(id);
  // Where the pointer is on the row it is over, as the collision check last
  // saw it: from dnd-kit's pointer and row rects, which agree while the list
  // autoscrolls (the event's delta counts the scroll too, so a pointer worked
  // out from it drifts by a row or more).
  const pointerOn = useRef<{ id: string; fraction: number | null } | null>(null);
  const placement = (e: DragMoveEvent): SidebarPlacement | null => {
    const { active, over } = e;
    if (over === null) return null;
    const a = drag.refs.get(String(active.id)), o = drag.refs.get(String(over.id));
    if (a === undefined || o === undefined) return null;
    const fraction = pointerOn.current?.id === String(over.id) ? pointerOn.current.fraction : null;
    return sidebarDrop(drag.layout, a, o, fraction, showsLists);
  };
  const track = (e: DragMoveEvent) => {
    const p = placement(e);
    const over = e.over === null ? "" : String(e.over.id);
    last.current = { active: String(e.active.id), over, p };
    const next = p === null || p.relation === "same" ? null : { id: over, relation: p.relation };
    setMarker((m) => (m?.id === next?.id && m?.relation === next?.relation ? m : next));
  };
  const lastRelation = (a: string, o: string): Relation =>
    last.current?.active === a && last.current.over === o ? (last.current.p?.relation ?? "same") : "same";
  const nameOf = (id: string) => drag.names.get(id) ?? "list";
  const a11y = useMemo(() => ({ announcements: announcements(nameOf, lastRelation), screenReaderInstructions }), [drag]);
  // The row under the pointer, else (a keyboard drag) the nearest. A group
  // goes only among top-level rows; a list in a group stands for its group then.
  const collision: CollisionDetection = (args) => {
    const group = drag.refs.get(String(args.active.id))?.kind === "group";
    const a = group ? { ...args, droppableContainers: args.droppableContainers.filter((c) => drag.refs.get(String(c.id))?.groupId === null) } : args;
    const under = pointerWithin(a);
    const hits = under.length > 0 ? under : closestCenter(a);
    const id = hits[0]?.id;
    pointerOn.current =
      id === undefined ? null : { id: String(id), fraction: pointerFraction(args.pointerCoordinates, args.droppableRects.get(id)) };
    return hits;
  };
  const endDrag = () => {
    swallowClickAfterDrop();
    setDragging(null);
    setMarker(null);
  };
  const onDragEnd = (e: DragEndEvent) => {
    endDrag();
    const p = placement(e);
    last.current = null;
    if (p === null || p.relation === "same") return;
    if (p.kind === "group") edits.placeGroup(p.sid, p.index, p.shown);
    else {
      edits.placeList(p.sid, { groupId: p.groupId, index: p.index, shown: p.shown });
      // Show the list where it went.
      if (p.groupId !== null) openGroup(p.groupId);
    }
  };
  const markerClass = (id: string) => (marker?.id === id ? ` drop-${marker.relation}` : "");

  // The full name for a rename: the sidebar shows a leading emoji as the icon.
  const rawName = (e: MenuEntry) =>
    (e.kind === "list" ? store.lists().find((l) => l.id === e.id)?.name : store.groups().find((g) => g.id === e.id)?.name) ?? e.name;

  const pick = (entry: MenuEntry, action: MenuAction) => {
    setMenu(null);
    const target: Target = { kind: entry.kind, id: entry.id, name: entry.name };
    if (action === "new_list") setDialog({ kind: "create_list", groupId: entry.id });
    else if (action === "rename") setDialog({ kind: "rename", target, initial: rawName(entry) });
    else setDialog({ kind: "delete", target });
  };

  const onMoreClick = (entry: MenuEntry, items: MenuItem[], e: MouseEvent<HTMLButtonElement>) => {
    const wasOpen = pressedOpen.current === entry.id;
    pressedOpen.current = null;
    if (wasOpen) return;
    const r = e.currentTarget.getBoundingClientRect();
    setMenu({ entry, items, at: { x: r.left, y: r.bottom + 2 }, returnFocus: e.currentTarget });
  };

  // Right-click, Shift+F10 or the context-menu key on a row. A key-opened
  // menu comes with no pointer position, so it opens under the row.
  const onContextMenu = (entry: MenuEntry, items: MenuItem[], e: MouseEvent<HTMLElement>) => {
    if (items.length === 0) return;
    e.preventDefault();
    const row = e.currentTarget.querySelector<HTMLElement>(".side-row");
    const r = (row ?? e.currentTarget).getBoundingClientRect();
    const fromKey = e.clientX === 0 && e.clientY === 0;
    setMenu({ entry, items, at: fromKey ? { x: r.left + 24, y: r.bottom } : { x: e.clientX, y: e.clientY }, returnFocus: row });
  };

  // A row and, when it has a menu, its ⋯ button. Siblings in one wrapper, so
  // the wrapper can take the drag without nesting buttons in links. `drag`
  // is "move" for a row that drags, "target" for the default list (a drop
  // goes just below it), or "none".
  const item = (entry: MenuEntry, row: ReactNode, drag: "move" | "target" | "none" = "none") => {
    const items = menuItems(entry, canArrange);
    const open = menu?.entry.id === entry.id;
    const props = {
      className: `side-item${open ? " menu-open" : ""}${markerClass(entry.id)}`,
      onContextMenu: (e: MouseEvent<HTMLElement>) => onContextMenu(entry, items, e),
    };
    const more = items.length > 0 && (
      <button
        type="button"
        className="side-more"
        aria-label={`More actions for ${entry.name}`}
        aria-haspopup="menu"
        aria-expanded={open}
        // A press on ⋯ opens its menu; it never starts a drag (drag.ts startsDrag).
        data-no-drag=""
        onPointerDown={() => {
          pressedOpen.current = open ? entry.id : null;
        }}
        // A press dragged off the button ends with no click to clear it.
        onPointerLeave={(e) => {
          if (leaveEndsPress(e.pointerType)) pressedOpen.current = null;
        }}
        onPointerCancel={() => {
          pressedOpen.current = null;
        }}
        onClick={(e) => onMoreClick(entry, items, e)}
      >
        {/* An SVG rather than "⋯": not every font has the glyph. */}
        <MoreIcon />
      </button>
    );
    if (canArrange && drag === "move") {
      return (
        <MovableItem id={entry.id} name={entry.name} {...props}>
          {row}
          {more}
        </MovableItem>
      );
    }
    if (canArrange && drag === "target") {
      return (
        <TargetItem id={entry.id} {...props}>
          {row}
          {more}
        </TargetItem>
      );
    }
    return (
      <div {...props}>
        {row}
        {more}
      </div>
    );
  };

  // `drag` as for item(): reference lists pass "none".
  const listLink = (l: SidebarListItem, nested = false, drag: "move" | "none" = "move") => (
    <li key={l.id}>
      {item(
        { kind: "list", id: l.id, name: l.name, isDefault: l.isDefault },
        <RouteLink
          to={{ view: "list", id: l.id }}
          className={`side-row${nested ? " nested" : ""}`}
          current={route.view === "list" && route.id === l.id}
          onNavigate={onNavigate}
        >
          <span className={`side-icon list-icon${l.accent ? ` accent-${l.accent}` : ""}`}>
            {l.emoji !== null ? <span className="emoji">{l.emoji}</span> : l.isDefault ? <HomeIcon /> : <ListIcon />}
          </span>
          <span className="side-name">{l.name}</span>
          {l.count !== null && l.count > 0 && <span className="side-count">{l.count}</span>}
        </RouteLink>,
        l.isDefault ? "target" : drag,
      )}
    </li>
  );

  return (
    <nav ref={navRef} className="sidebar" aria-label="Lists">
      <SearchBox route={route} onSubmit={onNavigate} />
      <div className="side-scroll">
        <ul className="side-list">
          {SMART_ORDER.map((smart) => (
            <li key={smart}>
              <RouteLink
                to={{ view: "smart", list: smart }}
                className="side-row"
                current={route.view === "smart" && route.list === smart}
                onNavigate={onNavigate}
              >
                <span className={`side-icon smart-${smart}`}>{SMART_ICONS[smart]}</span>
                <span className="side-name">{SMART_NAMES[smart]}</span>
                {/* Completed shows no count, as in the apps. */}
                {smart !== "completed" && counts[smart] > 0 && <span className="side-count">{counts[smart]}</span>}
              </RouteLink>
            </li>
          ))}
        </ul>
        <h2 className="side-heading">Lists</h2>
        <DndContext
          sensors={sensors}
          collisionDetection={collision}
          accessibility={a11y}
          onDragStart={({ active }) => {
            pointerOn.current = null;
            setDragging(String(active.id));
          }}
          // Rows can change size and place while the list scrolls.
          measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
          onDragMove={track}
          onDragOver={track}
          onDragEnd={onDragEnd}
          onDragCancel={endDrag}
        >
          <SortableContext items={drag.layout.top}>
            <ul className="side-list">
              {tree.top.map((e) =>
                e.kind === "list" ? (
                  listLink(e.list)
                ) : (
                  <li key={e.id}>
                    {item(
                      { kind: "group", id: e.id, name: e.name },
                      <button
                        type="button"
                        className="side-row side-group"
                        aria-expanded={!closed.has(e.id)}
                        onClick={() => toggle(e.id)}
                      >
                        <span className="side-chevron">
                          <ChevronIcon />
                        </span>
                        <span className="side-icon group-icon">
                          <FolderIcon />
                        </span>
                        <span className="side-name">{e.name}</span>
                      </button>,
                      "move",
                    )}
                    {!closed.has(e.id) && e.lists.length > 0 && (
                      <SortableContext items={(drag.layout.groups.get(e.id) ?? []).filter((id) => !drag.layout.fixed?.has(id))}>
                        <ul className="side-list">{e.lists.map((l) => listLink(l, true))}</ul>
                      </SortableContext>
                    )}
                  </li>
                ),
              )}
            </ul>
          </SortableContext>
          <DragGhost>
            {dragging !== null && (
              <div className="side-row side-ghost">
                <span className="side-icon">{drag.refs.get(dragging)?.kind === "group" ? <FolderIcon /> : <ListIcon />}</span>
                <span className="side-name">{nameOf(dragging)}</span>
              </div>
            )}
          </DragGhost>
        </DndContext>
        {tree.reference.length > 0 && (
          <>
            <h2 className="side-heading">Reference</h2>
            <ul className="side-list">{tree.reference.map((l) => listLink(l, false, "none"))}</ul>
          </>
        )}
        <div className="side-new">
          <button
            ref={newListRef}
            type="button"
            className="side-new-button"
            onClick={() => setDialog({ kind: "create_list", groupId: null })}
          >
            <PlusIcon />
            New list
          </button>
          {canArrange && (
            <button type="button" className="side-new-button" onClick={() => setDialog({ kind: "create_group" })}>
              <PlusIcon />
              New group
            </button>
          )}
        </div>
      </div>
      <div className="side-footer">{footer}</div>
      {menu !== null && (
        <SidebarMenu
          label={menu.entry.name}
          items={menu.items}
          at={menu.at}
          returnFocus={menu.returnFocus}
          onPick={(action) => pick(menu.entry, action)}
          onDismiss={dismissMenu}
        />
      )}
      {dialog?.kind === "create_list" && (
        <NamePrompt
          title="New list"
          submitLabel="Create"
          hint="Start the name with an emoji to use it as the list's icon."
          onCancel={() => setDialog(null)}
          onSubmit={(name) => {
            setDialog(null);
            const sid = edits.createList(name, dialog.groupId);
            if (sid === null) return;
            if (dialog.groupId !== null) openGroup(dialog.groupId);
            onListCreated(sid);
          }}
        />
      )}
      {dialog?.kind === "create_group" && (
        <NamePrompt
          title="New group"
          submitLabel="Create"
          onCancel={() => setDialog(null)}
          onSubmit={(name) => {
            setDialog(null);
            // A new group starts open: its sid isn't in `closed`.
            edits.createGroup(name);
          }}
        />
      )}
      {dialog?.kind === "rename" && (
        <NamePrompt
          title={dialog.target.kind === "list" ? "Rename list" : "Rename group"}
          submitLabel="Rename"
          initial={dialog.initial}
          onCancel={() => setDialog(null)}
          onSubmit={(name) => {
            setDialog(null);
            if (dialog.target.kind === "list") edits.renameList(dialog.target.id, name);
            else edits.renameGroup(dialog.target.id, name);
          }}
        />
      )}
      {dialog?.kind === "delete" && (
        <ConfirmDialog
          message={deleteMessage(dialog.target)}
          confirmLabel="Delete"
          onCancel={() => setDialog(null)}
          onConfirm={() => {
            setDialog(null);
            if (dialog.target.kind === "list") onDeletingList(dialog.target.id);
            confirmDelete(dialog.target, edits);
            setDeletedCount((n) => n + 1);
          }}
        />
      )}
    </nav>
  );
}

type ItemProps = { className: string; onContextMenu: (e: MouseEvent<HTMLElement>) => void; children: ReactNode };

/** A sidebar row that drags: anywhere with a mouse or a long press, or from its handle with the keyboard. */
function MovableItem({ id, name, className, onContextMenu, children }: ItemProps & { id: string; name: string }) {
  const { rowProps, handleProps, isDragging } = useSortableRow(id, { shift: false });
  return (
    <div {...rowProps} className={`${className} sortable${isDragging ? " dragging" : ""}`} onContextMenu={onContextMenu}>
      <DragHandle label={`Move ${name}`} handle={handleProps} />
      {children}
    </div>
  );
}

/** The default list: it doesn't move, but a drop on it goes just below it. */
function TargetItem({ id, className, onContextMenu, children }: ItemProps & { id: string }) {
  const { setNodeRef } = useDroppable({ id });
  return (
    <div ref={setNodeRef} className={className} onContextMenu={onContextMenu}>
      {children}
    </div>
  );
}
