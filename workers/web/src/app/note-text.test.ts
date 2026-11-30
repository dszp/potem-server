import { describe, expect, it } from "vitest";
import fixtures from "./note-fixtures.json";
import { addingDatedLine, localDay } from "./note-text.ts";

describe("addingDatedLine", () => {
  for (const c of fixtures.datedLine) {
    it(c.name, () => {
      expect(addingDatedLine(c.note, c.today)).toEqual({ text: c.text, caret: c.caret });
    });
  }
});

describe("localDay", () => {
  it("is the browser's local date", () => {
    expect(localDay(new Date(2026, 10, 30, 23, 59))).toBe("2026-11-30");
    expect(localDay(new Date(2026, 0, 5, 0, 0))).toBe("2026-01-05");
  });
});
