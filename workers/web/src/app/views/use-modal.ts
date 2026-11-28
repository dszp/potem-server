import { type RefObject, useEffect } from "react";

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
