import { DndContext, type DragEndEvent, MeasuringStrategy, closestCenter } from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { useVirtualizer } from "@tanstack/react-virtual";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { announcements, dropIndex, dropRelation, screenReaderInstructions, swallowClickAfterDrop, useDragSensors } from "../drag.ts";
import type { MirrorStore } from "../../sync/store.ts";
import type { Edits } from "../edits.ts";
import type { Notices } from "../editing.ts";
import {
  type Accent,
  type TaskRow as Row,
  type TaskView,
  accentOf,
  neighborAfterRemoval,
  splitListName,
  taskRows,
} from "../model.ts";
import { replaceRoute } from "../route.ts";
import { useStoreKey } from "../use-store.ts";
import { AddTask } from "./AddTask.tsx";
import { CompletedSummary, SectionHeading } from "./CompletedGroups.tsx";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { BackIcon, LightbulbIcon } from "./icons.tsx";
import { SMART_NAMES } from "./Sidebar.tsx";
import { DragGhost, DragHandle, useSortableRow } from "./Sortable.tsx";
import { type RowOptions, TaskCard, TaskRow } from "./TaskRow.tsx";

const EMPTY: Record<string, string> = {
  my_day: "Nothing in My Day.",
  important: "No important tasks.",
  planned: "No tasks with a due date.",
  all: "No open tasks.",
  completed: "No completed tasks.",
};

type KeyTarget = { tagName: string; isContentEditable: boolean; closest(selector: string): unknown };

/**
 * Whether Space or Delete pressed with focus on `el` acts on the open task:
 * only with focus on the page itself, the list, or the open task's own row.
 * Focus on another row's link or a sidebar link means the user is somewhere
 * else, and a text field or a control (typing, pressing) keeps its key.
 */
export function keyActsOnOpenTask(
  el: KeyTarget | null,
  ctx: { openTask: string | null; body: unknown; container: unknown },
): boolean {
  if (ctx.openTask === null) return false;
  if (el === null || el === ctx.body || el === ctx.container) return true;
  if (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes(el.tagName)) return false;
  return el.closest(`[data-task="${CSS_ESCAPE(ctx.openTask)}"]`) !== null;
}

// CSS.escape where the page has it; task sids are UUIDs, so the fallback
// (tests in Node) needs no escaping.
const CSS_ESCAPE = (s: string) => (typeof CSS !== "undefined" ? CSS.escape(s) : s);

/** Whether a view gets the "Add a task" box: not Completed, a list that doesn't exist, or My Day while it's off. */
export function canAddTask(view: TaskView, listExists: boolean, myDay: boolean): boolean {
  if (view.view === "smart") return view.list !== "completed" && (view.list !== "my_day" || myDay);
  return listExists;
}

/**
 * The tasks a view lets you drag, in shown order: a list's open tasks, and
 * My Day's open tasks that are in My Day today (committed). A task My Day
 * shows only because it is due today has no My Day order of its own unless
 * the server takes one for it (`dueToday`: capabilities.my_day_due_today and
 * the "show tasks due today" preference both on); without that it stays put,
 * and it isn't a neighbour a drop is placed after. Every other view, and the
 * Completed section, has no manual order. Empty when `canEdit` is false (My
 * Day off, or a list that doesn't exist).
 */
export function draggableTasks(
  rows: readonly Row[],
  view: TaskView,
  today: string,
  task: (id: string) => { my_day: { committed_day: string | null } } | undefined,
  canEdit: boolean,
  dueToday = false,
): string[] {
  if (!canEdit || (view.view === "smart" && view.list !== "my_day")) return [];
  const open: string[] = [];
  for (const r of rows) {
    // The open tasks come first; the first heading starts the Completed section.
    if (r.kind === "section") break;
    if (view.view === "list" || dueToday || task(r.id)?.my_day.committed_day === today) open.push(r.id);
  }
  return open;
}

/**
 * One list's tasks, virtualized: a smart list (SYNC-API 4.10) or a regular
 * list with its completed tasks in a closed "Completed" section. My Day's
 * Completed section starts open, as in the apps. Every list but Completed
 * ends in the "Add a task" box.
 *
 * Keys, as in the Mac app: Space completes the open task, Delete (Backspace
 * on a Mac keyboard) asks to delete it, and Ctrl/Cmd-N goes to the add box.
 * Space and Delete act only with focus on the page, the list or the open
 * task's row (keyActsOnOpenTask).
 *
 * In a list and in My Day the open tasks reorder by dragging (draggableTasks).
 * The dragged row's copy is a DragOverlay, so the virtualizer can unmount the
 * row itself while the list scrolls.
 */
export function TaskList({
  store,
  view,
  today,
  timeZone,
  selectedTask,
  edits,
  notices,
  myDay,
  suggestions,
  onBack,
}: {
  store: MirrorStore;
  view: TaskView;
  today: string;
  timeZone: string;
  selectedTask: string | null;
  edits: Edits;
  notices: Pick<Notices, "add">;
  /** Whether the server has My Day on (capabilities.my_day). */
  myDay: boolean;
  /** My Day's lightbulb: whether the suggestions are shown, and the toggle. Absent elsewhere. */
  suggestions?: { open: boolean; onToggle: () => void };
  onBack: () => void;
}) {
  const tasksV = useStoreKey(store, "tasks");
  // The title follows a rename of the list.
  useStoreKey(store, "lists");
  const [completedOpen, setCompletedOpen] = useState(view.view === "smart" && view.list === "my_day");

  const rows = useMemo(
    () => taskRows(store, view, today, { completedOpen }),
    [store, view, today, completedOpen, tasksV],
  );
  const options = useMemo<RowOptions>(
    () => ({
      showList: view.view === "smart",
      showMyDay: !(view.view === "smart" && view.list === "my_day"),
      showCompletedDay: view.view === "smart" && view.list === "completed",
    }),
    [view],
  );

  let title: string;
  let accent: Accent | null = null;
  let listExists = true;
  if (view.view === "smart") title = SMART_NAMES[view.list];
  else {
    const l = store.list(view.id);
    listExists = l !== undefined;
    title = l ? splitListName(l.name ?? "Untitled list").title : "List not found";
    accent = accentOf(l?.theme.color);
  }

  const scroller = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: (i) => (rows[i]?.kind === "section" ? 40 : 52),
    getItemKey: (i) => {
      const r = rows[i]!;
      return r.kind === "task" ? r.id : `section:${r.key}`;
    },
    overscan: 8,
  });

  const myDayView = view.view === "smart" && view.list === "my_day";
  // The web app has no "show tasks due today in My Day" preference, so My Day
  // never shows a due-today-only row and `dueToday` stays off (the default).
  const sortable = useMemo(
    () => draggableTasks(rows, view, today, (id) => store.task(id), view.view === "list" ? listExists : myDay),
    [rows, view, today, store, listExists, myDay],
  );
  const sortableSet = useMemo(() => new Set(sortable), [sortable]);
  const sensors = useDragSensors();
  const [dragging, setDragging] = useState<string | null>(null);
  const titleOf = (id: string) => store.task(id)?.title ?? "task";
  const a11y = useMemo(
    () => ({
      announcements: announcements(titleOf, (a, o) => dropRelation(sortable, a, o)),
      screenReaderInstructions,
    }),
    [store, sortable],
  );
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    swallowClickAfterDrop();
    setDragging(null);
    if (over === null) return;
    const sid = String(active.id);
    const index = dropIndex(sortable, sid, String(over.id));
    // Dropped back in place, or nowhere: nothing to send.
    if (index === null || index === sortable.indexOf(sid)) return;
    edits.reorderTask(sid, index, sortable.filter((x) => x !== sid), myDayView);
  };

  const canAdd = canAddTask(view, listExists, myDay);
  const addBox = useRef<HTMLInputElement>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "n") {
        if (!addBox.current) return;
        e.preventDefault();
        addBox.current.focus();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (!keyActsOnOpenTask(target, { openTask: selectedTask, body: document.body, container: scroller.current })) return;
      const t = store.task(selectedTask!);
      if (!t) return;
      if (e.key === " " && !e.repeat) {
        e.preventDefault();
        edits.setCompleted(t.id, t.status !== "completed");
      } else if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        setConfirmDelete(t.id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [store, edits, selectedTask]);

  // After the open task is deleted (here or in the detail pane, which then
  // closes), focus goes to the next row, else the previous, else the list:
  // the deleted row's link is gone and focus would fall to the page. The rows
  // are remembered from while the task was still shown, since the store can
  // drop it a render before the route closes it.
  const taskIds = useMemo(() => rows.flatMap((r) => (r.kind === "task" ? [r.id] : [])), [rows]);
  const lastSelected = useRef(selectedTask);
  const lastIds = useRef(taskIds);
  useEffect(() => {
    const was = lastSelected.current;
    lastSelected.current = selectedTask;
    if (selectedTask !== null && store.task(selectedTask) !== undefined) {
      lastIds.current = taskIds;
      return;
    }
    if (was === null || selectedTask !== null || store.task(was) !== undefined) return;
    const next = neighborAfterRemoval(lastIds.current, was);
    const link = next === null ? null : scroller.current?.querySelector<HTMLElement>(`[data-task="${CSS.escape(next)}"] .task-link`);
    (link ?? scroller.current)?.focus();
  }, [store, selectedTask, taskIds]);

  const deleteTask = (id: string) => {
    setConfirmDelete(null);
    edits.remove(id);
    // The open task is gone: close the detail pane.
    if (id === selectedTask) replaceRoute(view);
  };

  const completedCount = view.view === "smart" && view.list === "completed"
    ? rows.reduce((n, r) => n + (r.kind === "task" ? 1 : 0), 0)
    : null;

  const render = (r: Row): ReactNode =>
    r.kind === "task" && sortableSet.has(r.id) ? (
      <SortableTask id={r.id} title={titleOf(r.id)}>
        <TaskRow
          store={store}
          id={r.id}
          view={view}
          today={today}
          timeZone={timeZone}
          selected={r.id === selectedTask}
          options={options}
          edits={edits}
        />
      </SortableTask>
    ) : r.kind === "task" ? (
      <TaskRow
        store={store}
        id={r.id}
        view={view}
        today={today}
        timeZone={timeZone}
        selected={r.id === selectedTask}
        options={options}
        edits={edits}
      />
    ) : (
      <SectionHeading section={r} open={completedOpen} onToggle={() => setCompletedOpen((o) => !o)} />
    );

  return (
    <main className="list-pane">
      <header className="pane-header">
        <button type="button" className="back" onClick={onBack}>
          <BackIcon /> Lists
        </button>
        <h1 className={`list-title${accent ? ` accent-${accent}` : ""}`}>{title}</h1>
        {suggestions && (
          <button
            type="button"
            className="icon-button suggest-toggle"
            aria-pressed={suggestions.open}
            aria-label="Suggestions"
            title="Suggestions"
            onClick={suggestions.onToggle}
          >
            <LightbulbIcon />
          </button>
        )}
      </header>
      {completedCount !== null && completedCount > 0 && <CompletedSummary count={completedCount} />}
      <div className="task-scroll" ref={scroller} tabIndex={-1}>
        {rows.length === 0 ? (
          <p className="empty">{view.view === "smart" ? EMPTY[view.list] : "No tasks."}</p>
        ) : (
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            // Rows mount and unmount as the list scrolls during a drag.
            measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
            accessibility={a11y}
            onDragStart={({ active }) => setDragging(String(active.id))}
            onDragEnd={onDragEnd}
            onDragCancel={() => {
              swallowClickAfterDrop();
              setDragging(null);
            }}
          >
            <SortableContext items={sortable} strategy={verticalListSortingStrategy}>
              <div className="task-rows" style={{ height: virtualizer.getTotalSize() }}>
                {virtualizer.getVirtualItems().map((item) => (
                  <div
                    key={item.key}
                    className="vrow"
                    data-index={item.index}
                    ref={virtualizer.measureElement}
                    style={{ transform: `translateY(${item.start}px)` }}
                  >
                    {render(rows[item.index]!)}
                  </div>
                ))}
              </div>
            </SortableContext>
            <DragGhost>
              {dragging !== null && store.task(dragging) !== undefined && (
                <TaskCard
                  store={store}
                  t={store.task(dragging)!}
                  view={view}
                  today={today}
                  timeZone={timeZone}
                  selected={dragging === selectedTask}
                  options={options}
                />
              )}
            </DragGhost>
          </DndContext>
        )}
      </div>
      {canAdd && (
        <AddTask
          inputRef={addBox}
          onAdd={(title) => {
            try {
              edits.addTask(title, view);
              return true;
            } catch (e) {
              // Only before the lists load: a smart list adds to the default
              // list. The box keeps the text so it can be added again.
              console.error("adding the task failed", e);
              notices.add({ op: "task.create", sid: "", error: "no_default_list" });
              return false;
            }
          }}
        />
      )}
      {confirmDelete !== null && (
        <ConfirmDialog
          message={`Delete “${store.task(confirmDelete)?.title ?? "this task"}”?`}
          confirmLabel="Delete"
          onConfirm={() => deleteTask(confirmDelete)}
          onCancel={() => setConfirmDelete(null)}
        />
      )}
    </main>
  );
}

/** A task row that drags: the row moves aside for others, and its handle takes the keyboard. */
function SortableTask({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  const { rowProps, handleProps, isDragging } = useSortableRow(id);
  return (
    <div className={`sortable${isDragging ? " dragging" : ""}`} {...rowProps}>
      <DragHandle label={`Move ${title}`} handle={handleProps} />
      {children}
    </div>
  );
}
