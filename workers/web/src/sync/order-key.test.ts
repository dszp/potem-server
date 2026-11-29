import { describe, expect, it } from "vitest";
import { compareKeysDesc, insertionIndex, instantKey, orderBetween, orderedSteps } from "./order-key";

const NOW = new Date("2026-01-01T00:00:00Z");

// Both readings must agree: the views sort `order` as text (SYNC-API 4.10),
// steps and sidebar keys as instants.
function between(k: string, above: string, below: string) {
  expect(k > below && k < above, `${k} as text between ${below} and ${above}`).toBe(true);
  expect(instantKey(k)! > instantKey(below)! && instantKey(k)! < instantKey(above)!, `${k} as instant`).toBe(true);
}

describe("orderBetween (the Apple app's OrderKey.between)", () => {
  // OrderKeyTests.midpointUsesTheServersFormat
  it("takes the midpoint, in the server's seven-digit format", () => {
    const k = orderBetween("2026-05-19T16:43:00.0000000Z", "2026-05-19T16:42:59.6090000Z", NOW);
    expect(k).toBe("2026-05-19T16:42:59.8045000Z");
    between(k, "2026-05-19T16:43:00.0000000Z", "2026-05-19T16:42:59.6090000Z");
  });

  // OrderKeyTests.endsStepOneSecondOut
  it("steps one second out at the ends", () => {
    expect(orderBetween("2026-05-19T16:43:00.0000000Z", null, NOW)).toBe("2026-05-19T16:42:59.0000000Z");
    expect(orderBetween(null, "2026-05-19T16:43:00.0000000Z", NOW)).toBe("2026-05-19T16:43:01.0000000Z");
  });

  it("above the top is now when now is later than the top plus a second", () => {
    const now = new Date("2026-06-01T08:00:00.123Z");
    expect(orderBetween(null, "2026-05-19T16:43:00.0000000Z", now)).toBe("2026-06-01T08:00:00.1230000Z");
  });

  it("with no neighbours is now", () => {
    expect(orderBetween(null, null, new Date("2026-06-01T08:00:00.5Z"))).toBe("2026-06-01T08:00:00.5000000Z");
  });

  it("between(a, b) sorts strictly between a and b, as text and as instants", () => {
    const pairs: [string, string][] = [
      ["2026-05-19T16:43:00.0000000Z", "2026-05-19T16:42:59.6090000Z"],
      ["2026-05-19T16:42:59.6090000Z", "2026-05-19T16:42:59.6090002Z"],
      ["2026-11-25T00:00:00.000Z", "2026-11-20T00:00:00.000Z"],
      ["2026-11-25T10:00:00Z", "2026-11-25T09:00:00Z"],
      ["2027-01-01T00:00:00.0000000Z", "2026-12-31T23:59:59.9999998Z"],
    ];
    for (const [a, b] of pairs) {
      const [hi, lo] = a > b ? [a, b] : [b, a];
      between(orderBetween(hi, lo, NOW), hi, lo);
    }
  });

  it("between(a, null) is below a, between(null, b) is above b", () => {
    const a = "2026-05-19T16:43:00.0000000Z";
    const below = orderBetween(a, null, NOW);
    expect(below < a && instantKey(below)! < instantKey(a)!).toBe(true);
    const above = orderBetween(null, a, NOW);
    expect(above > a && instantKey(above)! > instantKey(a)!).toBe(true);
  });

  it("reads keys with no fraction, three digits and seven digits", () => {
    expect(instantKey("2026-05-19T16:42:59Z")).toBe(instantKey("2026-05-19T16:42:59.0000000Z"));
    expect(instantKey("2026-05-19T16:42:59.609Z")).toBe(instantKey("2026-05-19T16:42:59.6090000Z"));
    expect(orderBetween("2026-05-19T16:43:00Z", "2026-05-19T16:42:59.609Z", NOW)).toBe("2026-05-19T16:42:59.8045000Z");
    expect(instantKey("2026-05-19T16:42:59.6090000Z")! - instantKey("2026-05-19T16:42:59Z")!).toBe(6_090_000n);
  });

  it("treats an unreadable key as missing", () => {
    expect(instantKey("not a date")).toBeNull();
    expect(orderBetween("not a date", null, NOW)).toBe("2026-01-01T00:00:00.0000000Z");
  });

  it("formats an instant before 1970 with a positive fraction", () => {
    expect(orderBetween("1970-01-01T00:00:00.5Z", null, NOW)).toBe("1969-12-31T23:59:59.5000000Z");
  });
});

describe("compareKeysDesc", () => {
  it("puts the later key first and a missing or unreadable one last", () => {
    const keys = [null, "2026-05-19T16:42:59Z", "bad", "2026-05-19T16:42:59.5Z", "2026-05-19T16:43:00.0000000Z"];
    expect([...keys].sort(compareKeysDesc).slice(0, 3)).toEqual([
      "2026-05-19T16:43:00.0000000Z", "2026-05-19T16:42:59.5Z", "2026-05-19T16:42:59Z",
    ]);
  });
});

describe("insertionIndex", () => {
  const shown = [{ id: "a" }, { id: "b" }, { id: "c" }];
  it("places at the ends and beside a neighbour", () => {
    expect(insertionIndex(shown, { top: true })).toBe(0);
    expect(insertionIndex(shown, { bottom: true })).toBe(3);
    expect(insertionIndex(shown, { after: "b" })).toBe(2);
    expect(insertionIndex(shown, { before: "b" })).toBe(1);
  });
  it("is null for a missing neighbour or no position", () => {
    expect(insertionIndex(shown, { after: "z" })).toBeNull();
    expect(insertionIndex(shown, undefined)).toBeNull();
  });
});

describe("orderedSteps", () => {
  it("orders steps: ordered ones latest first, then the rest by creation", () => {
    const steps = [
      { id: "s1", title: "a", checked: false, checked_at: null, created_at: "2026-11-01T00:00:00Z", order: null },
      { id: "s2", title: "b", checked: false, checked_at: null, created_at: "2026-10-01T00:00:00Z", order: null },
      { id: "s3", title: "c", checked: true, checked_at: null, created_at: "2026-12-01T00:00:00Z", order: "2026-11-20T00:00:00Z" },
      { id: "s4", title: "d", checked: false, checked_at: null, created_at: "2026-12-01T00:00:00Z", order: "2026-11-21T00:00:00.5Z" },
    ];
    expect(orderedSteps(steps).map((x) => x.id)).toEqual(["s4", "s3", "s2", "s1"]);
  });
});
