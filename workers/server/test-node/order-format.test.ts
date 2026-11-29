// test-node/order-format.test.ts
import { describe, it, expect } from "vitest";
import { normalizeOrder } from "@potem/core/util/order-format";

// Every order value the index stores or sends has one form, so comparing them
// as text gives the same order as comparing them as instants (SYNC-API 4.10).
describe("normalizeOrder", () => {
  for (const [input, want] of [
    ["2026-11-28T23:10:17Z", "2026-11-28T23:10:17.0000000Z"],
    ["2026-11-28T23:10:36.8014458Z", "2026-11-28T23:10:36.8014458Z"],
    ["2026-11-28T23:10:36.123Z", "2026-11-28T23:10:36.1230000Z"],
    ["2026-11-28T23:10:36.123456789Z", "2026-11-28T23:10:36.1234567Z"],
    ["2026-11-28T23:10:36.5", "2026-11-28T23:10:36.5000000Z"],
    ["2026-11-28T23:10:36.5+00:00", "2026-11-28T23:10:36.5000000Z"],
    ["2026-11-28T18:10:36.25-05:00", "2026-11-28T23:10:36.2500000Z"],
    ["2026-11-29T01:10:36+02:00", "2026-11-28T23:10:36.0000000Z"],
    ["2026-11-28t23:10:17z", "2026-11-28T23:10:17.0000000Z"],
    ["0001-01-01T00:00:00Z", "0001-01-01T00:00:00.0000000Z"],
    ["2026-11-28T23:10Z", "2026-11-28T23:10:00.0000000Z"],
    ["2026-11-29T04:10:17.5+0500", "2026-11-28T23:10:17.5000000Z"],
    ["2026-11-28", "2026-11-28T00:00:00.0000000Z"],
  ] as const) {
    it(`${input} → ${want}`, () => expect(normalizeOrder(input)).toBe(want));
  }

  it("leaves a value it can't read unchanged", () => {
    for (const v of ["", "soon", "0001", "1", "2026-11-28T23:10", "2026-13-45T99:99:99Z", "9999-12-31T23:59:59-05:00"]) expect([v, normalizeOrder(v)]).toEqual([v, v]);
  });

  it("is idempotent", () => {
    for (const v of ["2026-11-28T23:10:17Z", "2026-11-28T18:10:36.25-05:00"]) {
      expect(normalizeOrder(normalizeOrder(v))).toBe(normalizeOrder(v));
    }
  });

  it("orders as text the same as by instant", () => {
    const values = [
      "2026-11-28T23:10:17Z", "2026-11-28T23:10:17.5Z", "2026-11-28T23:10:16.9999999Z",
      "2026-11-28T23:10:17.0000001Z", "2026-11-28T18:10:17.25-05:00", "2026-11-28T23:10:18Z",
    ].map(normalizeOrder);
    const byText = [...values].sort();
    // The instant to 100 ns: whole seconds from Date, the seven digits as a number.
    const ticks = (v: string) => BigInt(Date.parse(v.slice(0, 19) + "Z")) * 10_000n + BigInt(v.slice(20, 27));
    const byInstant = [...values].sort((a, b) => (ticks(a) < ticks(b) ? -1 : ticks(a) > ticks(b) ? 1 : 0));
    expect(byText).toEqual(byInstant);
  });
});
