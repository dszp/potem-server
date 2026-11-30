import { describe, expect, it, vi } from "vitest";
import type { Prefs } from "./host.ts";
import { FORMAT_MARKDOWN_PREF, noteFormat } from "./note-format.ts";

function memoryPrefs(initial: Record<string, string> = {}): Prefs & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

describe("noteFormat", () => {
  it("is on when the pref is absent", () => {
    expect(noteFormat(memoryPrefs()).get()).toBe(true);
  });

  it("is off when the pref is 0, and on for any other value", () => {
    expect(noteFormat(memoryPrefs({ [FORMAT_MARKDOWN_PREF]: "0" })).get()).toBe(false);
    expect(noteFormat(memoryPrefs({ [FORMAT_MARKDOWN_PREF]: "x" })).get()).toBe(true);
  });

  it("writes 0 when turned off and removes the pref when turned on", () => {
    const prefs = memoryPrefs();
    const f = noteFormat(prefs);
    f.set(false);
    expect(f.get()).toBe(false);
    expect(prefs.data.get(FORMAT_MARKDOWN_PREF)).toBe("0");
    f.set(true);
    expect(f.get()).toBe(true);
    expect(prefs.data.has(FORMAT_MARKDOWN_PREF)).toBe(false);
  });

  it("tells subscribers, until they unsubscribe", () => {
    const f = noteFormat(memoryPrefs());
    const l = vi.fn();
    const off = f.subscribe(l);
    f.set(false);
    off();
    f.set(true);
    expect(l).toHaveBeenCalledTimes(1);
  });

  it("works for the page without prefs, or when they throw", () => {
    const none = noteFormat(null);
    none.set(false);
    expect(none.get()).toBe(false);
    const throwing: Prefs = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    const f = noteFormat(throwing);
    expect(f.get()).toBe(true);
    f.set(false);
    expect(f.get()).toBe(false);
  });
});
