import { type KeyboardEvent, useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";

/** A sidebar row the menu acts on. */
export type MenuEntry =
  | { kind: "list"; id: string; name: string; isDefault: boolean }
  | { kind: "group"; id: string; name: string };

export type MenuAction = "new_list" | "rename" | "delete";
export interface MenuItem {
  action: MenuAction;
  label: string;
}

/**
 * The row's menu items; none means the row has no menu. The default list
 * can't be renamed or deleted (To Do refuses both). Group edits are Substrate
 * writes, so a server without list_appearance_write gets no group menu.
 */
export function menuItems(entry: MenuEntry, canArrange: boolean): MenuItem[] {
  if (entry.kind === "list") {
    return entry.isDefault
      ? []
      : [
          { action: "rename", label: "Rename…" },
          { action: "delete", label: "Delete list…" },
        ];
  }
  if (!canArrange) return [];
  return [
    { action: "new_list", label: "New list in group…" },
    { action: "rename", label: "Rename…" },
    { action: "delete", label: "Delete group…" },
  ];
}

/**
 * The item a key moves focus to (wrapping), or null for a key the menu
 * doesn't handle. `current` is -1 when no item has focus: ArrowUp then goes
 * to the last item and ArrowDown to the first.
 */
export function nextItem(current: number, key: string, length: number): number | null {
  if (current === -1 && (key === "ArrowUp" || key === "ArrowDown")) return key === "ArrowUp" ? length - 1 : 0;
  switch (key) {
    case "ArrowDown":
      return (current + 1) % length;
    case "ArrowUp":
      return (current - 1 + length) % length;
    case "Home":
      return 0;
    case "End":
      return length - 1;
    default:
      return null;
  }
}

const EDGE = 8;

/**
 * A row's menu, open at `at` (viewport coordinates) and kept inside the
 * window. The first item has focus; the arrows, Home and End move it. Escape,
 * Tab and a pick put focus back on `returnFocus` (the ⋯ button or the
 * row) before telling the caller; a click elsewhere, a scroll that moves the
 * row or a resize dismiss it without moving focus, since the user has moved
 * on. It renders into <body>: position: fixed inside the sidebar's scroller would scroll away
 * from where it opened.
 */
export function SidebarMenu({
  label,
  items,
  at,
  returnFocus,
  onPick,
  onDismiss,
}: {
  label: string;
  items: readonly MenuItem[];
  at: { x: number; y: number };
  returnFocus: HTMLElement | null;
  onPick: (action: MenuAction) => void;
  onDismiss: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    el.style.left = `${Math.max(EDGE, Math.min(at.x, window.innerWidth - r.width - EDGE))}px`;
    el.style.top = `${Math.max(EDGE, Math.min(at.y, window.innerHeight - r.height - EDGE))}px`;
    itemRefs.current[0]?.focus();
  }, [at.x, at.y]);

  useEffect(() => {
    const outside = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) onDismiss();
    };
    // A scroll that moves the row away from the menu closes it. A scroll
    // event can arrive after the menu opens for a scroll that happened
    // before (the browser bringing the clicked row into view), so the test
    // is whether the row moved, not whether anything scrolled.
    const anchorTop = returnFocus?.getBoundingClientRect().top ?? null;
    const scrolled = () => {
      const top = returnFocus?.isConnected ? returnFocus.getBoundingClientRect().top : null;
      if (anchorTop === null || top === null || Math.abs(top - anchorTop) > 1) onDismiss();
    };
    const dismiss = () => onDismiss();
    document.addEventListener("pointerdown", outside, true);
    // Capture: the sidebar's own scroller doesn't bubble its scroll events.
    document.addEventListener("scroll", scrolled, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("blur", dismiss);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("scroll", scrolled, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
    };
  }, [onDismiss, returnFocus]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      returnFocus?.focus();
      onDismiss();
      return;
    }
    if (e.key === "Tab") {
      // Back to the opener, and the browser's Tab moves on from there: the
      // menu sits at the end of <body>, past the rest of the page.
      returnFocus?.focus();
      onDismiss();
      return;
    }
    const current = itemRefs.current.findIndex((b) => b === document.activeElement);
    const next = nextItem(current, e.key, items.length);
    if (next === null) return;
    e.preventDefault();
    itemRefs.current[next]?.focus();
  };

  return createPortal(
    <div
      ref={ref}
      className="side-menu"
      role="menu"
      aria-label={label}
      style={{ left: at.x, top: at.y }}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((item, i) => (
        <button
          key={item.action}
          ref={(b) => {
            itemRefs.current[i] = b;
          }}
          type="button"
          role="menuitem"
          tabIndex={-1}
          className={item.action === "delete" ? "danger" : undefined}
          onClick={() => {
            returnFocus?.focus();
            onPick(item.action);
          }}
        >
          {item.label}
        </button>
      ))}
    </div>,
    document.body,
  );
}
