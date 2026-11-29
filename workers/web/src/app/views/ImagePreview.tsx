import { useRef, useState } from "react";
import { DownloadIcon, XIcon } from "./icons.tsx";
import { useModal } from "./use-modal.ts";

/** Whether a point lies outside a box: on a modal dialog's backdrop. */
export function outsideRect(r: { left: number; right: number; top: number; bottom: number }, x: number, y: number): boolean {
  return x < r.left || x > r.right || y < r.top || y > r.bottom;
}

/**
 * An image attachment shown in a modal <dialog>, with Download and Close.
 * Escape, Close, or a click on the backdrop dismisses it (unmount it to
 * close; useModal returns focus to the file's link). The image loads from the
 * BFF's attachment route like any same-origin image: the route's
 * `Content-Disposition: attachment` only affects navigation, and the page's
 * CSP already allows `img-src 'self'`. It isn't portalled: the App renders it,
 * and the App's root is never hidden.
 */
export function ImagePreview({
  href,
  name,
  onDownload,
  onClose,
}: {
  href: string;
  name: string;
  onDownload: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const pressedOutside = useRef(false);
  const [failed, setFailed] = useState(false);
  // Close takes focus: React doesn't write the autofocus attribute in the
  // browser, so showModal() would pick the first button (Download).
  useModal(ref, () => close.current?.focus());
  return (
    <dialog
      ref={ref}
      className="preview"
      aria-label={name}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      // A click on the backdrop closes it. Clicks on the backdrop and on the
      // dialog's own empty area both target the <dialog>, so the pointer's
      // position decides; and the press must start outside too, so a drag
      // that starts on the file name and ends outside doesn't close it.
      onPointerDown={(e) => {
        pressedOutside.current = outsideRect(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY);
      }}
      onClick={(e) => {
        const outside = outsideRect(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY);
        if (outside && pressedOutside.current) onClose();
        pressedOutside.current = false;
      }}
    >
      <div className="preview-bar">
        <span className="preview-name">{name}</span>
        <button type="button" className="text-button" onClick={onDownload}>
          <DownloadIcon /> Download
        </button>
        <button type="button" className="icon-button" aria-label="Close" ref={close} onClick={onClose}>
          <XIcon />
        </button>
      </div>
      {failed ? (
        <p className="preview-failed">Couldn't show this image. Download it to open it.</p>
      ) : (
        <img className="preview-image" src={href} alt={name} onError={() => setFailed(true)} />
      )}
    </dialog>
  );
}
