import { DragOverlay } from "@dnd-kit/core";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { CSSProperties, KeyboardEventHandler, PointerEventHandler, ReactNode, TouchEventHandler } from "react";
import { createPortal } from "react-dom";
import { GripIcon } from "./icons.tsx";

/**
 * One sortable row's wiring. A mouse or touch drag starts anywhere on the row
 * (`rowProps`); the keyboard starts it from the row's handle only
 * (`handleProps`), because the row's own controls keep Space and Enter: the
 * open task's row completes it with Space, a link opens with Enter. With
 * `shift`, other rows move aside while dragging (one container); without, the
 * page shows a drop marker instead.
 */
export function useSortableRow(id: string, { shift = true, disabled = false }: { shift?: boolean; disabled?: boolean } = {}) {
  const s = useSortable({ id, disabled });
  const style: CSSProperties | undefined = shift ? { transform: CSS.Translate.toString(s.transform), transition: s.transition } : undefined;
  return {
    isDragging: s.isDragging,
    rowProps: {
      ref: s.setNodeRef,
      style,
      // dnd-kit types its listeners as Function; these are the sensors' activators (drag.ts).
      onPointerDown: s.listeners?.["onPointerDown"] as PointerEventHandler | undefined,
      onTouchStart: s.listeners?.["onTouchStart"] as TouchEventHandler | undefined,
    },
    handleProps: {
      ref: s.setActivatorNodeRef,
      ...s.attributes,
      onKeyDown: s.listeners?.["onKeyDown"] as KeyboardEventHandler | undefined,
    },
  };
}

/**
 * The keyboard's way into a drag: a button that shows only while it has
 * keyboard focus (a mouse or finger drags the row itself). `label` names the
 * row, e.g. "Move Buy milk".
 */
export function DragHandle({ label, handle }: { label: string; handle: ReturnType<typeof useSortableRow>["handleProps"] }) {
  const { ref, ...rest } = handle;
  return (
    <button type="button" className="drag-handle" ref={ref} {...rest} aria-label={label}>
      <GripIcon />
    </button>
  );
}

/**
 * The dragged row's copy, which follows the pointer. In a portal, so no
 * transformed ancestor (the virtualized rows) shifts it, and so the list can
 * unmount the source row while it scrolls out of view.
 */
export function DragGhost({ children }: { children: ReactNode }) {
  // No document when a view is rendered to markup (the tests); nothing drags there.
  if (typeof document === "undefined") return null;
  return createPortal(<DragOverlay className="drag-ghost">{children}</DragOverlay>, document.body);
}
