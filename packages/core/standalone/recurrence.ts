// The next instance of a repeating task (standalone mode, SYNC-API section 10.1).
// All arithmetic is on YYYY-MM-DD strings read as UTC days: a bare date has no
// zone, and local-time Date math would shift it across DST.
import type { PatternedRecurrence } from "../graph/types";

const DAY_MS = 86_400_000;
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const INDEXES = ["first", "second", "third", "fourth"];

const toMs = (d: string): number => Date.parse(`${d}T00:00:00Z`);
const toDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const addDays = (d: string, n: number): string => toDate(toMs(d) + n * DAY_MS);
const weekday = (d: string): number => new Date(toMs(d)).getUTCDay();
const lastDayOf = (year: number, month: number): number => new Date(Date.UTC(year, month, 0)).getUTCDate();
const pad = (n: number): string => String(n).padStart(2, "0");

function ymd(d: string): [number, number, number] {
  return [Number(d.slice(0, 4)), Number(d.slice(5, 7)), Number(d.slice(8, 10))];
}

// year/month (1-12, any overflow normalised) with the day clamped to the month.
function clamped(year: number, month: number, day: number): string {
  const y = year + Math.floor((month - 1) / 12);
  const m = ((((month - 1) % 12) + 12) % 12) + 1;
  return `${y}-${pad(m)}-${pad(Math.min(day, lastDayOf(y, m)))}`;
}

// The nth (or last) given weekday of a month.
function nthWeekday(year: number, month: number, index: string, dow: number): string {
  const y = year + Math.floor((month - 1) / 12);
  const m = ((((month - 1) % 12) + 12) % 12) + 1;
  if (index === "last") {
    const last = `${y}-${pad(m)}-${pad(lastDayOf(y, m))}`;
    return addDays(last, -((weekday(last) - dow + 7) % 7));
  }
  const first = `${y}-${pad(m)}-01`;
  const n = Math.max(0, INDEXES.indexOf(index));
  return addDays(first, ((dow - weekday(first) + 7) % 7) + 7 * n);
}

const dayNumber = (name: string | undefined): number | null => {
  const i = WEEKDAYS.indexOf((name ?? "").toLowerCase());
  return i < 0 ? null : i;
};

function nextDue(rec: PatternedRecurrence, from: string): string | null {
  const p = rec.pattern;
  const interval = Math.max(1, p.interval || 1);
  const [y, m, d] = ymd(from);
  switch (p.type) {
    case "daily":
      return addDays(from, interval);
    case "weekly": {
      const first = dayNumber(p.firstDayOfWeek) ?? 0;
      const offset = (n: number) => (n - first + 7) % 7;
      const listed = (p.daysOfWeek ?? []).map(dayNumber).filter((n): n is number => n !== null);
      const days = [...new Set(listed.length ? listed : [weekday(from)])].map(offset).sort((a, b) => a - b);
      const here = offset(weekday(from));
      const weekStart = addDays(from, -here);
      const later = days.find((o) => o > here);
      return later !== undefined ? addDays(weekStart, later) : addDays(weekStart, interval * 7 + days[0]);
    }
    case "absoluteMonthly":
      return clamped(y, m + interval, p.dayOfMonth ?? d);
    case "relativeMonthly":
      return nthWeekday(y, m + interval, p.index ?? "first", dayNumber(p.daysOfWeek?.[0]) ?? weekday(from));
    case "absoluteYearly":
      return clamped(y + interval, p.month ?? m, p.dayOfMonth ?? d);
    case "relativeYearly":
      return nthWeekday(y + interval, p.month ?? m, p.index ?? "first", dayNumber(p.daysOfWeek?.[0]) ?? weekday(from));
    default:
      return null;
  }
}

// `from` is the finished instance's due date (its completion date when it has
// none). Null when the range has ended or the pattern is not one Graph defines.
export function nextOccurrence(
  rec: PatternedRecurrence,
  from: string,
): { due: string; rec: PatternedRecurrence } | null {
  const due = nextDue(rec, from);
  if (!due) return null;
  const range = rec.range;
  if (range.type === "endDate" && range.endDate && due > range.endDate.slice(0, 10)) return null;
  if (range.type === "numbered") {
    const left = range.numberOfOccurrences ?? 0;
    if (left <= 1) return null;
    return { due, rec: { ...rec, range: { ...range, numberOfOccurrences: left - 1 } } };
  }
  return { due, rec };
}
