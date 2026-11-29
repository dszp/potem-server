import { describe, it, expect } from "vitest";
import { nextOccurrence } from "@potem/core/standalone/recurrence";
import type { PatternedRecurrence } from "@potem/core/graph/types";

const noEnd = { type: "noEnd", startDate: "2026-01-01" };
const rec = (pattern: Record<string, unknown>, range: Record<string, unknown> = noEnd) =>
  ({ pattern, range }) as PatternedRecurrence;

describe("nextOccurrence", () => {
  it.each<[string, PatternedRecurrence, string, string | null]>([
    ["daily-1", rec({ type: "daily", interval: 1 }), "2026-11-28", "2026-11-29"],
    ["daily-3", rec({ type: "daily", interval: 3 }), "2026-11-28", "2026-12-01"],
    [
      "weekly-mon-wed",
      rec({ type: "weekly", interval: 1, daysOfWeek: ["monday", "wednesday"], firstDayOfWeek: "sunday" }),
      "2026-11-30",
      "2026-12-02",
    ],
    [
      "weekly-wrap-2",
      rec({ type: "weekly", interval: 2, daysOfWeek: ["monday"], firstDayOfWeek: "sunday" }),
      "2026-11-30",
      "2026-12-14",
    ],
    ["monthly-31st", rec({ type: "absoluteMonthly", interval: 1, dayOfMonth: 31 }), "2027-01-31", "2027-02-28"],
    ["monthly-31st-leap", rec({ type: "absoluteMonthly", interval: 1, dayOfMonth: 31 }), "2028-01-31", "2028-02-29"],
    [
      "relative-last-fri",
      rec({ type: "relativeMonthly", interval: 1, index: "last", daysOfWeek: ["friday"] }),
      "2026-11-27",
      "2026-12-25",
    ],
    ["yearly-feb29", rec({ type: "absoluteYearly", interval: 1, month: 2, dayOfMonth: 29 }), "2028-02-29", "2029-02-28"],
    [
      "end-date-reached",
      rec({ type: "daily", interval: 1 }, { type: "endDate", startDate: "2026-01-01", endDate: "2026-11-28" }),
      "2026-11-28",
      null,
    ],
    [
      "numbered-last",
      rec({ type: "daily", interval: 1 }, { type: "numbered", startDate: "2026-01-01", numberOfOccurrences: 1 }),
      "2026-11-28",
      null,
    ],
  ])("%s", (_label, r, from, expected) => {
    expect(nextOccurrence(r, from)?.due ?? null).toBe(expected);
  });

  it("numbered-3 returns the next due date and counts one occurrence down", () => {
    const r = rec({ type: "daily", interval: 1 }, { type: "numbered", startDate: "2026-01-01", numberOfOccurrences: 3 });
    const next = nextOccurrence(r, "2026-11-28");
    expect(next?.due).toBe("2026-11-29");
    expect(next?.rec.range.numberOfOccurrences).toBe(2);
    expect(r.range.numberOfOccurrences).toBe(3);
  });

  it("relativeYearly takes the month, index and weekday", () => {
    const r = rec({ type: "relativeYearly", interval: 1, month: 11, index: "fourth", daysOfWeek: ["thursday"] });
    expect(nextOccurrence(r, "2026-11-26")?.due).toBe("2027-11-25");
  });
});
