// The web client's edits: each action builds one SYNC-API §5.2 mutation (two
// for a task added in My Day) and hands it to the outbox. The outbox sends
// them; the store's overlay shows them until the server answers.
//
// Field shapes are the feed's (§4.2): due as a bare date in the owner's zone,
// reminder as { on, at }, body as { type, content }. Completing sends status
// alone; the server stamps the owner's date (§6).

import type { Mutation, Position } from "../sync/mutation.ts";
import { compareKeysDesc, compareSidebarOrder, orderedSteps } from "../sync/order-key.ts";
import type { Outbox } from "../sync/outbox.ts";
import type { MirrorStore } from "../sync/store.ts";
import type { Loader } from "./loader.ts";
import { type RepeatRule, recurrenceFor } from "./repeat.ts";
import type { Route } from "./route.ts";

export interface Edits {
  /** Creates a task where `where` shows it (§4.10). Returns its sid, or null for a blank title. */
  addTask(title: string, where: Route): string | null;
  setCompleted(sid: string, done: boolean): void;
  setImportant(sid: string, on: boolean): void;
  /** A blank title does nothing. */
  rename(sid: string, title: string): void;
  /**
   * Sends the note when the task's note is plain text or empty. Otherwise (the
   * task is gone, or its note is HTML) it sends nothing and hands the text to
   * `onNoteRefused`. It never throws: the note box saves from an unmount, where
   * a throw would take down the page.
   */
  setNotes(sid: string, text: string): void;
  /** `date` is YYYY-MM-DD in the owner's zone; null clears it. */
  setDue(sid: string, date: string | null): void;
  /** `instant` is UTC ISO 8601; null turns the reminder off. */
  setReminder(sid: string, instant: string | null): void;
  /**
   * Sets the repeat, or clears it with null. A task with no due date also
   * gets today's (the owner's), as To Do does; the repeat starts from that date.
   */
  setRepeat(sid: string, rule: RepeatRule | null): void;
  setMyDay(sid: string, on: boolean): void;
  move(sid: string, listId: string): void;
  remove(sid: string): void;
  /** Returns the new step's sid, or null for a blank title. */
  addStep(taskSid: string, title: string): string | null;
  setStepChecked(stepSid: string, on: boolean): void;
  /** A blank title does nothing. */
  renameStep(stepSid: string, title: string): void;
  removeStep(stepSid: string): void;
  /** Deletes a file from its task (§5.2: the attachment's sid alone; the server knows its task). */
  removeAttachment(sid: string): void;

  /**
   * Creates a list; returns its sid, or null for a blank name. In a group (and
   * only when lists can be arranged) it is then moved in at the group's top, as
   * the Apple app does: creating leaves it at the sidebar's end.
   */
  createList(name: string, groupId?: string | null): string | null;
  /** Refuses the default list, a blank name and an unchanged name. */
  renameList(sid: string, name: string): void;
  /** Refuses the default list. */
  deleteList(sid: string): void;
  /** Returns the new group's sid, or null for a blank name (or when lists can't be arranged). */
  createGroup(name: string): string | null;
  renameGroup(sid: string, name: string): void;
  deleteGroup(sid: string): void;
  /**
   * Drops a list at `index` among `shown`, the target container's entries
   * without this list, in `groupId` (null: top level). A group change is sent
   * first, then the reorder (SYNC-API 10.4); a drop that changes neither sends
   * nothing. Refuses the default list and a reference list.
   */
  placeList(sid: string, target: { groupId: string | null; index: number; shown: readonly string[] }): void;
  /** Drops a group at `index` among `shown`, the top-level entries (lists and groups) without it. */
  placeGroup(sid: string, index: number, shown: readonly string[]): void;
  /** Drops a task at `index` among `shown` (its list's, or My Day's with `myDay`, tasks without it). */
  reorderTask(sid: string, index: number, shown: readonly string[], myDay: boolean): void;
  /** Drops a step at `index` among `shown`, its task's other steps in shown order. */
  reorderStep(stepSid: string, index: number, shown: readonly string[]): void;
}

// The outbox, or a wrapper that drops the edit (after sign-out).
type Enqueue = { enqueue(m: Parameters<Outbox["enqueue"]>[0]): unknown };
type Store = Pick<MirrorStore, "task" | "tasks" | "baseTask" | "lists" | "groups">;

/** The sid of the list whose wellknown is defaultList, or null before the lists load. */
export function defaultListId(store: Pick<MirrorStore, "lists">): string | null {
  return store.lists().find((l) => l.wellknown === "defaultList")?.id ?? null;
}

// Only a text body (or none) is editable. An HTML body (a flagged email, or a
// note formatted in To Do) would lose its formatting if sent back as text, and
// a type this client doesn't know is left alone for the same reason.
const editableBody = (body: { type: string } | null | undefined) => body == null || body.type === "text";

export interface EditsOptions {
  newSid?: () => string;
  onNoteRefused?: (sid: string, text: string) => void;
  canArrangeLists?: () => boolean;
  // Whether the server takes `postponed_day` on myday.remove (capabilities.my_day_due_today).
  myDayDueToday?: () => boolean;
}

export function createEdits(
  outbox: Enqueue,
  store: Store,
  loader: Pick<Loader, "today">,
  options: EditsOptions = {},
): Edits {
  // New task and step sids are made on the device (SYNC-API §2).
  const newSid = options.newSid ?? (() => crypto.randomUUID());
  // A note setNotes wouldn't send; the page shows it so the words can be copied.
  const onNoteRefused = options.onNoteRefused ?? (() => {});
  // Whether the server accepts list moves and groups (capabilities.list_appearance_write).
  const canArrangeLists = options.canArrangeLists ?? (() => false);
  const myDayDueToday = options.myDayDueToday ?? (() => false);
  const send = (m: Omit<Mutation, "id" | "at">) => void outbox.enqueue(m);
  const update = (sid: string, fields: Record<string, unknown>) => send({ op: "task.update", sid, fields });
  const stepUpdate = (sid: string, fields: Record<string, unknown>) => send({ op: "step.update", sid, fields });

  const defaultList = (): string => {
    const id = defaultListId(store);
    if (id === null) throw new Error("no default list to add the task to");
    return id;
  };

  const clamp = (index: number, length: number) => Math.min(Math.max(index, 0), length);
  // §5.2 position for a drop at `index` among `shown` (the moved item excluded).
  const placement = (index: number, shown: readonly string[]): Position => {
    const i = clamp(index, shown.length);
    return i === 0 ? { top: true } : { after: shown[i - 1]! };
  };
  const reorder = (op: Mutation["op"], sid: string, index: number, shown: readonly string[]) =>
    send({ op, sid, position: placement(index, shown) });
  // True when a drop at `index` leaves the item where it is, judged by order
  // keys (later is nearer the top). Tied or missing keys can't say, so the
  // edit is sent: the server's answer is idempotent, a skipped move is not.
  const staysPut = (selfKey: string | null | undefined, shownKeys: ReadonlyArray<string | null | undefined>, index: number) => {
    if (selfKey == null || shownKeys.some((k) => k == null || compareKeysDesc(k, selfKey) === 0)) return false;
    return shownKeys.filter((k) => compareKeysDesc(k!, selfKey) < 0).length === clamp(index, shownKeys.length);
  };
  const sidebarEntry = (id: string) => {
    const l = store.lists().find((x) => x.id === id);
    if (l !== undefined) return { key: l.sort_key, name: l.name ?? "" };
    const g = store.groups().find((x) => x.id === id);
    return g === undefined ? undefined : { key: g.sort_key, name: g.name ?? "" };
  };
  // The list's group as the sidebar shows it: one that isn't there is top level.
  const groupOf = (l: { group_id: string | null }) =>
    l.group_id !== null && store.groups().some((g) => g.id === l.group_id) ? l.group_id : null;
  const sidebarStaysPut = (sid: string, index: number, shown: readonly string[]) => {
    const self = sidebarEntry(sid);
    const others = shown.map(sidebarEntry);
    if (self === undefined || others.some((e) => e === undefined)) return false;
    return others.filter((e) => compareSidebarOrder(e!, self) < 0).length === clamp(index, shown.length);
  };
  const movableList = (sid: string) => {
    const l = store.lists().find((x) => x.id === sid);
    return l !== undefined && l.wellknown !== "defaultList" && l.sync !== "reference" ? l : undefined;
  };
  const isDefaultList = (sid: string) => store.lists().find((x) => x.id === sid)?.wellknown === "defaultList";

  return {
    addTask(title, where) {
      const t = title.trim();
      if (t === "") return null;
      // §4.10, "A task created here gets".
      const fields: Record<string, unknown> = { list_id: where.view === "list" ? where.id : defaultList(), title: t };
      const smart = where.view === "smart" ? where.list : null;
      if (smart === "important") fields["importance"] = "high";
      if (smart === "planned") fields["due"] = loader.today();
      const sid = newSid();
      send({ op: "task.create", sid, fields });
      if (smart === "my_day") send({ op: "myday.add", sid });
      return sid;
    },

    setCompleted: (sid, done) => update(sid, { status: done ? "completed" : "notStarted" }),

    setImportant: (sid, on) => update(sid, { importance: on ? "high" : "normal" }),

    rename(sid, title) {
      const t = title.trim();
      if (t !== "") update(sid, { title: t });
    },

    setNotes(sid, text) {
      const shown = store.task(sid);
      // Both the shown task and the server's copy: no path may send a body
      // over an HTML note. Another device can delete the task or make its
      // note HTML while a note box is open.
      if (shown === undefined || !editableBody(shown.body) || !editableBody(store.baseTask(sid)?.body)) {
        onNoteRefused(sid, text);
        return;
      }
      update(sid, { body: { type: "text", content: text } });
    },

    setDue: (sid, date) => update(sid, { due: date }),

    // { on: false, at: null } is the feed's shape for no reminder; the server
    // turns the reminder off and clears its time.
    setReminder: (sid, instant) =>
      update(sid, { reminder: instant === null ? { on: false, at: null } : { on: true, at: instant } }),

    setRepeat(sid, rule) {
      if (rule === null) {
        update(sid, { recurrence: null });
        return;
      }
      const due = store.task(sid)?.due ?? null;
      const start = due ?? loader.today();
      update(sid, due === null ? { due: start, recurrence: recurrenceFor(rule, start) } : { recurrence: recurrenceFor(rule, start) });
    },

    setMyDay(sid, on) {
      if (on) return send({ op: "myday.add", sid });
      // An open task due today is in My Day by the due-today rule, so removing
      // it only sticks when it is also postponed to today (SYNC-API 5.2).
      const t = store.task(sid);
      const today = loader.today();
      if (myDayDueToday() && t && t.status !== "completed" && t.due === today) {
        return send({ op: "myday.remove", sid, fields: { postponed_day: today } });
      }
      send({ op: "myday.remove", sid });
    },

    move: (sid, listId) => send({ op: "task.move", sid, fields: { list_id: listId } }),

    remove: (sid) => send({ op: "task.delete", sid }),

    addStep(taskSid, title) {
      const t = title.trim();
      if (t === "") return null;
      const sid = newSid();
      send({ op: "step.create", sid, fields: { task_id: taskSid, title: t, checked: false } });
      return sid;
    },

    setStepChecked: (stepSid, on) => stepUpdate(stepSid, { checked: on }),

    renameStep(stepSid, title) {
      const t = title.trim();
      if (t !== "") stepUpdate(stepSid, { title: t });
    },

    removeStep: (stepSid) => send({ op: "step.delete", sid: stepSid }),

    removeAttachment: (sid) => send({ op: "attachment.delete", sid }),

    createList(name, groupId = null) {
      const n = name.trim();
      if (n === "") return null;
      const sid = newSid();
      send({ op: "list.create", sid, fields: { name: n } });
      if (groupId !== null && canArrangeLists()) {
        send({ op: "list.update", sid, fields: { group_id: groupId } });
        send({ op: "list.reorder", sid, position: { top: true } });
      }
      return sid;
    },

    renameList(sid, name) {
      const n = name.trim();
      const l = store.lists().find((x) => x.id === sid);
      if (n === "" || isDefaultList(sid) || l?.name === n) return;
      send({ op: "list.update", sid, fields: { name: n } });
    },

    deleteList(sid) {
      if (!isDefaultList(sid)) send({ op: "list.delete", sid });
    },

    createGroup(name) {
      const n = name.trim();
      if (n === "" || !canArrangeLists()) return null;
      const sid = newSid();
      send({ op: "list_group.create", sid, fields: { name: n }, position: { top: true } });
      return sid;
    },

    renameGroup(sid, name) {
      const n = name.trim();
      if (!canArrangeLists() || n === "" || store.groups().find((g) => g.id === sid)?.name === n) return;
      send({ op: "list_group.update", sid, fields: { name: n } });
    },

    deleteGroup(sid) {
      if (canArrangeLists()) send({ op: "list_group.delete", sid });
    },

    placeList(sid, { groupId, index, shown }) {
      const l = movableList(sid);
      if (!canArrangeLists() || l === undefined) return;
      const regroup = groupOf(l) !== groupId;
      if (!regroup && sidebarStaysPut(sid, index, shown)) return;
      if (regroup) send({ op: "list.update", sid, fields: { group_id: groupId } });
      reorder("list.reorder", sid, index, shown);
    },

    placeGroup(sid, index, shown) {
      if (!canArrangeLists() || sidebarStaysPut(sid, index, shown)) return;
      reorder("list_group.reorder", sid, index, shown);
    },

    reorderTask(sid, index, shown, myDay) {
      const key = (id: string) => {
        const t = store.task(id);
        return myDay ? t?.my_day.committed_order : t?.order;
      };
      if (staysPut(key(sid), shown.map(key), index)) return;
      reorder(myDay ? "myday.reorder" : "task.reorder", sid, index, shown);
    },

    reorderStep(stepSid, index, shown) {
      const owner = store.tasks().find((t) => t.steps.some((s) => s.id === stepSid));
      // The step's place among its task's steps as shown; the drop is a no-op
      // when it is already at `index` (shown leaves the step out).
      if (owner !== undefined && orderedSteps(owner.steps).findIndex((s) => s.id === stepSid) === clamp(index, shown.length)) return;
      reorder("step.reorder", stepSid, index, shown);
    },
  };
}
