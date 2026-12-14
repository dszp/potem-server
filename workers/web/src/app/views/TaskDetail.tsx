import { DndContext, type DragEndEvent, closestCenter } from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { type DragEvent, type ReactNode, type RefObject, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { MirrorStore, MirrorTask } from "../../sync/store.ts";
import { caretFromClick, focusAt } from "../caret.ts";
import { announcements, dropIndex, dropRelation, screenReaderInstructions, swallowClickAfterDrop, useDragSensors } from "../drag.ts";
import { DateEntry } from "../edit-session.ts";
import type { Edits } from "../edits.ts";
import { looksLikeMarkdown } from "../markdown.ts";
import { addingDatedLine, localDay } from "../note-text.ts";
import {
  accentOf,
  canPreview,
  createdLabel,
  dateLabel,
  describeRecurrence,
  instantLabel,
  moveTargets,
  neighborAfterRemoval,
  noteEdit,
  noteText,
  orderedSteps,
  reminderFromInput,
  reminderInputValue,
  plainLinks,
  safeHref,
  sidebarTree,
  sizeLabel,
  splitListName,
  uploadFailureText,
} from "../model.ts";
import type { Upload, Uploader } from "../uploads.ts";
import { useStoreKey } from "../use-store.ts";
import { AddTask } from "./AddTask.tsx";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { EditableText, useEditSession } from "./EditableText.tsx";
import {
  BackIcon,
  BellIcon,
  CalendarIcon,
  CalendarPlusIcon,
  DownloadIcon,
  FileIcon,
  FormattedIcon,
  HomeIcon,
  LinkIcon,
  ListIcon,
  NoteIcon,
  PencilIcon,
  RepeatIcon,
  SunIcon,
  TrashIcon,
  XIcon,
} from "./icons.tsx";
import { LinkedText } from "./LinkedText.tsx";
import { SourceCard } from "./SourceCard.tsx";
import { MarkdownNote, useFormatMarkdown } from "./MarkdownNote.tsx";
import { MAX_EVERY, PRESETS, formValid, type RepeatRule, type RepeatUnit, type Weekday, WEEKDAYS, presetRule, ruleOf, weekdayOf } from "../repeat.ts";
import { nextItem } from "./SidebarMenu.tsx";
import { DragGhost, DragHandle, useSortableRow } from "./Sortable.tsx";
import { CompleteButton, StarButton } from "./TaskRow.tsx";

/**
 * One task: title and steps, My Day, reminder, due date, repeat, links and files, the note, and the
 * list and creation date. With `edits` the title, steps, My Day, reminder, due date, repeat, a text
 * note and the list can be changed and the task deleted; links stay read-only, as does an HTML note (a
 * flagged email's formatting would be lost if it were sent back as text). Without `edits` (a task that
 * isn't in the store) everything is read-only. The note and every title are untrusted and render as
 * text; only http:, https: and mailto: URLs become links. `task` shows a task that isn't in the store
 * (an old search hit, loaded from the server); `placeholder` stands in for it while it loads or when
 * it didn't. Each file links to `attachmentUrl(id)`. A click on a file calls `onOpenAttachment`
 * instead of navigating, so the session can be checked before the download starts; the link still
 * works without script. A click on an image calls `onPreviewAttachment` when given, and its row gets a
 * Download button. `onDeleted` runs after the task is deleted here, to close the pane. With `edits`
 * and `stepOrder` the steps reorder by dragging. With `edits` each file can be deleted; with `uploads`
 * too, files can be added ("Add file", or dropped on the pane) and the task's uploads are listed under
 * its files until they arrive or, failed, are dismissed.
 */
export function TaskDetail({
  store,
  id,
  today,
  timeZone,
  onBack,
  backTo,
  attachmentUrl,
  onOpenAttachment,
  onPreviewAttachment,
  edits,
  onDeleted,
  myDay,
  stepOrder = false,
  uploads,
  online = true,
  task,
  placeholder,
}: {
  store: MirrorStore;
  id: string;
  today: string;
  timeZone: string;
  onBack: () => void;
  /**
   * Where Back leads when that isn't just the list (My Day's suggestions): its
   * name labels the button, which then shows at every width, not only on a
   * narrow screen.
   */
  backTo?: string;
  /** The URL a file's link points to. */
  attachmentUrl: (id: string) => string;
  onOpenAttachment: (id: string, name: string) => void;
  /** Opens an image attachment in the preview. */
  onPreviewAttachment?: (id: string, name: string) => void;
  edits?: Edits;
  onDeleted?: () => void;
  /** Whether the server has My Day on (capabilities.my_day); off hides the My Day row. */
  myDay: boolean;
  /** Whether steps can be reordered (canReorderSteps). */
  stepOrder?: boolean;
  /** The uploader, when the server takes uploads (canUploadAttachments); used only with `edits`. */
  uploads?: Uploader;
  /** false while offline: adding, downloading and previewing files are refused (FilesCard). */
  online?: boolean;
  task?: MirrorTask;
  placeholder?: ReactNode;
}) {
  useStoreKey(store, { task: id });
  const listsV = useStoreKey(store, "lists");
  useStoreKey(store, "adapters");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmFile, setConfirmFile] = useState<{ id: string; name: string } | null>(null);
  const [dropping, setDropping] = useState(false);
  // Files refused in the page (over 25 MiB, or empty): they never reach the
  // uploader, so their rows are kept here, per task, until dismissed.
  const [refused, setRefused] = useState<readonly { key: number; taskId: string; name: string; reason: string }[]>([]);
  const refusedKey = useRef(0);
  // The pending list doubles as the server snapshot, which the view tests render with.
  const pendingUploads = uploads?.pending ?? noUploads;
  const allUploads = useSyncExternalStore(uploads?.subscribe ?? noSubscribe, pendingUploads, pendingUploads);
  // After a step is deleted, focus goes to the next step (else the previous),
  // or the add-step box: the deleted step's button is gone, and focus would
  // otherwise fall to the page.
  const stepFocus = useRef<string | null>(null);
  const stepList = useRef<HTMLUListElement>(null);
  const addStepBox = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const target = stepFocus.current;
    if (target === null) return;
    stepFocus.current = null;
    const row = target === "" ? null : stepList.current?.querySelector<HTMLElement>(`[data-step="${CSS.escape(target)}"] .editable`);
    (row ?? addStepBox.current)?.focus();
  });
  const t = task ?? (placeholder === undefined ? store.task(id) : undefined);
  // Lists only: the tree's task counts aren't shown here.
  const targets = useMemo(() => (edits && t ? moveTargets(sidebarTree(store), t.list_id) : []), [store, listsV, edits, t?.list_id]);

  const header = (
    <header className="pane-header detail-header">
      <button type="button" className={backTo === undefined ? "back" : "back always"} onClick={onBack}>
        <BackIcon /> {backTo ?? "Back"}
      </button>
    </header>
  );
  if (!t) {
    return (
      <aside className="detail-pane" aria-label="Task">
        {header}
        {placeholder ?? <p className="empty">This task isn't in your synced tasks.</p>}
      </aside>
    );
  }

  // The task's adapter as /sync/info lists it; only an active one is shown (a paused or errored adapter isn't keeping anything in step).
  const adapter = t.source === null ? undefined : store.adapters().find((a) => a.id === t.source!.adapter && a.state === "active");
  const done = t.status === "completed";
  const important = t.importance === "high";
  const steps = orderedSteps(t.steps);
  const inMyDay = t.my_day.committed_day === today;
  const due = t.due === null ? null : dateLabel(t.due, today);
  const reminder = t.reminder.on && t.reminder.at !== null ? instantLabel(t.reminder.at, timeZone) : null;
  const repeat = describeRecurrence(t.recurrence);
  const note = noteText(t.body);
  const noteEditable = edits !== undefined && (t.body === null || t.body.type === "text");
  const list = t.list_id === null ? undefined : store.list(t.list_id);
  const listName = list ? splitListName(list.name ?? "Untitled list") : null;
  const listAccent = accentOf(list?.theme.color);
  const created = createdLabel(t.created_at, today, timeZone);
  const uploader = edits ? uploads : undefined;
  const addFiles = (files: Iterable<File>) => {
    if (!uploader) return;
    for (const f of files) {
      if (!online) {
        // Dropped on the pane: uploads are refused offline, not queued.
        setRefused((prev) => [...prev, { key: ++refusedKey.current, taskId: t.id, name: f.name, reason: "offline" }]);
        continue;
      }
      const r = uploader.add(t.id, f);
      if ("refused" in r && r.refused !== "stopped") {
        const reason = r.refused;
        setRefused((prev) => [...prev, { key: ++refusedKey.current, taskId: t.id, name: f.name, reason }]);
      }
    }
  };
  // Only a drag carrying files is taken; text or a link dragged over the
  // pane is left to the browser.
  const dropProps = uploader
    ? {
        onDragOver: (e: DragEvent) => {
          if (!carriesFiles(e)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
          setDropping(true);
        },
        onDragLeave: (e: DragEvent) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
        },
        onDrop: (e: DragEvent) => {
          if (!carriesFiles(e)) return;
          e.preventDefault();
          setDropping(false);
          addFiles(Array.from(e.dataTransfer.files));
        },
      }
    : {};

  return (
    <aside className={`detail-pane${dropping ? " dropping" : ""}`} aria-label="Task" {...dropProps}>
      {header}
      <div className="detail-scroll">
        <section className="card">
          <div className="detail-title-row">
            <CompleteButton done={done} onToggle={edits && (() => edits.setCompleted(t.id, !done))} />
            <h2 className={`detail-title${done ? " done" : ""}`}>
              {edits ? (
                <EditableText key={t.id} value={t.title} label="Rename task" onCommit={(title) => edits.rename(t.id, title)} />
              ) : (
                t.title
              )}
            </h2>
            <StarButton on={important} onToggle={edits && (() => edits.setImportant(t.id, !important))} />
          </div>
          {steps.length > 0 && (
            <Steps
              steps={steps}
              listRef={stepList}
              sortable={edits !== undefined && stepOrder}
              onReorder={(sid, index, shown) => edits?.reorderStep(sid, index, shown)}
              renderStep={(s) => (
                <>
                  <CompleteButton done={s.checked} onToggle={edits && (() => edits.setStepChecked(s.id, !s.checked))} />
                  {edits ? (
                    <>
                      <EditableText
                        className="step-title"
                        value={s.title ?? ""}
                        label="Rename step"
                        onCommit={(title) => edits.renameStep(s.id, title)}
                      />
                      <button
                        type="button"
                        className="icon-button step-delete"
                        aria-label={`Delete step: ${s.title ?? ""}`}
                        onClick={() => {
                          stepFocus.current = neighborAfterRemoval(steps.map((x) => x.id), s.id) ?? "";
                          edits.removeStep(s.id);
                        }}
                      >
                        <XIcon />
                      </button>
                    </>
                  ) : (
                    <span className="step-title">{s.title ?? ""}</span>
                  )}
                </>
              )}
            />
          )}
          {edits && (
            <div className="step-add">
              <AddTask
                inputRef={addStepBox}
                placeholder={steps.length > 0 ? "Next step" : "Add step"}
                onAdd={(title) => {
                  edits.addStep(t.id, title);
                  return true;
                }}
              />
            </div>
          )}
          {!t.subresources_complete && <p className="muted small">Steps, links and files haven't synced yet.</p>}
        </section>

        {myDay && <section className="card">
          {edits ? (
            <button
              type="button"
              className={`detail-line detail-button${inMyDay ? " set" : ""}`}
              aria-pressed={inMyDay}
              onClick={() => edits.setMyDay(t.id, !inMyDay)}
            >
              <SunIcon /> {inMyDay ? "Added to My Day" : "Add to My Day"}
            </button>
          ) : (
            <p className={`detail-line${inMyDay ? " set" : ""}`}>
              <SunIcon /> {inMyDay ? "Added to My Day" : "Not in My Day"}
            </p>
          )}
        </section>}

        <section className="card">
          {edits ? (
            <ReminderRow
              key={`r-${t.id}`}
              at={t.reminder.on ? t.reminder.at : null}
              label={t.reminder.on ? reminder : null}
              onChange={(v) => edits.setReminder(t.id, v)}
            />
          ) : (
            <p className={`detail-line${reminder ? " set" : ""}`}>
              <BellIcon /> {reminder ? `Remind me ${reminder}` : "No reminder"}
            </p>
          )}
          {edits ? (
            <DueRow
              key={`d-${t.id}`}
              due={t.due}
              label={due ? `Due ${due.text}` : null}
              tone={due ? (done ? "future" : due.tone) : null}
              onChange={(v) => edits.setDue(t.id, v)}
            />
          ) : (
            <p className={`detail-line${due ? ` set due-${done ? "future" : due.tone}` : ""}`}>
              <CalendarIcon /> {due ? `Due ${due.text}` : "No due date"}
            </p>
          )}
          {edits ? (
            <RepeatRow
              key={`p-${t.id}`}
              recurrence={t.recurrence}
              label={repeat}
              due={t.due ?? today}
              onChange={(rule) => edits.setRepeat(t.id, rule)}
            />
          ) : (
            <p className={`detail-line${repeat ? " set" : ""}`}>
              <RepeatIcon /> {repeat ?? "Doesn't repeat"}
            </p>
          )}
        </section>

        {t.source !== null && <SourceCard source={t.source} timeZone={timeZone} synced={adapter && { name: adapter.name, fields: adapter.synced_fields }} />}

        <FilesCard
          attachmentUrl={attachmentUrl}
          links={plainLinks(t)}
          attachments={t.attachments}
          uploads={allUploads.filter((u) => u.taskId === t.id)}
          refused={refused.filter((r) => r.taskId === t.id)}
          onOpen={onOpenAttachment}
          onPreview={onPreviewAttachment}
          onDelete={edits && ((a) => setConfirmFile(a))}
          onAdd={uploader && addFiles}
          onDismissUpload={(sid) => uploads?.dismiss(sid)}
          onDismissRefused={(key) => setRefused((prev) => prev.filter((r) => r.key !== key))}
          online={online}
        />

        {noteEditable ? (
          <NoteEditor key={t.id} text={note} onSave={(text) => edits!.setNotes(t.id, text)} />
        ) : (
          (note !== "" || edits) &&
          (t.body?.type === "html" ? (
            <section className="card note">
              <LinkedText text={note} />
              {edits && <p className="muted small note-readonly">Edit this note in the Potem app.</p>}
            </section>
          ) : (
            <NoteCard text={note} />
          ))
        )}
      </div>
      <footer className="detail-footer">
        {edits && targets.length > 0 ? (
          <label className={`detail-list move${listAccent ? ` accent-${listAccent}` : ""}`}>
            <span className="list-icon">{listName?.emoji ?? (list?.wellknown === "defaultList" ? <HomeIcon /> : <ListIcon />)}</span>
            <select
              aria-label="Move to list"
              value=""
              onChange={(e) => {
                if (e.target.value !== "") edits.move(t.id, e.target.value);
              }}
            >
              <option value="" disabled>
                {listName?.title ?? "No list"}
              </option>
              {targets.map((m) =>
                m.kind === "list" ? (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ) : (
                  <optgroup key={m.id} label={m.label}>
                    {m.lists.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.label}
                      </option>
                    ))}
                  </optgroup>
                ),
              )}
            </select>
          </label>
        ) : (
          listName && (
            <span className={`detail-list${listAccent ? ` accent-${listAccent}` : ""}`}>
              <span className="list-icon">{listName.emoji ?? (list?.wellknown === "defaultList" ? <HomeIcon /> : <ListIcon />)}</span>{" "}
              {listName.title}
            </span>
          )
        )}
        {created && <span className="muted small">{created}</span>}
        {edits && (
          <button type="button" className="icon-button detail-delete" aria-label="Delete task" onClick={() => setConfirmDelete(true)}>
            <TrashIcon />
          </button>
        )}
      </footer>
      {edits && confirmFile && (
        <ConfirmDialog
          message={`Delete “${confirmFile.name}”?`}
          confirmLabel="Delete"
          onCancel={() => setConfirmFile(null)}
          onConfirm={() => {
            setConfirmFile(null);
            edits.removeAttachment(confirmFile.id);
          }}
        />
      )}
      {edits && confirmDelete && (
        <ConfirmDialog
          message={`Delete “${t.title}”?`}
          confirmLabel="Delete"
          onCancel={() => setConfirmDelete(false)}
          onConfirm={() => {
            setConfirmDelete(false);
            edits.remove(t.id);
            onDeleted?.();
          }}
        />
      )}
    </aside>
  );
}

/** Shown beside the disabled Add file while offline (uploads are refused, not queued). */
export const OFFLINE_ADD = "Connect to add files.";

const noSubscribe = () => () => {};
const NO_UPLOADS: readonly Upload[] = [];
const noUploads = () => NO_UPLOADS;

const carriesFiles = (e: DragEvent) => Array.from(e.dataTransfer.types).includes("Files");

/**
 * The links and files card: each link, each file (a click downloads it;
 * with `onDelete` a Delete button asks first), then the task's uploads and
 * the files refused for size, then "Add file" with `onAdd`. Hidden when it
 * would be empty.
 */
export function FilesCard({
  attachmentUrl,
  links,
  attachments,
  uploads,
  refused,
  onOpen,
  onPreview,
  onDelete,
  onAdd,
  onDismissUpload,
  onDismissRefused,
  online = true,
}: {
  /** The URL a file's link points to. */
  attachmentUrl: (id: string) => string;
  links: MirrorTask["links"];
  attachments: MirrorTask["attachments"];
  uploads: readonly Upload[];
  refused: readonly { key: number; name: string; reason: string }[];
  onOpen: (id: string, name: string) => void;
  /** Opens an image in the preview; without it, an image downloads like any file. */
  onPreview?: (id: string, name: string) => void;
  onDelete?: (a: { id: string; name: string }) => void;
  onAdd?: (files: Iterable<File>) => void;
  onDismissUpload: (sid: string) => void;
  onDismissRefused: (key: number) => void;
  /** false: adding, downloading and previewing need the network, so they are refused. */
  online?: boolean;
}) {
  const picker = useRef<HTMLInputElement>(null);
  if (links.length + attachments.length + uploads.length + refused.length === 0 && !onAdd) return null;
  return (
    <section className="card">
      {links.map((l) => {
        const href = safeHref(l.url);
        const text = l.title ?? l.app ?? l.url ?? "Link";
        return (
          <p key={l.id} className="detail-line">
            <LinkIcon />{" "}
            {href !== null ? (
              <a href={href} target="_blank" rel="noopener noreferrer">
                {text}
              </a>
            ) : (
              <span>{text}</span>
            )}
          </p>
        );
      })}
      {attachments.map((a) => {
        const name = a.name ?? "File";
        const size = sizeLabel(a.size);
        const href = attachmentUrl(a.id);
        const preview = onPreview && canPreview(a.content_type) ? onPreview : null;
        return (
          <p key={a.id} className="detail-line file">
            <FileIcon />{" "}
            <a
              href={href}
              download={name}
              onClick={(e) => {
                e.preventDefault();
                if (online) (preview ?? onOpen)(a.id, name);
              }}
            >
              {name}
            </a>
            {size !== null && <span className="file-size">{size}</span>}
            {preview && (
              <button type="button" className="icon-button" aria-label={`Download ${name}`} onClick={() => online && onOpen(a.id, name)}>
                <DownloadIcon />
              </button>
            )}
            {onDelete && (
              <button type="button" className="icon-button" aria-label={`Delete file: ${name}`} onClick={() => onDelete({ id: a.id, name })}>
                <TrashIcon />
              </button>
            )}
          </p>
        );
      })}
      {!online && attachments.length > 0 && <p className="small hint">Opening a file needs a connection.</p>}
      {/* A live region, so a screen reader hears an upload fail. */}
      <div className="uploads" aria-live="polite">
        {uploads.map((u) => (
          <p key={u.sid} className={`detail-line file upload${u.state === "failed" ? " failed" : ""}`}>
            <FileIcon /> <span className="upload-name">{u.name}</span>
            <span className="upload-state">
              — {u.state === "failed" ? `Couldn't upload: ${uploadFailureText(u.error)}` : "Uploading…"}
            </span>
            {/* Not while its request is open: that can't be called back. */}
            {u.state !== "sending" && (
              <button type="button" className="text-button" onClick={() => onDismissUpload(u.sid)}>
                Dismiss
              </button>
            )}
          </p>
        ))}
        {refused.map((r) => (
          <p key={r.key} className="detail-line file upload failed">
            <FileIcon /> <span className="upload-name">{r.name}</span>
            <span className="upload-state">— Couldn't upload: {uploadFailureText(r.reason)}</span>
            <button type="button" className="text-button" onClick={() => onDismissRefused(r.key)}>
              Dismiss
            </button>
          </p>
        ))}
      </div>
      {onAdd && (
        <>
          <button
            type="button"
            className="detail-line detail-button"
            disabled={!online}
            title={online ? undefined : OFFLINE_ADD}
            onClick={() => picker.current?.click()}
          >
            <FileIcon /> Add file
          </button>
          {!online && <p className="small hint">{OFFLINE_ADD}</p>}
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              const files = Array.from(e.currentTarget.files ?? []);
              // Cleared, so choosing the same file again fires change again.
              e.currentTarget.value = "";
              onAdd(files);
            }}
          />
        </>
      )}
    </section>
  );
}

// The browser's zone: a datetime-local input shows and takes wall time there.
const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * A date or datetime-local input. A whole, changed value saves 600 ms after
 * it is picked or typed, and at once when the input is left, on Enter, or
 * when it unmounts (DateEntry); an emptied field (the native clear) clears on
 * leave or Enter, while a partly cleared one (validity.badInput) is put back
 * to the saved value. `read` turns the input's value into the saved form.
 */
function DateInput({
  type,
  label,
  current,
  shown,
  read,
  onChange,
  onDone,
  picker,
}: {
  type: "date" | "datetime-local";
  label: string;
  current: string | null;
  shown: string;
  read: (v: string) => string | null;
  onChange: (value: string | null) => void;
  /** Called when editing ends: the input was left, Enter, or Escape. */
  onDone: () => void;
  /** Open the browser's picker too: the row was pressed with a pointer, not the keyboard. */
  picker: boolean;
}) {
  const [draft, setDraft] = useState(shown);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // The row was just pressed: focus the input, and for a pointer press open
    // the browser's picker too (showPicker needs the press's user activation,
    // still live here). A keyboard press only focuses, because an open picker
    // takes the keys and the date couldn't be typed.
    const el = input.current;
    if (!el) return;
    el.focus();
    if (!picker) return;
    try {
      el.showPicker?.();
    } catch {
      // No picker, or no activation left: the focused input is enough.
    }
  }, []);
  const [prev, setPrev] = useState(shown);
  if (prev !== shown) {
    // The task changed (here or elsewhere): show its value.
    setPrev(shown);
    setDraft(shown);
  }
  const entry = useRef<DateEntry | null>(null);
  entry.current ??= new DateEntry(platformSchedule);
  entry.current.sync(current, read, onChange);
  useEffect(() => {
    const e = entry.current!;
    return () => e.close();
  }, []);
  const commit = () => {
    if (!entry.current!.commit()) setDraft(shown);
  };
  const finish = () => {
    commit();
    onDone();
  };
  return (
    <input
      ref={input}
      type={type}
      className="date-input"
      aria-label={label}
      value={draft}
      onChange={(e) => {
        setDraft(e.target.value);
        entry.current!.change(e.target.value, e.target.validity.badInput);
      }}
      onBlur={finish}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          finish();
        } else if (e.key === "Escape") {
          e.preventDefault();
          entry.current!.discard();
          onDone();
        }
      }}
    />
  );
}

const platformSchedule = (fn: () => void, ms: number) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

/**
 * The reminder row: "Remind me" or "Remind me <time>" until pressed; then a
 * datetime-local input in the browser's zone, with its picker open. Clear
 * removes a set reminder.
 */
function ReminderRow({
  at,
  label,
  onChange,
}: {
  at: string | null;
  /** The reminder's time as shown (the owner's zone), or null when none is set. */
  label: string | null;
  onChange: (instant: string | null) => void;
}) {
  const [open, setOpen] = useState<null | { picker: boolean }>(null);
  const zone = browserZone();
  // Compared as the input reads it, so a stored instant with seconds or
  // milliseconds doesn't count as a change.
  const current = at === null ? null : reminderFromInput(reminderInputValue(at, zone), zone);
  return (
    <div className={`detail-line${at !== null ? " set" : ""}`}>
      <BellIcon />
      {open ? (
        <DateInput
          type="datetime-local"
          label="Reminder"
          current={current}
          shown={at === null ? "" : reminderInputValue(at, zone)}
          read={(v) => reminderFromInput(v, zone)}
          onChange={onChange}
          onDone={() => setOpen(null)}
          picker={open.picker}
        />
      ) : (
        <button type="button" className="line-button" onClick={(e) => setOpen({ picker: e.detail > 0 })}>
          {label !== null ? `Remind me ${label}` : "Remind me"}
        </button>
      )}
      {at !== null && !open && (
        <button type="button" className="icon-button" aria-label="Clear reminder" onClick={() => onChange(null)}>
          <XIcon />
        </button>
      )}
    </div>
  );
}

/**
 * The due-date row: "Add due date" or "Due <day>" until pressed; then a date
 * input (the bare date the feed uses) with its picker open. Clear removes a
 * set date.
 */
function DueRow({
  due,
  label,
  tone,
  onChange,
}: {
  due: string | null;
  label: string | null;
  tone: string | null;
  onChange: (date: string | null) => void;
}) {
  const [open, setOpen] = useState<null | { picker: boolean }>(null);
  return (
    <div className={`detail-line${label ? ` set due-${tone}` : ""}`}>
      <CalendarIcon />
      {open ? (
        <DateInput
          type="date"
          label="Due date"
          current={due}
          shown={due ?? ""}
          read={(v) => v}
          onChange={onChange}
          onDone={() => setOpen(null)}
          picker={open.picker}
        />
      ) : (
        <button type="button" className="line-button" onClick={(e) => setOpen({ picker: e.detail > 0 })}>
          {label ?? "Add due date"}
        </button>
      )}
      {due !== null && !open && (
        <button type="button" className="icon-button" aria-label="Clear due date" onClick={() => onChange(null)}>
          <XIcon />
        </button>
      )}
    </div>
  );
}

const UNITS: ReadonlyArray<[RepeatUnit, string, string]> = [
  ["day", "day", "days"],
  ["week", "week", "weeks"],
  ["month", "month", "months"],
  ["year", "year", "years"],
];
const cap = (w: string) => w[0]!.toUpperCase() + w.slice(1);

/**
 * The repeat row: pressing it opens a menu of the five presets, "Custom…" and
 * "Remove repeat". Arrows, Home and End move through it, Escape closes it and
 * returns focus to the row, leaving the menu with Tab or a click closes it.
 * A stored repeat the editor can't write back (ruleOf is null: a relative
 * month, an end date) gets the presets and "Remove repeat" only, which replace
 * it. `due` is the task's due date, or today when it has none (setting a
 * repeat then makes the task due today).
 */
function RepeatRow({
  recurrence,
  label,
  due,
  onChange,
}: {
  recurrence: unknown;
  label: string | null;
  due: string;
  onChange: (rule: RepeatRule | null) => void;
}) {
  const [mode, setMode] = useState<"closed" | "menu" | "custom">("closed");
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const items = useRef<(HTMLButtonElement | null)[]>([]);
  const current = recurrence === null || recurrence === undefined ? null : ruleOf(recurrence);
  const set = label !== null;
  const canCustom = !set || current !== null;
  const entries: Array<{ key: string; text: string; run: () => void }> = [
    ...PRESETS.map((p) => ({ key: p.title, text: p.title, run: () => onChange(presetRule(p, due)) })),
    ...(canCustom ? [{ key: "custom", text: "Custom…", run: () => setMode("custom") }] : []),
    ...(set ? [{ key: "remove", text: "Remove repeat", run: () => onChange(null) }] : []),
  ];
  useEffect(() => {
    if (mode === "menu") items.current[0]?.focus();
  }, [mode]);
  const close = (refocus: boolean) => {
    setMode("closed");
    if (refocus) trigger.current?.focus();
  };
  return (
    <div
      ref={root}
      className="repeat"
      onBlur={(e) => {
        if (mode !== "closed" && !root.current?.contains(e.relatedTarget as Node | null)) setMode("closed");
      }}
    >
      <div className={`detail-line${set ? " set" : ""}`}>
        <RepeatIcon />
        <button
          ref={trigger}
          type="button"
          className="line-button"
          aria-haspopup="menu"
          aria-expanded={mode !== "closed"}
          onClick={() => setMode(mode === "closed" ? "menu" : "closed")}
        >
          {label ?? "Repeat"}
        </button>
      </div>
      {mode === "menu" && (
        <div
          className="repeat-menu"
          role="menu"
          aria-label="Repeat"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              close(true);
              return;
            }
            const at = items.current.findIndex((b) => b === document.activeElement);
            const to = nextItem(at, e.key, entries.length);
            if (to !== null) {
              e.preventDefault();
              items.current[to]?.focus();
            }
          }}
        >
          {entries.map((en, i) => (
            <button
              key={en.key}
              ref={(el) => {
                items.current[i] = el;
              }}
              type="button"
              role="menuitem"
              tabIndex={-1}
              onClick={() => {
                const opensForm = en.key === "custom";
                en.run();
                if (!opensForm) close(true);
              }}
            >
              {en.text}
            </button>
          ))}
        </div>
      )}
      {mode === "custom" && (
        <RepeatForm
          start={current}
          due={due}
          onSave={(rule) => {
            onChange(rule);
            close(true);
          }}
          onCancel={() => close(true)}
        />
      )}
    </div>
  );
}

function RepeatForm({
  start,
  due,
  onSave,
  onCancel,
}: {
  start: RepeatRule | null;
  due: string;
  onSave: (rule: RepeatRule) => void;
  onCancel: () => void;
}) {
  const first = useRef<HTMLInputElement>(null);
  const [every, setEvery] = useState(String(start?.every ?? 1));
  const [unit, setUnit] = useState<RepeatUnit>(start?.unit ?? "day");
  // With no days chosen, a weekly rule starts on the due date's weekday.
  const [days, setDays] = useState<Weekday[]>(start?.weekdays ?? [weekdayOf(due)]);
  useEffect(() => first.current?.focus(), []);
  const n = /^\d+$/.test(every) ? Number(every) : 0;
  const valid = formValid(every, unit, days);
  const save = () => {
    if (valid) onSave(unit === "week" ? { every: n, unit, weekdays: days } : { every: n, unit });
  };
  return (
    <form
      className="repeat-form"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onCancel();
        }
      }}
    >
      <div className="repeat-every">
        <label>
          Every{" "}
          <input
            ref={first}
            type="number"
            inputMode="numeric"
            min={1}
            max={MAX_EVERY}
            step={1}
            value={every}
            onChange={(e) => setEvery(e.target.value)}
          />
        </label>
        <select aria-label="Unit" value={unit} onChange={(e) => setUnit(e.target.value as RepeatUnit)}>
          {UNITS.map(([u, one, many]) => (
            <option key={u} value={u}>
              {n === 1 ? one : many}
            </option>
          ))}
        </select>
      </div>
      {unit === "week" && (
        <div className="repeat-days" role="group" aria-label="Days">
          {WEEKDAYS.map((d) => {
            const on = days.includes(d);
            return (
              <button
                key={d}
                type="button"
                aria-label={cap(d)}
                aria-pressed={on}
                onClick={() => setDays(on ? days.filter((x) => x !== d) : [...days, d])}
              >
                {cap(d).slice(0, 1)}
              </button>
            );
          })}
        </div>
      )}
      <div className="repeat-actions">
        <button type="submit" disabled={!valid}>
          Save
        </button>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/**
 * A text note. It shows formatted when it looks like Markdown and formatting
 * is on (useFormatMarkdown), else as text with its links, until pressed; then
 * a text box. Leaving the box or Ctrl/Cmd-Enter saves it; Escape puts back the
 * note as it was. Nothing is sent while typing. The save compares with the
 * note the box opened with, and unmounting with the box open saves too
 * (EditSession). Add Dated Line puts "- YYYY-MM-DD - " (today here) at the top,
 * of the box's text when it is open, and leaves the cursor after it.
 */
export function NoteEditor({ text, onSave }: { text: string; onSave: (text: string) => void }) {
  const [editing, setEditing] = useState(false);
  const session = useEditSession(noteEdit, onSave);
  // Ctrl/Cmd-Enter and Escape end the edit, then the box unmounts and may
  // blur: the session saves only on the first finish.
  const finish = (save: boolean, value?: string) => {
    if (!session.isOpen) return;
    setEditing(false);
    session.finish(save, value);
  };
  const box = useRef<HTMLTextAreaElement>(null);
  // Where the cursor goes when the box opens (null: the end), and the text it opens with.
  const caret = useRef<number | null>(null);
  const opening = useRef(text);
  useEffect(() => {
    if (editing && box.current) focusAt(box.current, caret.current);
  }, [editing]);
  // The session opens on the saved note, so a box opened with a dated line
  // added saves it, and Escape puts back the note without it.
  const start = (at: number | null, value = text) => {
    caret.current = at;
    opening.current = value;
    session.open(text);
    // A box opened with a dated line already holds an edit: count it, so it is
    // saved if the box closes without a blur and the leave warning counts it.
    if (value !== text) session.type(value);
    setEditing(true);
  };
  const addDatedLine = () => {
    const today = localDay(new Date());
    const el = box.current;
    if (editing && el) {
      const added = addingDatedLine(el.value, today);
      el.value = added.text;
      session.type(added.text);
      focusAt(el, added.caret);
    } else {
      const added = addingDatedLine(text, today);
      start(added.caret, added.text);
    }
  };
  const datedLineButton = (
    <button
      type="button"
      className="icon-button note-dated-line"
      aria-label="Add Dated Line"
      title="Add Dated Line"
      // Keeps the box focused, so pressing this doesn't end the edit first.
      onMouseDown={(e) => e.preventDefault()}
      // Reached from the box by keyboard, the box stayed open; leaving to anything but the box ends the edit.
      onBlur={(e) => {
        if (editing && box.current && e.relatedTarget !== box.current) finish(true, box.current.value);
      }}
      onClick={(e) => {
        e.stopPropagation();
        addDatedLine();
      }}
    >
      <CalendarPlusIcon />
    </button>
  );

  if (editing) {
    return (
      <section className="card note editing">
        <textarea
          className="note-input"
          aria-label="Note"
          defaultValue={opening.current}
          ref={box}
          rows={6}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              finish(true, e.currentTarget.value);
            } else if (e.key === "Escape") {
              e.preventDefault();
              finish(false);
            }
          }}
          onChange={(e) => session.type(e.currentTarget.value)}
          onBlur={(e) => {
            // Tabbing to Add Dated Line keeps the box open; its click adds the line and refocuses.
            if (e.relatedTarget instanceof Element && e.relatedTarget.closest(".note-dated-line")) return;
            finish(true, e.currentTarget.value);
          }}
        />
        <div className="note-buttons">{datedLineButton}</div>
      </section>
    );
  }
  return (
    <NoteCard
      text={text}
      onEdit={(at) => start(at)}
      buttons={
        <>
          {datedLineButton}
          <button type="button" className="icon-button" aria-label={text !== "" ? "Edit note" : "Add a note"} title="Edit" onClick={(e) => {
            e.stopPropagation();
            start(null);
          }}>
            <PencilIcon />
          </button>
        </>
      }
    />
  );
}

/**
 * A text note as shown, formatted (MarkdownNote) or as text (LinkedText), with
 * the switch between them when it looks like Markdown. `onEdit` makes a click
 * outside a link edit, with the cursor where the click landed in plain text
 * and at the end in formatted text (where a click can't be mapped back).
 */
export function NoteCard({ text, onEdit, buttons }: { text: string; onEdit?: (caret: number | null) => void; buttons?: ReactNode }) {
  const [formatOn, setFormatOn] = useFormatMarkdown();
  const looks = looksLikeMarkdown(text);
  const formatted = formatOn && looks;
  return (
    <section
      className={`card note${formatted ? " formatted" : ""}`}
      onClick={
        onEdit &&
        ((e) => {
          // A click on a link or a button in the note does its own thing; anywhere else edits.
          if (e.target instanceof Element && e.target.closest("a, button")) return;
          onEdit(formatted ? null : caretFromClick(e.nativeEvent, e.currentTarget));
        })
      }
    >
      {text === "" ? <span className="muted">Add a note</span> : formatted ? <MarkdownNote text={text} /> : <LinkedText text={text} />}
      {(buttons || looks) && (
        <div className="note-buttons">
          {buttons}
          {looks && (
            <button
              type="button"
              className="icon-button"
              aria-label={formatted ? "Show as Plain Text" : "Show Markdown Formatted"}
              title={formatted ? "Show as Plain Text" : "Show Markdown Formatted"}
              aria-pressed={formatted}
              onClick={(e) => {
                e.stopPropagation();
                setFormatOn(!formatted);
              }}
            >
              {formatted ? <NoteIcon /> : <FormattedIcon />}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

type Step = MirrorTask["steps"][number];

/**
 * A task's steps in shown order. With `sortable` they reorder by dragging;
 * `onReorder` gets the drop index among the other steps, and isn't called for
 * a drop back in place.
 */
function Steps({
  steps,
  listRef,
  sortable,
  onReorder,
  renderStep,
}: {
  steps: Step[];
  listRef: RefObject<HTMLUListElement | null>;
  sortable: boolean;
  onReorder: (sid: string, index: number, shown: string[]) => void;
  renderStep: (s: Step) => ReactNode;
}) {
  const ids = useMemo(() => steps.map((s) => s.id), [steps]);
  const sensors = useDragSensors();
  const [dragging, setDragging] = useState<string | null>(null);
  const titleOf = (id: string) => steps.find((s) => s.id === id)?.title || "step";
  if (!sortable) {
    return (
      <ul className="steps" ref={listRef}>
        {steps.map((s) => (
          <li key={s.id} data-step={s.id} className={s.checked ? "done" : undefined}>
            {renderStep(s)}
          </li>
        ))}
      </ul>
    );
  }
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    swallowClickAfterDrop();
    setDragging(null);
    if (over === null) return;
    const sid = String(active.id);
    const index = dropIndex(ids, sid, String(over.id));
    if (index !== null && index !== ids.indexOf(sid)) onReorder(sid, index, ids.filter((x) => x !== sid));
  };
  const ghost = dragging === null ? undefined : steps.find((s) => s.id === dragging);
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      accessibility={{ announcements: announcements(titleOf, (a, o) => dropRelation(ids, a, o)), screenReaderInstructions }}
      onDragStart={({ active }) => setDragging(String(active.id))}
      onDragEnd={onDragEnd}
      onDragCancel={() => {
        swallowClickAfterDrop();
        setDragging(null);
      }}
    >
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        <ul className="steps" ref={listRef}>
          {steps.map((s) => (
            <SortableStep key={s.id} step={s}>
              {renderStep(s)}
            </SortableStep>
          ))}
        </ul>
      </SortableContext>
      <DragGhost>
        {ghost && (
          <ul className="steps step-ghost">
            <li className={ghost.checked ? "done" : undefined}>
              <CompleteButton done={ghost.checked} />
              <span className="step-title">{ghost.title ?? ""}</span>
            </li>
          </ul>
        )}
      </DragGhost>
    </DndContext>
  );
}

function SortableStep({ step, children }: { step: Step; children: ReactNode }) {
  const { rowProps, handleProps, isDragging } = useSortableRow(step.id);
  const classes = [step.checked ? "done" : "", "sortable", isDragging ? "dragging" : ""].filter(Boolean).join(" ");
  return (
    <li data-step={step.id} className={classes} {...rowProps}>
      <DragHandle label={`Move step ${step.title ?? ""}`} handle={handleProps} />
      {children}
    </li>
  );
}
