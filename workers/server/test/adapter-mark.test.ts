import { describe, it, expect } from "vitest";
import { parseMark, formatMark, isReservedExternalId } from "@potem/core/adapters/mark";
import { parseAdapters } from "@potem/core/adapters/registry";

const adapters = parseAdapters(
  JSON.stringify([{ id: "ninety", name: "Ninety", icon: "n", link_pattern: "^https://app\\.example\\.com/" }]),
);

describe("mark grammar", () => {
  it("parses ninety:<24hex>", () => {
    expect(parseMark("ninety:aaaaaaaaaaaaaaaaaaaaaaa1")).toEqual({
      adapter: "ninety",
      external_id: "aaaaaaaaaaaaaaaaaaaaaaa1",
    });
  });

  it("ignores a UUID sid, an empty value and null", () => {
    expect(parseMark("123e4567-e89b-12d3-a456-426614174000")).toBeNull();
    expect(parseMark("")).toBeNull();
    expect(parseMark(null)).toBeNull();
    expect(parseMark("ninety:")).toBeNull();
    expect(parseMark("Ninety:abc")).toBeNull();
    expect(parseMark("ninety:" + "a".repeat(201))).toBeNull();
  });

  it("formatMark round-trips", () => {
    const mark = formatMark("ninety", "aaaaaaaaaaaaaaaaaaaaaaa1");
    expect(mark).toBe("ninety:aaaaaaaaaaaaaaaaaaaaaaa1");
    expect(parseMark(mark)).toEqual({ adapter: "ninety", external_id: "aaaaaaaaaaaaaaaaaaaaaaa1" });
  });

  it("isReservedExternalId only for configured ids", () => {
    expect(isReservedExternalId("ninety:aaaaaaaaaaaaaaaaaaaaaaa1", adapters)).toBe(true);
    expect(isReservedExternalId("other:abc", adapters)).toBe(false);
    expect(isReservedExternalId("ninety:abc", [])).toBe(false);
    expect(isReservedExternalId("123e4567-e89b-12d3-a456-426614174000", adapters)).toBe(false);
    expect(isReservedExternalId("", adapters)).toBe(false);
    // look-alikes by case or leading whitespace
    expect(isReservedExternalId("Ninety:abc", adapters)).toBe(true);
    expect(isReservedExternalId("NINETY:abc", adapters)).toBe(true);
    expect(isReservedExternalId("  ninety:abc", adapters)).toBe(true);
    // a longer id sharing the start is not the prefix
    expect(isReservedExternalId("ninety2:abc", adapters)).toBe(false);
  });
});
