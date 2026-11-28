import { type RefObject, useEffect, useRef } from "react";
import { createPortal } from "react-dom";

/**
 * Shows the <dialog> modally while the component is mounted, and on unmount
 * puts focus back where it was when it opened. The browser's own return of
 * focus doesn't happen here: React removes the dialog from the page before
 * this cleanup runs, and a removed dialog leaves focus on <body>.
 * `onOpen` runs once the dialog is showing (to focus or select a field).
 */
export function useModal(ref: RefObject<HTMLDialogElement | null>, onOpen?: () => void): void {
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    const back = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!d.open) d.showModal();
    onOpen?.();
    return () => {
      if (d.open) d.close();
      if (back?.isConnected) back.focus();
    };
    // Once per mount: onOpen is read when the dialog opens.
  }, []);
}

/**
 * A modal question with Cancel and a confirm button, on the page's own
 * <dialog> rather than window.confirm: the browser keeps focus inside it,
 * Escape cancels, and closing it returns focus to where it was (useModal).
 * Render it to ask; unmount it to dismiss. Cancel has focus first, so a stray Enter or
 * Space doesn't delete. It renders into <body>: on a narrow screen the pane
 * that asks can be hidden (display: none), which would hide the dialog too.
 */
export function ConfirmDialog({
  message,
  confirmLabel,
  onConfirm,
  onCancel,
}: {
  message: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useModal(ref);
  return createPortal(
    <dialog
      ref={ref}
      className="confirm"
      aria-label={message}
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
    >
      <p>{message}</p>
      <div className="confirm-buttons">
        <button type="button" autoFocus onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="danger" onClick={onConfirm}>
          {confirmLabel}
        </button>
      </div>
    </dialog>,
    document.body,
  );
}
