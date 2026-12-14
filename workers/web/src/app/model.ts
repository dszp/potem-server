// The views' data, as plain functions over the mirror: the sidebar tree, the
// rows of a task list, Completed's grouping, and the pieces of the task
// detail. No React and no clock: "today" and the zone are passed in.
//
// Behaviour follows the Apple app (potem-apple: SyncKit Queries.swift,
// CompletedGrouping.swift, Recurrence.swift, ListName.swift) and
// docs/SYNC-API.md sections 4.2, 4.10 and 10.4.

import type { FeedLink, FeedSource, FeedTask, SmartList } from "../sync/feed.ts";
import type { Op } from "../sync/mutation.ts";
import type { AdapterSummary } from "../sync/store.ts";
import { compareSidebarOrder as sidebarOrder, orderedSteps } from "../sync/order-key.ts";
import { bodyText } from "../sync/plain-text.ts";
import { listTasks, smartListTasks } from "../sync/smart-lists.ts";
import type { MirrorList, MirrorStore, MirrorTask } from "../sync/store.ts";
import type { SignOutReason } from "./host.ts";
import type { ConnectivityState } from "./offline.ts";
import { ID } from "./route.ts";

// ---------------------------------------------------------------- dates

const DAY_MS = 86_400_000;
const dayMs = (day: string): number => Date.parse(`${day}T00:00:00Z`);
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
export const addDays = (day: string, n: number): string => dayOf(dayMs(day) + n * DAY_MS);

/** Formats a bare date with Intl, read as that calendar day (in UTC, so no zone shifts it). */
function formatDay(day: string, opts: Intl.DateTimeFormatOptions, locale: string | undefined): string {
  return new Intl.DateTimeFormat(locale, { ...opts, timeZone: "UTC" }).format(new Date(dayMs(day)));
}

export type Tone = "overdue" | "today" | "future";

/** How a bare date reads in a row: Today, Tomorrow, Yesterday, or "Wed, May 20" (with the year outside this one). */
export function dateLabel(day: string, today: string, locale?: string): { text: string; tone: Tone } {
  const days = Math.round((dayMs(day) - dayMs(today)) / DAY_MS);
  const tone: Tone = days < 0 ? "overdue" : days === 0 ? "today" : "future";
  if (days === 0) return { text: "Today", tone };
  if (days === 1) return { text: "Tomorrow", tone };
  if (days === -1) return { text: "Yesterday", tone };
  return { text: plainDayLabel(day, today, locale), tone };
}

/** "Wed, May 20", with the year when it isn't today's year. */
function plainDayLabel(day: string, today: string, locale: string | undefined): string {
  const opts: Intl.DateTimeFormatOptions = { weekday: "short", month: "short", day: "numeric" };
  if (day.slice(0, 4) !== today.slice(0, 4)) opts.year = "numeric";
  return formatDay(day, opts, locale);
}

/** The date an instant falls on in `timeZone`, as YYYY-MM-DD. */
export function dayIn(instant: string, timeZone: string): string | null {
  const ms = Date.parse(instant);
  if (Number.isNaN(ms)) return null;
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}

/** A reminder's time, in the owner's zone: "Nov 26, 2026, 2:00 PM" in en-US. */
export function instantLabel(instant: string, timeZone: string, locale?: string): string | null {
  const ms = Date.parse(instant);
  if (Number.isNaN(ms)) return null;
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone }).format(new Date(ms));
}

/**
 * "Created today", "Created yesterday" or "Created on Mon, Jun 22". A day
 * after today (a clock ahead of the server's zone) is written as a date.
 */
export function createdLabel(createdAt: string | null, today: string, timeZone: string, locale?: string): string | null {
  const day = createdAt === null ? null : dayIn(createdAt, timeZone);
  if (day === null) return null;
  if (day === today) return "Created today";
  if (day === addDays(today, -1)) return "Created yesterday";
  return `Created on ${plainDayLabel(day, today, locale)}`;
}

const MAX_WAIT_MS = 3_600_000;

/**
 * How long until the date changes in `timeZone`, plus a second. Never more
 * than an hour: a timer can fire late after the device sleeps, and the caller
 * re-checks the date each time it fires.
 */
export function msUntilNextDay(timeZone: string, now: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(now);
  const part = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const elapsed = ((part("hour") * 60 + part("minute")) * 60 + part("second")) * 1000 + now.getUTCMilliseconds();
  return Math.min(MAX_WAIT_MS, Math.max(1000, DAY_MS - elapsed + 1000));
}

// ---------------------------------------------------------------- reminder input

// <input type="datetime-local"> holds a wall time with no zone. The reminder
// is edited in the browser's zone (the caller passes it) and stored as a UTC
// instant (SYNC-API 4.2).

/** The zone's offset from UTC at `ms`, in milliseconds (east positive). */
function zoneOffsetMs(ms: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(new Date(ms));
  const part = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const wall = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"));
  return wall - Math.floor(ms / 1000) * 1000;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** An instant as a datetime-local value ("YYYY-MM-DDTHH:mm") in `timeZone`; "" when unreadable. */
export function reminderInputValue(instant: string, timeZone: string): string {
  const ms = Date.parse(instant);
  if (Number.isNaN(ms)) return "";
  const d = new Date(ms + zoneOffsetMs(ms, timeZone));
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

/**
 * A datetime-local value read in `timeZone`, as a UTC instant
 * ("2026-11-26T19:00:00Z"); null when empty or malformed. A wall time the
 * spring-forward gap skips reads as the same clock time after the change, as
 * browsers do; one the fall-back hour repeats reads as its first occurrence.
 */
export function reminderFromInput(value: string, timeZone: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!m) return null;
  const [y, mo, d, h, mi] = [m[1], m[2], m[3], m[4], m[5]].map(Number) as [number, number, number, number, number];
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  const check = new Date(wall);
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || h > 23 || mi > 59) return null;
  // The zone's offsets a day either side of the wall time bracket any change
  // that day. Each gives a candidate instant; a candidate is real when it
  // reads back as the same wall time. Both real: the repeated hour, so the
  // first. Neither: the gap, so the offset from before the change, which
  // lands on the same clock time after it.
  const before = zoneOffsetMs(wall - DAY_MS, timeZone);
  const after = zoneOffsetMs(wall + DAY_MS, timeZone);
  const real = [wall - before, wall - after].filter((c) => c + zoneOffsetMs(c, timeZone) === wall);
  const ms = real.length > 0 ? Math.min(...real) : wall - before;
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

// ---------------------------------------------------------------- edit checks

// What an edit box holds when it closes, compared with what it opened with,
// so opening a field and leaving it unchanged never sends an edit.

const oneLine = (text: string) => text.replace(/\s*\n\s*/g, " ").trim();

/** The title to save from a rename box: on one line and trimmed; null when blank or unchanged. */
export function titleEdit(original: string, typed: string): string | null {
  const t = oneLine(typed);
  return t === "" || t === oneLine(original) ? null : t;
}

/**
 * The note to save from a note box, or null when unchanged. A textarea turns
 * CRLF and CR into LF, so the original is compared after the same change.
 */
export function noteEdit(original: string, typed: string): string | null {
  return typed === original.replace(/\r\n?/g, "\n") ? null : typed;
}

/**
 * Whether a date or datetime-local value is whole enough to save. While a
 * year is typed digit by digit, Chrome reports years like 0002 as complete.
 */
const wholeDate = (v: string) => /^\d{4}-\d{2}-\d{2}/.test(v) && Number(v.slice(0, 4)) >= 1900;

export type DateCommit = { kind: "none" } | { kind: "clear" } | { kind: "set"; value: string };

/**
 * What closing a date input saves. `current` is the saved value (as `read`
 * returns it) or null; `read` turns the input's value into that form, or null.
 * An empty input (the native clear) clears, unless `badInput` (the input's
 * validity.badInput) says the browser is holding a partly cleared value; a
 * partial or unreadable one, or one equal to `current`, saves nothing.
 */
export function dateInputCommit(
  draft: string,
  current: string | null,
  read: (v: string) => string | null,
  badInput = false,
): DateCommit {
  if (draft === "") return current === null || badInput ? { kind: "none" } : { kind: "clear" };
  const value = wholeDate(draft) ? read(draft) : null;
  if (value === null || value === current) return { kind: "none" };
  return { kind: "set", value };
}

/** The id to move focus to after `removed` leaves `ids`: the next, else the previous, else null. */
export function neighborAfterRemoval(ids: readonly string[], removed: string): string | null {
  const i = ids.indexOf(removed);
  if (i === -1) return null;
  return ids[i + 1] ?? ids[i - 1] ?? null;
}

// ---------------------------------------------------------------- notices

// What a refused edit was, for the notice: the words after "Couldn't". An op
// the web app doesn't send (link.*, theme_image.delete, settings.update)
// falls back to "save".
const NOTICE_ACTIONS: Partial<Record<Op, string>> = {
  "list.create": "add the list",
  "list.update": "save the list",
  "list.delete": "delete the list",
  "list.reorder": "move the list",
  "list_group.create": "add the group",
  "list_group.update": "rename the group",
  "list_group.delete": "delete the group",
  "list_group.reorder": "move the group",
  "task.create": "add the task",
  "task.update": "save",
  "task.delete": "delete the task",
  "task.move": "move the task",
  "task.reorder": "move the task",
  "myday.add": "add the task to My Day",
  "myday.remove": "remove the task from My Day",
  "myday.reorder": "move the task in My Day",
  "step.create": "add the step",
  "step.update": "save the step",
  "step.delete": "delete the step",
  "step.reorder": "move the step",
  "attachment.delete": "delete the file",
};

type Subject = "task" | "step" | "list" | "group" | "file";

// What the op acts on, from its prefix (myday.* acts on a task).
function subjectOf(op: Op): Subject {
  const prefix = op.slice(0, op.indexOf("."));
  if (prefix === "list") return "list";
  if (prefix === "list_group") return "group";
  if (prefix === "step") return "step";
  if (prefix === "attachment") return "file";
  return "task";
}

// Where to look after an ambiguous create (SYNC-API 5.4).
const CHECK_WHERE: Record<Subject, string> = { task: "the list", step: "the task", list: "the sidebar", group: "the sidebar", file: "the task" };

// The server's not-found reasons (packages/core/ops) and the thing each one
// names: the server reports a missing group by these even on a list op.
const NOT_FOUND: Record<string, Subject> = {
  unknown_list_group: "group",
  list_group_not_found: "group",
  list_not_found: "list",
  task_not_found: "task",
  unknown_task: "task",
  unknown_step: "step",
  checklist_item_not_found: "step",
};

// A reorder whose neighbour (SYNC-API 5.2 `position`) the server couldn't use:
// it moved, was deleted, or isn't beside the item any more.
const POSITION_REFUSALS = new Set([
  "unknown_reference",
  "reference_not_sibling",
  "reference_has_no_order",
  "reference_not_in_list",
  "reference_not_found",
  "reference_not_on_my_day",
  "reference_has_no_committed_order",
]);

/**
 * The notice for an edit the server refused (SYNC-API 5.3 `rejected`, a
 * `failed` that won't be retried, or the outbox's "refused"/"too_large"):
 * the action, then the reason in plain words.
 */
// How a superseded field is named in the notice.
const FIELD_NAMES: Record<string, string> = {
  title: "the title",
  body: "the note",
  due: "the due date",
  start: "the start date",
  reminder: "the reminder",
  importance: "importance",
  status: "completion",
  completed_at: "the completion date",
  categories: "the categories",
  recurrence: "the repeat",
};

/**
 * The notice for an edit: one the server refused (`error`), or, for error
 * "superseded", one whose `fields` the server skipped because another edit
 * to them was newer (SYNC-API §6).
 */
export function noticeText(op: Op, error: string, fields: readonly string[] = []): string {
  const action = NOTICE_ACTIONS[op] ?? "save";
  const subject = subjectOf(op);
  if (error === "superseded") {
    const names = op.startsWith("task.") ? fields.map((f) => FIELD_NAMES[f] ?? f) : [`the ${subject}`];
    const what = names.length > 0 ? names.join(" and ") : `the ${subject}`;
    return `Another change to ${what} was newer, so yours ${names.length > 1 ? "weren't" : "wasn't"} kept.`;
  }
  if (error === "note_changed") return "Couldn't save your note: the task changed elsewhere.";
  if (error === "ambiguous_create") {
    return `Couldn't confirm the new ${subject}: it may have been added twice. Check ${CHECK_WHERE[subject]}.`;
  }
  const gone = error === "deleted" ? subject : Object.hasOwn(NOT_FOUND, error) ? NOT_FOUND[error] : undefined;
  let reason: string;
  if (gone !== undefined) reason = gone === subject && action.includes(subject) ? "it was deleted elsewhere" : `the ${gone} was deleted elsewhere`;
  // No order value fits between the two neighbors (Substrate keeps a list's
  // to the whole second, SYNC-API 10.4); moving a neighbor makes room.
  else if (error === "order_precision_exhausted") reason = `there's no room between those two ${subject}s. Move one of them, then try again`;
  else if (POSITION_REFUSALS.has(error)) reason = "the order changed elsewhere. Try again";
  else if (error === "list_appearance_unavailable") reason = "this server can't change list order, groups or colors";
  else if (error === "default_list") reason = "the default list can't be moved or grouped";
  else if (error === "task_not_on_my_day") reason = "it's no longer in My Day";
  else if (error === "list_excluded") reason = "that list doesn't sync";
  else if (error === "too_large") reason = "the edit is too large to send";
  else if (error === "no_default_list") reason = "no default list yet";
  else if (error === "my_day_disabled") reason = "My Day is turned off on the server";
  else reason = "the server refused it";
  return `Couldn't ${action}: ${reason}.`;
}

/**
 * The line beside the notices: Saving… while edits are unsent and the server
 * is reachable (null when none are), and otherwise that edits will go when the
 * connection or the server returns, whether or not any wait. `stored`: the
 * page keeps edits in storage, so the line may say they are saved; on memory
 * storage a reload loses them.
 */
export function editStatusText(unsent: boolean, state: ConnectivityState, stored: boolean): string | null {
  if (state === "offline") return stored ? "Offline. Edits are saved and will be sent when you reconnect." : "Offline. Edits will be sent when you reconnect.";
  if (state === "server") {
    return stored ? "The server isn't answering. Edits are saved and will be sent when it does." : "The server isn't answering. Edits will be sent when it does.";
  }
  return unsent ? "Saving…" : null;
}

/** "3 waiting": how many edits the offline line counts beside it; null for none. */
export function waitingText(count: number): string | null {
  return count > 0 ? `${count} waiting` : null;
}

// SYNC-API 5.6's refusals the owner can act on. The rest (sid_in_use, a
// bad_request, a Graph refusal) have nothing for them to change, so they get
// the generic line.
const UPLOAD_FAILURES: Record<string, string> = {
  too_large: "Files can be at most 25 MB.",
  list_excluded: "This list doesn't sync.",
  ambiguous_create: "The server couldn't tell which copy was yours. Check the task.",
  unknown_task: "The task was deleted.",
  // Refused in the page; the server answers an empty body 400.
  empty: "The file is empty.",
  // A file dropped on the pane while offline.
  offline: "Connect to add files.",
};

/** Why an upload failed, for "Couldn't upload: …". */
export const uploadFailureText = (error: string | undefined): string =>
  (error !== undefined && Object.hasOwn(UPLOAD_FAILURES, error) ? UPLOAD_FAILURES[error] : undefined) ?? "Try again later.";

/**
 * The signed-out screen's line for edits and uploads sign-out dropped; null
 * when none were. "Change" covers both.
 */
export function unsavedEditsText(count: number | null): string | null {
  if (count === null || count <= 0) return null;
  return count === 1 ? "1 change wasn't saved." : `${count} changes weren't saved.`;
}

/** The signed-out screen's line for uploads an expired session lost (they aren't stored); null when none. */
export function droppedUploadsText(count: number): string | null {
  if (count <= 0) return null;
  return count === 1 ? "1 file wasn't uploaded." : `${count} files weren't uploaded.`;
}

/** What the signed-out screen says: what the end of the session kept or lost, in order. */
export function signedOutLines(s: {
  reason: SignOutReason | null;
  /** Edits an expiry kept in storage for the next sign-in. */
  lapsedEdits: number;
  /** Uploads an expiry lost. */
  droppedUploads: number;
  /** Edits and uploads an explicit sign-out discarded; null when there was none. */
  discarded: number | null;
  /** After an expiry, the person pressed Sign out and the kept edits were deleted. */
  discardedSaved: boolean;
}): string[] {
  const lines =
    s.reason === "expired"
      ? [s.discardedSaved ? unsavedEditsText(s.lapsedEdits) : lapsedEditsText(s.lapsedEdits), droppedUploadsText(s.droppedUploads)]
      : [unsavedEditsText(s.discarded)];
  return lines.filter((l): l is string => l !== null);
}

/** The signed-out screen's line for an expired session whose unsent edits are kept. */
export function lapsedEditsText(count: number): string | null {
  if (count <= 0) return null;
  return count === 1 ? "Sign in to send 1 edit." : `Sign in to send ${count} edits.`;
}

// ---------------------------------------------------------------- sidebar

/** To Do's theme colour names the app knows (potem-apple ThemeColor). Others show no theme. */
export const ACCENTS = [
  "dark_blue", "dark_purple", "dark_rose", "dark_red", "dark_green", "dark_teal", "dark_grey",
  "light_blue", "light_purple", "light_rose", "light_red", "light_green", "light_teal", "light_grey",
  "blue", "purple",
] as const;
export type Accent = (typeof ACCENTS)[number];
export const accentOf = (color: string | null | undefined): Accent | null =>
  (ACCENTS as readonly string[]).includes(color ?? "") ? (color as Accent) : null;

/** A list name as To Do shows it: a leading emoji becomes the icon. */
export function splitListName(name: string): { emoji: string | null; title: string } {
  const m = /^(\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic}|\p{Emoji_Modifier})*)\s*/u.exec(name);
  if (!m) return { emoji: null, title: name };
  const rest = name.slice(m[0].length);
  return rest === "" ? { emoji: null, title: name } : { emoji: m[1]!, title: rest };
}

export interface SidebarListItem {
  id: string;
  name: string;
  emoji: string | null;
  /** The default list (wellknown defaultList): the home icon, and no rename or delete. */
  isDefault: boolean;
  accent: Accent | null;
  /** Open tasks; null when hidden (reference lists). */
  count: number | null;
}
export type SidebarEntry =
  | { kind: "list"; list: SidebarListItem }
  | { kind: "group"; id: string; name: string; lists: SidebarListItem[] };
export interface SidebarTree {
  /** The default list, then groups and top-level lists in one ordering. */
  top: SidebarEntry[];
  /** Reference lists, in their own section, ungrouped. */
  reference: SidebarListItem[];
}

const isDefault = (l: MirrorList) => l.wellknown === "defaultList";

export function sidebarTree(store: MirrorStore): SidebarTree {
  const open = new Map<string, number>();
  for (const t of store.tasks()) {
    if (t.status !== "completed" && t.list_id !== null) open.set(t.list_id, (open.get(t.list_id) ?? 0) + 1);
  }
  const item = (l: MirrorList): SidebarListItem => {
    const name = l.name ?? "Untitled list";
    const { emoji, title } = splitListName(name);
    return {
      id: l.id,
      name: title,
      emoji,
      isDefault: isDefault(l),
      accent: accentOf(l.theme.color),
      count: l.sync === "reference" ? null : (open.get(l.id) ?? 0),
    };
  };
  const byOrder = (a: MirrorList, b: MirrorList) =>
    sidebarOrder({ key: a.sort_key, name: a.name ?? "" }, { key: b.sort_key, name: b.name ?? "" });

  const lists = [...store.lists()];
  const todo = lists.filter((l) => l.sync !== "reference");
  const groups = new Map(store.groups().map((g) => [g.id, g]));
  const groupOf = (l: MirrorList) => (l.group_id !== null && groups.has(l.group_id) ? l.group_id : null);

  const defaults = todo.filter((l) => isDefault(l) && groupOf(l) === null).sort(byOrder);
  const members = new Map<string, MirrorList[]>();
  const top: { key: string | null; name: string; entry: () => SidebarEntry }[] = [];
  for (const l of todo) {
    const g = groupOf(l);
    if (g !== null) members.set(g, [...(members.get(g) ?? []), l]);
    else if (!isDefault(l)) top.push({ key: l.sort_key, name: l.name ?? "", entry: () => ({ kind: "list", list: item(l) }) });
  }
  for (const g of groups.values()) {
    top.push({
      key: g.sort_key,
      name: g.name ?? "",
      entry: () => ({ kind: "group", id: g.id, name: g.name ?? "Untitled group", lists: (members.get(g.id) ?? []).sort(byOrder).map(item) }),
    });
  }
  top.sort(sidebarOrder);
  return {
    top: [...defaults.map((l): SidebarEntry => ({ kind: "list", list: item(l) })), ...top.map((t) => t.entry())],
    reference: lists.filter((l) => l.sync === "reference").sort(byOrder).map(item),
  };
}

export type MoveTarget =
  | { kind: "list"; id: string; label: string }
  | { kind: "group"; id: string; label: string; lists: { id: string; label: string }[] };

/**
 * The lists a task can move to, for "Move to list": the sidebar's lists and
 * groups in its order, without reference lists (they don't sync tasks to
 * edit) and without the task's own list. A group left empty is dropped.
 */
export function moveTargets(tree: SidebarTree, currentListId: string | null): MoveTarget[] {
  const label = (l: SidebarListItem) => (l.emoji !== null ? `${l.emoji} ${l.name}` : l.name);
  const out: MoveTarget[] = [];
  for (const e of tree.top) {
    if (e.kind === "list") {
      if (e.list.id !== currentListId) out.push({ kind: "list", id: e.list.id, label: label(e.list) });
      continue;
    }
    const lists = e.lists.filter((l) => l.id !== currentListId).map((l) => ({ id: l.id, label: label(l) }));
    if (lists.length > 0) out.push({ kind: "group", id: e.id, label: e.name, lists });
  }
  return out;
}

// ---------------------------------------------------------------- task rows

export type CompletedBucket =
  | { kind: "day"; day: string }
  | { kind: "week"; start: string; end: string }
  | { kind: "month"; year: number; month: number };

/**
 * Completed's grouping (SYNC-API 4.10): a day each for the 14 days up to
 * today (and any later day), then six seven-day weeks counting back from the
 * day before those, then calendar months.
 */
export function completedBucket(day: string, today: string): CompletedBucket {
  const firstDay = addDays(today, -13);
  if (day >= firstDay) return { kind: "day", day };
  const back = Math.floor((dayMs(firstDay) - dayMs(day) - DAY_MS) / (7 * DAY_MS));
  if (back < 6) {
    const end = addDays(firstDay, -1 - 7 * back);
    return { kind: "week", start: addDays(end, -6), end };
  }
  return { kind: "month", year: Number(day.slice(0, 4)), month: Number(day.slice(5, 7)) };
}

function bucketLabel(b: CompletedBucket, today: string, locale: string | undefined): string {
  switch (b.kind) {
    case "day":
      return dateLabel(b.day, today, locale).text;
    case "week": {
      const sameMonth = b.start.slice(0, 7) === b.end.slice(0, 7);
      const first = formatDay(b.start, { month: "short", day: "numeric" }, locale);
      const last = formatDay(b.end, sameMonth ? { day: "numeric" } : { month: "short", day: "numeric" }, locale);
      const year = b.end.slice(0, 4) === today.slice(0, 4) ? "" : `, ${b.end.slice(0, 4)}`;
      return `${first} – ${last}${year}`;
    }
    case "month":
      return formatDay(`${b.year}-${String(b.month).padStart(2, "0")}-01`, { month: "long", year: "numeric" }, locale);
  }
}

const bucketKey = (b: CompletedBucket) => (b.kind === "day" ? b.day : b.kind === "week" ? `w${b.start}` : `m${b.year}-${b.month}`);

export interface CompletedGroup {
  key: string;
  label: string;
  ids: string[];
}

/** The Completed smart list in groups, newest first; tasks with no completion date last. */
export function completedGroups(store: MirrorStore, today: string, locale?: string): CompletedGroup[] {
  const groups: CompletedGroup[] = [];
  // The list is sorted by completed_at desc with nulls last, so each group is one run.
  for (const t of smartListTasks(store, "completed", { today })) {
    const b = t.completed_at === null ? null : completedBucket(t.completed_at, today);
    const key = b === null ? "none" : bucketKey(b);
    const last = groups.at(-1);
    if (last?.key === key) last.ids.push(t.id);
    else groups.push({ key, label: b === null ? "No completion date" : bucketLabel(b, today, locale), ids: [t.id] });
  }
  return groups;
}

export type TaskView = { view: "smart"; list: SmartList } | { view: "list"; id: string };
export type TaskRow =
  | { kind: "task"; id: string }
  /** A heading in the list; `toggle` when it opens and closes the tasks under it. */
  | { kind: "section"; key: string; label: string; count: number; toggle: boolean };

/** The rows a task list shows: tasks, and the headings between them. */
export function taskRows(
  store: MirrorStore,
  view: TaskView,
  today: string,
  opts: { completedOpen: boolean },
  locale?: string,
): TaskRow[] {
  const rows: TaskRow[] = [];
  if (view.view === "smart" && view.list === "completed") {
    for (const g of completedGroups(store, today, locale)) {
      rows.push({ kind: "section", key: g.key, label: g.label, count: g.ids.length, toggle: false });
      for (const id of g.ids) rows.push({ kind: "task", id });
    }
    return rows;
  }
  const tasks = view.view === "smart" ? smartListTasks(store, view.list, { today }) : listTasks(store, view.id);
  const done: string[] = [];
  for (const t of tasks) {
    if (t.status === "completed") done.push(t.id);
    else rows.push({ kind: "task", id: t.id });
  }
  if (done.length > 0) {
    rows.push({ kind: "section", key: "completed", label: "Completed", count: done.length, toggle: true });
    if (opts.completedOpen) for (const id of done) rows.push({ kind: "task", id });
  }
  return rows;
}

// ---------------------------------------------------------------- detail

// Steps' shown order lives in the engine, because the overlay needs it.
export { orderedSteps };

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A stored recurrence (Graph's patternedRecurrence) in words: "Weekly", "Every 2 days", "Weekdays". */
export function describeRecurrence(value: unknown): string | null {
  if (!isRecord(value) || !isRecord(value.pattern) || typeof value.pattern.type !== "string") return null;
  const p = value.pattern;
  const interval = typeof p.interval === "number" && p.interval >= 1 ? Math.floor(p.interval) : 1;
  const days = Array.isArray(p.daysOfWeek) ? p.daysOfWeek.filter((d): d is string => typeof d === "string") : [];
  const every = (one: string, many: string) => (interval === 1 ? one : `Every ${interval} ${many}`);
  switch (p.type) {
    case "daily":
      return every("Daily", "days");
    case "weekly": {
      const weekdays = WEEKDAYS.slice(1, 6);
      if (interval === 1 && days.length === 5 && weekdays.every((d) => days.includes(d))) return "Weekdays";
      const base = every("Weekly", "weeks");
      if (days.length <= 1) return base;
      const short = WEEKDAYS.filter((d) => days.includes(d)).map((d) => d[0]!.toUpperCase() + d.slice(1, 3));
      return `${base}: ${short.join(", ")}`;
    }
    case "absoluteMonthly":
    case "relativeMonthly":
      return every("Monthly", "months");
    case "absoluteYearly":
    case "relativeYearly":
      return every("Yearly", "years");
    default:
      return "Repeats";
  }
}

// Tags that end a line when an html body is read as text. A private-use
// character marks each one; bodyText keeps it (it isn't whitespace), and the
// text is split on it afterwards.
const LINE_BREAK_TAGS = new Set(["br", "/p", "/div", "/li", "/tr", "/h1", "/h2", "/h3", "/h4", "/h5", "/h6", "/blockquote", "/pre"]);
const MARK = "";

function markLineBreaks(html: string): string {
  let out = "";
  let i = 0;
  for (;;) {
    const lt = html.indexOf("<", i);
    if (lt === -1) return out + html.slice(i);
    const gt = html.indexOf(">", lt + 1);
    if (gt === -1) return out + html.slice(i);
    const name = /^\/?[a-zA-Z0-9]*/.exec(html.slice(lt + 1, Math.min(gt, lt + 13)))![0].toLowerCase();
    out += html.slice(i, gt + 1) + (LINE_BREAK_TAGS.has(name) ? MARK : "");
    i = gt + 1;
  }
}

/**
 * A task note as plain text with its line breaks: a text body as written; an
 * html body read by the same rule as search (bodyText, SYNC-API 4.10), with a
 * line break where a block or <br> ended. Never markup: the view renders it as
 * a text node.
 */
export function noteText(body: FeedTask["body"]): string {
  if (body === null) return "";
  if (body.type !== "html") return body.content;
  const text = bodyText({ type: "html", content: markLineBreaks(body.content.replaceAll(MARK, "")) });
  return text
    .split(MARK)
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+|\n+$/g, "");
}

const SAFE_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/** The URL to link to, or null unless it is an absolute http:, https: or mailto: URL. */
export function safeHref(url: string | null): string | null {
  if (url === null) return null;
  try {
    const u = new URL(url);
    return SAFE_PROTOCOLS.has(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

/**
 * The link that carries the task's adapter mark (`<adapter>:<external_id>`),
 * or undefined: only a task the server says an adapter owns has one, so a
 * link that merely looks like a mark stays an ordinary link.
 */
export function markLink(t: Pick<FeedTask, "links" | "source">): FeedLink | undefined {
  const s = t.source;
  if (s === null) return undefined;
  // Several links can share the mark; the one at the source's URL is the mark.
  const marked = t.links.filter((l) => l.external_id === `${s.adapter}:${s.external_id}`);
  return marked.find((l) => l.url === s.url) ?? marked[0];
}

/** The task's links without the mark link, which the source badge stands for. */
export function plainLinks(t: Pick<FeedTask, "links" | "source">): FeedLink[] {
  const mark = markLink(t);
  return mark === undefined ? t.links : t.links.filter((l) => l !== mark);
}

/** Where "Open in <adapter>" goes: the source's URL when it is http or https, else null. */
export function sourceOpenUrl(source: Pick<FeedSource, "url">): string | null {
  const href = safeHref(source.url);
  return href !== null && !href.startsWith("mailto:") ? href : null;
}

export type TextPart = { text: string; href?: string };

// Bounded, so one match can't run unbounded over a hostile body.
const URL_IN_TEXT = /\b(?:https?:\/\/|mailto:)[^\s<>"']{1,2048}/gi;
const TRAILING = new Set([".", ",", ";", ":", "!", "?", ")", "]", "}"]);

// Drops trailing punctuation by walking back from the end: linear, where a
// /[…]+$/ regex retries from every start in a long run that isn't at the end.
function trimTrailing(url: string): string {
  let end = url.length;
  while (end > 0 && TRAILING.has(url[end - 1]!)) end--;
  return url.slice(0, end);
}

/** Splits text into plain parts and links (only safe ones; others stay text). */
export function linkify(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let plain = "";
  let last = 0;
  for (const m of text.matchAll(URL_IN_TEXT)) {
    const url = trimTrailing(m[0]);
    const href = safeHref(url);
    if (href === null || url === "") continue;
    plain += text.slice(last, m.index);
    if (plain !== "") parts.push({ text: plain });
    plain = "";
    parts.push({ text: url, href });
    last = m.index + url.length;
  }
  plain += text.slice(last);
  if (plain !== "") parts.push({ text: plain });
  return parts;
}

/**
 * The image types the page previews: the ones the BFF passes through with
 * their own Content-Type (bff/api.ts RASTER_TYPES). It sends any other type as
 * application/octet-stream, which an <img> can't show. SVG is left out on
 * purpose: it can carry script.
 */
export const PREVIEW_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"];

/** Whether an attachment with this content type opens in the image preview. */
export function canPreview(contentType: string | null): boolean {
  if (contentType === null) return false;
  return PREVIEW_TYPES.includes(contentType.split(";")[0].trim().toLowerCase());
}

/** A file size as the Mac app shows it: "325 bytes", "48 KB", "2.4 MB". */
export function sizeLabel(bytes: number | null): string | null {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1000) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  const units = ["KB", "MB", "GB", "TB"];
  let n = bytes / 1000;
  let u = 0;
  while (n >= 1000 && u < units.length - 1) {
    n /= 1000;
    u++;
  }
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[u]}`;
}

// ---------------------------------------------------------------- search

/** The longest query the server accepts (GET /api/v1/search answers bad_query beyond it). */
const MAX_SEARCH_CHARS = 256;

/** The words typed, with the ends trimmed: what the local search matches. */
export const searchText = (q: string): string => q.trim();

/**
 * `text` cut to at most `max` UTF-16 units (the server's measure) without
 * splitting a character: half of a surrogate pair would make
 * encodeURIComponent throw.
 */
function cutWhole(text: string, max: number): string {
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out;
}

/**
 * `text` with each lone surrogate replaced by U+FFFD, as
 * String.prototype.toWellFormed does (ES2024, past this build's ES2022 lib).
 */
const wellFormed = (text: string): string =>
  text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");

/** The BFF path for "search all history", or null for an empty query. */
export function searchPath(q: string): string | null {
  const text = cutWhole(wellFormed(searchText(q)), MAX_SEARCH_CHARS);
  return text === "" ? null : `search?q=${encodeURIComponent(text)}`;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// One task as the server sends it ({ kind, id, data, field_clock }), kept only
// if the page can render it: the fields the views index into have their shape.
function readTask(entry: unknown): MirrorTask | null {
  if (!isObject(entry) || typeof entry.id !== "string" || !ID.test(entry.id) || !isObject(entry.data)) return null;
  const d = entry.data;
  if (
    typeof d.title !== "string" ||
    typeof d.status !== "string" ||
    !Array.isArray(d.steps) ||
    !Array.isArray(d.links) ||
    !Array.isArray(d.attachments) ||
    !isObject(d.reminder) ||
    !isObject(d.my_day)
  ) {
    return null;
  }
  const task = d as unknown as FeedTask;
  // A server from before the feed carried `source` omits it; the views read null.
  return { ...task, id: entry.id, source: task.source ?? null };
}

/** The tasks of a GET /search response, or null when it isn't a results list. */
export function parseSearchResponse(json: unknown): MirrorTask[] | null {
  if (!isObject(json) || !Array.isArray(json.results)) return null;
  return json.results.flatMap((e) => readTask(e) ?? []);
}

/**
 * Where a search's detail pane gets its task: the store (a mirror task, or a
 * pending create), "gone" for a mirror task pending deletion, or the server
 * for a task the mirror doesn't hold. A pending deletion is decided by the
 * mirror's own copy (baseTask), so the server's copy never brings it back.
 */
export function searchDetailSource(store: MirrorStore, id: string): "store" | "gone" | "server" {
  if (store.task(id) !== undefined) return "store";
  return store.baseTask(id) !== undefined ? "gone" : "server";
}

/** The task of a GET /tasks/{sid} response, or null. */
export const parseTaskResponse = (json: unknown): MirrorTask | null => readTask(json);

/**
 * The server hits the mirror lacks, in the server's order: not in the mirror,
 * not among the local results, not repeated, and, when completed tasks are
 * off, open ones only.
 */
export function olderTasks(
  hits: readonly MirrorTask[],
  localIds: Iterable<string>,
  store: MirrorStore,
  includeCompleted: boolean,
): MirrorTask[] {
  const seen = new Set(localIds);
  const out: MirrorTask[] = [];
  for (const h of hits) {
    // The mirror's own copy, not the overlay: a task pending deletion is still
    // held, and must not come back as an older hit.
    if (seen.has(h.id) || store.baseTask(h.id) !== undefined) continue;
    seen.add(h.id);
    if (includeCompleted || h.status !== "completed") out.push(h);
  }
  return out;
}

// The adapter problems the main window shows in its bar (SYNC-API 5.8
// `problem`), with the adapter's own state "error" counted as one. An
// adapter that is off or being removed shows none.
const PROBLEM_TEXT: Record<string, (name: string) => string> = {
  token_expired: (n) => `${n} sync is paused: the token expired.`,
  token_refused: (n) => `${n} sync is paused: ${n} refused the token.`,
  budget_too_small: (n) => `${n} can't finish a sync within its limit of calls.`,
  deletions_held: (n) => `${n} is holding deletions for you to confirm.`,
};

export function adapterProblems(adapters: readonly AdapterSummary[]): { id: string; text: string }[] {
  const out: { id: string; text: string }[] = [];
  for (const a of adapters) {
    if (a.state === "off" || a.state === "removing") continue;
    const text = a.problem ? (PROBLEM_TEXT[a.problem]?.(a.name) ?? `${a.name} needs attention.`) : a.state === "error" ? `${a.name} sync stopped with an error.` : null;
    if (text !== null) out.push({ id: a.id, text });
  }
  return out;
}
