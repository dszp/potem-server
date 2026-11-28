import { type MouseEvent, type ReactNode, useCallback, useMemo, useRef, useState } from "react";
import type { SmartList } from "../../sync/feed.ts";
import { smartCounts } from "../../sync/smart-lists.ts";
import type { MirrorStore } from "../../sync/store.ts";
import type { Edits } from "../edits.ts";
import { type SidebarListItem, sidebarTree } from "../model.ts";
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
 * Where to go after a list is deleted: My Day, with no task open, when the
 * deleted list is the one shown (its tasks go with it); otherwise `route`
 * itself, unchanged.
 */
export function afterListDelete(route: Route, deletedSid: string): Route {
  return route.view === "list" && route.id === deletedSid ? MY_DAY : route;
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
  onListDeleted,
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
  /** A list was deleted here; the page leaves it if it is open. */
  onListDeleted: (sid: string) => void;
}) {
  const tasksV = useStoreKey(store, "tasks");
  const listsV = useStoreKey(store, "lists");
  const counts = useMemo(() => smartCounts(store, { today }), [store, today, tasksV]);
  const tree = useMemo(() => sidebarTree(store), [store, tasksV, listsV]);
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
  // a drag handle can wrap the item later without nesting buttons in links.
  const item = (entry: MenuEntry, row: ReactNode) => {
    const items = menuItems(entry, canArrange);
    const open = menu?.entry.id === entry.id;
    return (
      <div className={`side-item${open ? " menu-open" : ""}`} onContextMenu={(e) => onContextMenu(entry, items, e)}>
        {row}
        {items.length > 0 && (
          <button
            type="button"
            className="side-more"
            aria-label={`More actions for ${entry.name}`}
            aria-haspopup="menu"
            aria-expanded={open}
            onPointerDown={() => {
              pressedOpen.current = open ? entry.id : null;
            }}
            onClick={(e) => onMoreClick(entry, items, e)}
          >
            {/* An SVG rather than "⋯": not every font has the glyph. */}
            <MoreIcon />
          </button>
        )}
      </div>
    );
  };

  const listLink = (l: SidebarListItem, nested = false) => (
    <li key={l.id}>
      {item(
        // The home icon is the default list's (sidebarTree).
        { kind: "list", id: l.id, name: l.name, isDefault: l.icon === "home" },
        <RouteLink
          to={{ view: "list", id: l.id }}
          className={`side-row${nested ? " nested" : ""}`}
          current={route.view === "list" && route.id === l.id}
          onNavigate={onNavigate}
        >
          <span className={`side-icon list-icon${l.accent ? ` accent-${l.accent}` : ""}`}>
            {l.emoji !== null ? <span className="emoji">{l.emoji}</span> : l.icon === "home" ? <HomeIcon /> : <ListIcon />}
          </span>
          <span className="side-name">{l.name}</span>
          {l.count !== null && l.count > 0 && <span className="side-count">{l.count}</span>}
        </RouteLink>,
      )}
    </li>
  );

  return (
    <nav className="sidebar" aria-label="Lists">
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
                )}
                {!closed.has(e.id) && e.lists.length > 0 && <ul className="side-list">{e.lists.map((l) => listLink(l, true))}</ul>}
              </li>
            ),
          )}
        </ul>
        {tree.reference.length > 0 && (
          <>
            <h2 className="side-heading">Reference</h2>
            <ul className="side-list">{tree.reference.map((l) => listLink(l))}</ul>
          </>
        )}
        <div className="side-new">
          <button type="button" className="side-new-button" onClick={() => setDialog({ kind: "create_list", groupId: null })}>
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
            confirmDelete(dialog.target, edits);
            if (dialog.target.kind === "list") onListDeleted(dialog.target.id);
          }}
        />
      )}
    </nav>
  );
}
