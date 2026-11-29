import { useEffect, useState, useSyncExternalStore } from "react";
import type { Notice, Notices } from "../editing.ts";
import { editStatusText, noticeText, waitingText } from "../model.ts";
import type { Connectivity, ConnectivityState } from "../offline.ts";
import type { Outbox } from "../../sync/outbox.ts";
import { visibleTimeout } from "../visible-timer.ts";
import { XIcon } from "./icons.tsx";

/** How long a notice stays, counted while the page is visible, before it goes away on its own. */
const NOTICE_MS = 6_000;

/** A new version of the app waiting to take over; the host supplies it (sw-register.ts). */
export interface UpdateWatch {
  ready(): boolean;
  subscribe(listener: () => void): () => void;
  /** Takes the new version live and reloads the page. */
  apply(): void;
}

/** "A new version is ready." with a Reload button, once one waits; nothing before. */
export function UpdatePrompt({ update }: { update: UpdateWatch }) {
  const ready = useSyncExternalStore(update.subscribe, update.ready, update.ready);
  if (!ready) return null;
  return (
    <p className="notice">
      <span>A new version is ready.</span>
      <button type="button" className="notice-action" onClick={() => update.apply()}>
        Reload
      </button>
    </p>
  );
}

/**
 * The corner of the page that reports on edits: "Saving…" while the outbox
 * holds unsent ones, that edits will be sent once back online (with how many wait),
 * and a notice for each edit the server refused or partly skipped. Online
 * comes from the page's one connectivity source. Screen readers hear the
 * notices (role="status"), not the status line.
 */
export function EditStatus({
  outbox,
  notices,
  connectivity,
  message = null,
  update,
  stored,
}: {
  outbox: Pick<Outbox, "unsent" | "subscribe">;
  notices: Notices;
  connectivity: Pick<Connectivity, "state" | "subscribe">;
  /** A line the page shows once, until dismissed (edits a server switch discarded). */
  message?: string | null;
  /** A new version of the app, when the host can have one. */
  update?: UpdateWatch;
  /** The page keeps edits in storage (not memory only), so the offline line may say they are saved. */
  stored: boolean;
}) {
  const unsent = useSyncExternalStore(outbox.subscribe, () => outbox.unsent().length);
  const state = useSyncExternalStore(connectivity.subscribe, connectivity.state);
  const items = useSyncExternalStore(notices.subscribe, notices.list);
  const [shownMessage, setShownMessage] = useState(message);
  return (
    <div className="edit-status">
      <div className="notices" role="status" aria-live="polite">
        {shownMessage && (
          <p className="notice">
            <span>{shownMessage}</span>
            <button type="button" className="icon-button" aria-label="Dismiss" onClick={() => setShownMessage(null)}>
              <XIcon />
            </button>
          </p>
        )}
        {update && <UpdatePrompt update={update} />}
        {items.map((n) => (
          <NoticeItem key={n.id} notice={n} onDismiss={() => notices.dismiss(n.id)} />
        ))}
      </div>
      {/* Outside the live region: a screen reader shouldn't announce every save. */}
      <StatusLine state={state} unsent={unsent} stored={stored} />
    </div>
  );
}

/** The status line: nothing, "Saving…", or the offline or server sentence with the count of edits waiting beside it. */
export function StatusLine({ state, unsent, stored }: { state: ConnectivityState; unsent: number; stored: boolean }) {
  const text = editStatusText(unsent > 0, state, stored);
  if (text === null) return null;
  const waiting = state === "online" ? null : waitingText(unsent);
  return (
    <p className="saving">
      {text}
      {waiting !== null && (
        <>
          {" "}
          <span className="waiting">{waiting}</span>
        </>
      )}
    </p>
  );
}

/**
 * Writes `text` to the clipboard: true when it worked. False, never a throw,
 * when the page has no clipboard (an insecure origin, an old browser) or the
 * browser refuses the write.
 */
export async function copyText(text: string, clipboard: Pick<Clipboard, "writeText"> | undefined): Promise<boolean> {
  if (!clipboard) return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * One notice. It goes away after NOTICE_MS of the page being visible, except
 * one holding a refused note's text: that stays until dismissed, so the text
 * can still be copied.
 */
export function NoticeItem({ notice, onDismiss }: { notice: Notice; onDismiss: () => void }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  const recover = notice.recoverText;
  useEffect(() => {
    if (recover !== undefined) return;
    return visibleTimeout(document, NOTICE_MS, onDismiss);
    // The notice's id fixes it; a fresh onDismiss each render mustn't restart the timer.
  }, [notice.id]);
  return (
    <p className="notice">
      <span>
        {noticeText(notice.op, notice.error, notice.fields)}
        {/* Selectable, so it can be copied and looked up in the server's mutation log. */}
        {notice.mutationId !== undefined && <span className="notice-ref">Edit ID {notice.mutationId}</span>}
      </span>
      {recover !== undefined && (
        <button
          type="button"
          className="notice-action"
          onClick={() => void copyText(recover, navigator.clipboard).then(setCopied)}
        >
          {copied === true ? "Copied" : copied === false ? "Couldn't copy" : "Copy my text"}
        </button>
      )}
      <button type="button" className="icon-button" aria-label="Dismiss" onClick={onDismiss}>
        <XIcon />
      </button>
    </p>
  );
}
