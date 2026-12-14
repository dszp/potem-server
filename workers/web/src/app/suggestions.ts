import { compareKeysDesc, compareSidebarOrder } from "../sync/order-key.ts";
import { inMyDay } from "../sync/smart-lists.ts";
import type { MirrorStore, MirrorTask } from "../sync/store.ts";
import type { Prefs } from "./host.ts";
import { addDays, dayIn } from "./model.ts";

// My Day's suggestions panel, in Microsoft To Do's sections and rules. The
// Apple apps compute the same (potem-apple SyncKit Suggestions.swift,
// toDoSuggestions; docs/DESIGN.md "My Day suggestions"); keep the two in step.

export type SuggestionKind = "yesterday" | "later" | "earlier" | "recent";

export interface SuggestionSection {
  kind: SuggestionKind;
  tasks: MirrorTask[];
  /** Yesterday's section: the My Day it comes from (not always yesterday). */
  day?: string;
}

export interface SuggestionOpts {
  /** Today in the server's zone, YYYY-MM-DD. */
  today: string;
  /** The server's zone: a reminder counts from the start of today there. */
  timeZone: string;
  /** The day Yesterday last came from (remembered per account), or null. */
  remembered: string | null;
  /** "Show tasks due today in My Day": those tasks count as already in My Day. */
  dueTodayInMyDay?: boolean;
}

const instant = (s: string | null): number => (s === null ? Number.NaN : Date.parse(s));

/**
 * The sections in display order, empty ones left out. Candidates are open
 * tasks outside reference lists; a task appears once, in the first section
 * that takes it. Ties go by list order (as the sidebar), then task order (as
 * the list).
 */
export function myDaySuggestions(store: MirrorStore, o: SuggestionOpts): SuggestionSection[] {
  const { today } = o;
  const candidates = store.tasks().filter((t) => {
    if (t.status === "completed") return false;
    // Only tasks in a known to-do list, as the Apple apps take them (unlike the
    // smart lists, a task whose list hasn't arrived is left out).
    const l = t.list_id === null ? undefined : store.list(t.list_id);
    return l !== undefined && l.sync !== "reference";
  });

  const listKey = (t: MirrorTask) => {
    const l = t.list_id === null ? undefined : store.list(t.list_id);
    return { key: l?.sort_key ?? null, name: l?.name ?? "" };
  };
  const byListThenTask = (a: MirrorTask, b: MirrorTask): number =>
    a.list_id !== b.list_id ? compareSidebarOrder(listKey(a), listKey(b)) : compareKeysDesc(a.order, b.order);

  const tomorrow = addDays(today, 1);
  const inTwoDays = addDays(today, 2);
  const open = candidates.filter((t) => !inMyDay(t, o));

  const used = new Set<string>();
  const sections: SuggestionSection[] = [];
  const add = (kind: SuggestionKind, tasks: MirrorTask[], day?: string) => {
    const fresh = tasks.filter((t) => !used.has(t.id));
    for (const t of fresh) used.add(t.id);
    if (fresh.length > 0) sections.push(day === undefined ? { kind, tasks: fresh } : { kind, tasks: fresh, day });
  };

  // Yesterday: the latest earlier My Day, remembered so that it only moves
  // forward (once its tasks are all back in today's My Day the section stays
  // empty rather than falling back to an older day).
  let catchUp: string | null = o.remembered !== null && o.remembered < today ? o.remembered : null;
  for (const t of candidates) {
    const d = t.my_day.committed_day;
    if (d !== null && d < today && (catchUp === null || d > catchUp)) catchUp = d;
  }
  if (catchUp !== null) {
    const day = catchUp;
    // committed_order ascending, a missing one last, as the Apple apps sort it.
    const ord = (t: MirrorTask) => t.my_day.committed_order ?? "~";
    add(
      "yesterday",
      candidates.filter((t) => t.my_day.committed_day === day).sort((a, b) => (ord(a) < ord(b) ? -1 : ord(a) > ord(b) ? 1 : 0)),
      day,
    );
  }

  add(
    "later",
    open
      .filter((t) => t.due === today || t.due === tomorrow)
      .sort((a, b) => (a.due !== b.due ? (a.due! < b.due! ? -1 : 1) : byListThenTask(a, b))),
  );
  add(
    "earlier",
    open
      .filter((t) => t.due !== null && t.due < today)
      .sort((a, b) => (a.due !== b.due ? (a.due! > b.due! ? -1 : 1) : byListThenTask(a, b))),
  );
  add(
    "recent",
    open
      .filter((t) => {
        if (t.reminder.on && t.reminder.at !== null) {
          const day = dayIn(t.reminder.at, o.timeZone);
          if (day !== null && day >= today) return false;
        }
        if (t.due !== null && t.due < inTwoDays) return false;
        return !Number.isNaN(instant(t.created_at));
      })
      .sort((a, b) => {
        const x = instant(a.created_at);
        const y = instant(b.created_at);
        return x !== y ? y - x : byListThenTask(a, b);
      }),
  );
  return sections;
}

/** Yesterday's day when it moves `remembered` forward, else null: what to remember next. */
export function laterCatchUpDay(sections: readonly SuggestionSection[], remembered: string | null): string | null {
  const day = sections.find((s) => s.kind === "yesterday")?.day ?? null;
  return day !== null && (remembered === null || day > remembered) ? day : null;
}

const DAY_MS = 86_400_000;

/** A section's heading. Yesterday's names its day: "Yesterday", a weekday 2–6 days back, else a short date. */
export function sectionTitle(section: SuggestionSection, today: string, locale?: string): string {
  switch (section.kind) {
    case "later":
      return "Later";
    case "earlier":
      return "Earlier";
    case "recent":
      return "Recently added";
    case "yesterday": {
      if (section.day === undefined) return "Yesterday";
      const ms = Date.parse(`${section.day}T00:00:00Z`);
      const back = Math.round((Date.parse(`${today}T00:00:00Z`) - ms) / DAY_MS);
      if (back <= 1) return "Yesterday";
      const opts: Intl.DateTimeFormatOptions = back < 7 ? { weekday: "long" } : { month: "short", day: "numeric" };
      return new Intl.DateTimeFormat(locale, { ...opts, timeZone: "UTC" }).format(new Date(ms));
    }
  }
}

/** What Show More adds each time, as in To Do. */
export const SUGGESTION_PAGE = 5;

/** How many of `total` a section shows at first; a start of 0 shows all. */
export const startCount = (total: number, start: number): number => (start > 0 ? Math.min(start, total) : total);

/**
 * The paging under a section of `total` tasks, given its starting count and
 * the count the person chose (null: the start): how many show, what Show More
 * would show (null: no Show More), and whether Show All and Show Fewer apply.
 */
export function pagingButtons(
  total: number,
  start: number,
  chosen: number | null,
): { shown: number; more: number | null; all: boolean; fewer: boolean } {
  const first = startCount(total, start);
  const shown = Math.min(chosen ?? first, total);
  const hidden = shown < total;
  return { shown, more: hidden ? shown + SUGGESTION_PAGE : null, all: hidden, fewer: shown > first };
}

export type StartCounts = Record<SuggestionKind, number>;

/** To Do's starting counts: all of Yesterday, 7 Later, 7 Earlier, 5 Recently added. */
export const DEFAULT_START_COUNTS: StartCounts = { yesterday: 0, later: 7, earlier: 7, recent: 5 };

/** The starting counts, kept per device (not synced). */
export const START_COUNTS_PREF = "potem.suggestion_counts";

const validCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 999;

export function readStartCounts(prefs: Prefs | null): StartCounts {
  let saved: Record<string, unknown> = {};
  try {
    const raw = prefs?.getItem(START_COUNTS_PREF);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (parsed !== null && typeof parsed === "object") saved = parsed as Record<string, unknown>;
  } catch {
    // Unreadable prefs: the defaults.
  }
  const out = { ...DEFAULT_START_COUNTS };
  for (const k of Object.keys(out) as SuggestionKind[]) {
    const v = saved[k];
    if (validCount(v)) out[k] = v;
  }
  return out;
}

export function writeStartCount(prefs: Prefs | null, kind: SuggestionKind, count: number): StartCounts {
  const next = { ...readStartCounts(prefs), [kind]: validCount(count) ? count : DEFAULT_START_COUNTS[kind] };
  try {
    prefs?.setItem(START_COUNTS_PREF, JSON.stringify(next));
  } catch {
    // Storage full or blocked: the change lasts for this page only.
  }
  return next;
}
