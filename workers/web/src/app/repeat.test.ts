import { afterEach, describe, expect, it } from "vitest";
import { PRESETS, type RepeatRule, formValid, presetRule, recurrenceFor, ruleOf, weekdayOf } from "./repeat.ts";

// 2026-11-25 is a Wednesday. The literals are what Apple's
// RepeatPreset.recurrence(due:) produces for that date.
const DUE = "2026-11-25";
const range = { type: "noEnd", startDate: DUE };

describe("recurrenceFor, presets (the Apple app's JSON)", () => {
  const cases: Array<[string, unknown]> = [
    ["Daily", { pattern: { interval: 1, firstDayOfWeek: "sunday", type: "daily" }, range }],
    [
      "Weekdays",
      {
        pattern: {
          interval: 1, firstDayOfWeek: "sunday", type: "weekly",
          daysOfWeek: ["monday", "tuesday", "wednesday", "thursday", "friday"],
        },
        range,
      },
    ],
    [
      "Weekly",
      { pattern: { interval: 1, firstDayOfWeek: "sunday", type: "weekly", daysOfWeek: ["wednesday"] }, range },
    ],
    ["Monthly", { pattern: { interval: 1, firstDayOfWeek: "sunday", type: "absoluteMonthly", dayOfMonth: 25 }, range }],
    [
      "Yearly",
      { pattern: { interval: 1, firstDayOfWeek: "sunday", type: "absoluteYearly", dayOfMonth: 25, month: 11 }, range },
    ],
  ];
  it("lists the five presets in order", () => {
    expect(PRESETS.map((p) => p.title)).toEqual(cases.map((c) => c[0]));
  });
  for (const [title, expected] of cases) {
    it(`${title} for ${DUE}`, () => {
      const p = PRESETS.find((x) => x.title === title)!;
      expect(recurrenceFor(presetRule(p, DUE), DUE)).toEqual(expected);
    });
  }
  describe("in a zone far from UTC", () => {
    const tz = process.env.TZ;
    afterEach(() => {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    });
    for (const zone of ["Pacific/Kiritimati", "America/Adak"]) {
      it(`weekday of a date string in ${zone}`, () => {
        process.env.TZ = zone;
        // Local-time parsing would shift these across a day boundary.
        expect(weekdayOf("2026-11-29")).toBe("sunday");
        expect(weekdayOf("2026-11-25")).toBe("wednesday");
        expect(weekdayOf("2026-01-01")).toBe("thursday");
      });
    }
  });
  it("derives the weekday from the date string", () => {
    // 2026-11-29 is a Sunday; 2026-01-01 a Thursday.
    expect(presetRule(PRESETS[2]!, "2026-11-29").weekdays).toEqual(["sunday"]);
    expect(presetRule(PRESETS[2]!, "2026-01-01").weekdays).toEqual(["thursday"]);
  });
});

describe("recurrenceFor, custom rules", () => {
  it("every 3 days is daily with interval 3", () => {
    expect(recurrenceFor({ every: 3, unit: "day" }, DUE)).toEqual({
      pattern: { interval: 3, firstDayOfWeek: "sunday", type: "daily" },
      range,
    });
  });
  it("weeks without days use the due date's weekday", () => {
    expect(recurrenceFor({ every: 2, unit: "week" }, DUE)).toEqual({
      pattern: { interval: 2, firstDayOfWeek: "sunday", type: "weekly", daysOfWeek: ["wednesday"] },
      range,
    });
  });
  it("months and years take the day and month from the due date", () => {
    expect(recurrenceFor({ every: 2, unit: "month" }, "2026-02-03")).toEqual({
      pattern: { interval: 2, firstDayOfWeek: "sunday", type: "absoluteMonthly", dayOfMonth: 3 },
      range: { type: "noEnd", startDate: "2026-02-03" },
    });
    expect(recurrenceFor({ every: 4, unit: "year" }, "2026-02-03")).toEqual({
      pattern: { interval: 4, firstDayOfWeek: "sunday", type: "absoluteYearly", dayOfMonth: 3, month: 2 },
      range: { type: "noEnd", startDate: "2026-02-03" },
    });
  });
  it("sorts chosen weekdays Sunday first", () => {
    const r = recurrenceFor({ every: 3, unit: "week", weekdays: ["thursday", "monday"] }, DUE) as {
      pattern: { daysOfWeek: string[] };
    };
    expect(r.pattern.daysOfWeek).toEqual(["monday", "thursday"]);
  });
});

describe("ruleOf", () => {
  const rules: RepeatRule[] = [
    ...PRESETS.map((p) => presetRule(p, DUE)),
    { every: 3, unit: "week", weekdays: ["monday", "thursday"] },
    { every: 5, unit: "day" },
    { every: 2, unit: "month" },
    { every: 2, unit: "year" },
  ];
  for (const r of rules) {
    it(`round-trips ${JSON.stringify(r)}`, () => {
      const back = ruleOf(recurrenceFor(r, DUE));
      expect(back).toEqual(r);
    });
  }
  it("is null for a firstDayOfWeek other than sunday", () => {
    expect(ruleOf({ pattern: { interval: 1, firstDayOfWeek: "monday", type: "daily" }, range })).toBeNull();
    expect(ruleOf({ pattern: { interval: 1, type: "daily" }, range })).toBeNull();
  });
  it("is null for anything it can't round-trip", () => {
    const p = { interval: 1, firstDayOfWeek: "sunday" };
    expect(ruleOf(null)).toBeNull();
    expect(ruleOf({ pattern: { ...p, type: "relativeMonthly", daysOfWeek: ["friday"], index: "first" }, range })).toBeNull();
    expect(ruleOf({ pattern: { ...p, type: "relativeYearly", month: 3 }, range })).toBeNull();
    expect(ruleOf({ pattern: { ...p, type: "daily" }, range: { type: "endDate", startDate: DUE, endDate: "2027-01-01" } })).toBeNull();
    expect(ruleOf({ pattern: { ...p, type: "daily" }, range: { type: "numbered", startDate: DUE, numberOfOccurrences: 4 } })).toBeNull();
    expect(ruleOf({ pattern: { ...p, type: "weekly" }, range })).toBeNull();
    expect(ruleOf({ pattern: { ...p, interval: 0, type: "daily" }, range })).toBeNull();
  });
});

describe("formValid", () => {
  it("takes an integer from 1 to 999", () => {
    for (const ok of ["1", "7", "999"]) expect(formValid(ok, "day", []), ok).toBe(true);
    for (const bad of ["", "0", "1000", "-1", "1.5", "1e2", "abc", " 2"]) expect(formValid(bad, "day", []), bad).toBe(false);
  });
  it("needs a day for weeks only", () => {
    expect(formValid("1", "week", [])).toBe(false);
    expect(formValid("1", "week", ["monday"])).toBe(true);
    expect(formValid("1", "month", [])).toBe(true);
  });
});
