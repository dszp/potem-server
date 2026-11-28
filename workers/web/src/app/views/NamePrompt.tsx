import { useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useModal } from "./ConfirmDialog.tsx";

/** The name as it will be sent: trimmed, or null when nothing is left. */
export function nameFromInput(typed: string): string | null {
  const n = typed.trim();
  return n === "" ? null : n;
}

/**
 * Asks for a name, to create or rename a list or group. The same <dialog>
 * handling as ConfirmDialog (useModal): modal, Escape cancels, closing
 * returns focus to where it was, rendered into <body>. The field has focus with its text
 * selected, so a rename can be typed over. The submit button is disabled
 * while the name is blank. Render it to ask; unmount it to dismiss.
 */
export function NamePrompt({
  title,
  submitLabel,
  initial = "",
  hint,
  onSubmit,
  onCancel,
}: {
  title: string;
  submitLabel: string;
  initial?: string;
  hint?: string;
  onSubmit: (name: string) => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(initial);
  const titleId = useId();
  const hintId = useId();
  useModal(ref, () => input.current?.select());
  const name = nameFromInput(value);
  return createPortal(
    <dialog
      ref={ref}
      className="confirm name-prompt"
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (name !== null) onSubmit(name);
        }}
      >
        <h2 id={titleId}>{title}</h2>
        <input
          ref={input}
          className="name-input"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          aria-labelledby={titleId}
          aria-describedby={hint ? hintId : undefined}
          autoComplete="off"
          autoFocus
        />
        {hint && (
          <p id={hintId} className="small muted">
            {hint}
          </p>
        )}
        <div className="confirm-buttons">
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={name === null}>
            {submitLabel}
          </button>
        </div>
      </form>
    </dialog>,
    document.body,
  );
}
