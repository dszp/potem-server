// The repeat editor's rules and their stored shape. The JSON for the five
// presets is the Apple app's RepeatPreset.recurrence(due:) (Recurrence.swift),
// key for key; custom rules use the same shape with another interval or day
// set. The feed stores Graph's patternedRecurrence as is (SYNC-API 4).

export type Weekday = "sunday" | "monday" | "tuesday" | "wednesday" | "thursday" | "friday" | "saturday";
export type RepeatUnit = "day" | "week" | "month" | "year";
export interface RepeatRule {
  every: number;
  unit: RepeatUnit;
  /** Weeks only; left out, the due date's weekday. */
  weekdays?: Weekday[];
}

/** Sunday first, as Date.getUTCDay() numbers them. */
export const WEEKDAYS: readonly Weekday[] = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

export const MAX_EVERY = 999;

export interface Preset {
  title: string;
  /** The rule for a task due on `due`. */
  rule: (due: string) => RepeatRule;
}

export const PRESETS: readonly Preset[] = [
  { title: "Daily", rule: () => ({ every: 1, unit: "day" }) },
  { title: "Weekdays", rule: () => ({ every: 1, unit: "week", weekdays: WEEKDAYS.slice(1, 6) as Weekday[] }) },
  { title: "Weekly", rule: (due) => ({ every: 1, unit: "week", weekdays: [weekdayOf(due)] }) },
  { title: "Monthly", rule: () => ({ every: 1, unit: "month" }) },
  { title: "Yearly", rule: () => ({ every: 1, unit: "year" }) },
];

export const presetRule = (p: Preset, due: string): RepeatRule => p.rule(due);

// A bare YYYY-MM-DD is read from its own parts, never through the browser's zone.
function parts(due: string): { y: number; m: number; d: number } {
  const [y, m, d] = due.split("-").map(Number) as [number, number, number];
  return { y, m, d };
}

export function weekdayOf(due: string): Weekday {
  const { y, m, d } = parts(due);
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]!;
}

const byWeek = (days: readonly Weekday[]) => WEEKDAYS.filter((d) => days.includes(d));

/** The `recurrence` value for `rule` on a task due `due` (YYYY-MM-DD). */
export function recurrenceFor(rule: RepeatRule, due: string): Record<string, unknown> {
  const pattern: Record<string, unknown> = { interval: rule.every, firstDayOfWeek: "sunday" };
  const { m, d } = parts(due);
  switch (rule.unit) {
    case "day":
      pattern.type = "daily";
      break;
    case "week": {
      pattern.type = "weekly";
      // Presets keep their listed order (monday to friday), which is also week order.
      pattern.daysOfWeek = rule.weekdays && rule.weekdays.length > 0 ? byWeek(rule.weekdays) : [weekdayOf(due)];
      break;
    }
    case "month":
      pattern.type = "absoluteMonthly";
      pattern.dayOfMonth = d;
      break;
    case "year":
      pattern.type = "absoluteYearly";
      pattern.dayOfMonth = d;
      pattern.month = m;
      break;
  }
  return { pattern, range: { type: "noEnd", startDate: due } };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The rule a stored recurrence stands for, or null when the editor can't write
 * it back (relative months and years, an end date, a count, a weekly rule with
 * no days).
 */
export function ruleOf(recurrence: unknown): RepeatRule | null {
  if (!isRecord(recurrence) || !isRecord(recurrence.pattern) || !isRecord(recurrence.range)) return null;
  if (recurrence.range.type !== "noEnd") return null;
  const p = recurrence.pattern;
  // A rule starting on another day changes which dates a weekly or yearly
  // repeat fires on, and Save would overwrite it with "sunday".
  if (p.firstDayOfWeek !== "sunday") return null;
  const every = p.interval;
  if (typeof every !== "number" || !Number.isInteger(every) || every < 1 || every > MAX_EVERY) return null;
  switch (p.type) {
    case "daily":
      return { every, unit: "day" };
    case "weekly": {
      if (!Array.isArray(p.daysOfWeek)) return null;
      const days = p.daysOfWeek.filter((x): x is Weekday => WEEKDAYS.includes(x as Weekday));
      if (days.length === 0 || days.length !== p.daysOfWeek.length) return null;
      return { every, unit: "week", weekdays: byWeek(days) };
    }
    case "absoluteMonthly":
      return { every, unit: "month" };
    case "absoluteYearly":
      return { every, unit: "year" };
    default:
      return null;
  }
}

/** Whether the custom form's inputs make a rule: `every` is an integer 1 to 999, and weeks need a day. */
export function formValid(every: string, unit: RepeatUnit, days: readonly Weekday[]): boolean {
  if (!/^\d+$/.test(every)) return false;
  const n = Number(every);
  return n >= 1 && n <= MAX_EVERY && (unit !== "week" || days.length > 0);
}
