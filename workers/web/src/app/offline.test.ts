import { describe, expect, it, vi } from "vitest";
import { createConnectivity, lapsedAt, parseDeadlines } from "./offline.ts";

describe("lapsedAt", () => {
  const d = { endsAt: 1000, idleEnd: 500 };
  it("lapses at the earlier deadline, and not a millisecond before", () => {
    expect(lapsedAt(d, 499)).toBe(false);
    expect(lapsedAt(d, 500)).toBe(true);
  });
  it("lapses at the absolute end when the idle end is later", () => {
    const later = { endsAt: 1000, idleEnd: 5000 };
    expect(lapsedAt(later, 999)).toBe(false);
    expect(lapsedAt(later, 1000)).toBe(true);
  });
});

describe("parseDeadlines", () => {
  it("reads what was saved and refuses anything else", () => {
    expect(parseDeadlines('{"endsAt":1,"idleEnd":2}')).toEqual({ endsAt: 1, idleEnd: 2 });
    expect(parseDeadlines(null)).toBeNull();
    expect(parseDeadlines("nope")).toBeNull();
    expect(parseDeadlines('{"endsAt":1}')).toBeNull();
    expect(parseDeadlines('{"endsAt":"1","idleEnd":2}')).toBeNull();
  });
});

describe("createConnectivity", () => {
  function setup(onLine = true) {
    const win = Object.assign(new EventTarget(), { navigator: { onLine } });
    const c = createConnectivity({ win });
    const seen = vi.fn();
    c.subscribe(seen);
    return { win, c, seen };
  }

  it("follows the browser's offline and online events", () => {
    const { win, c, seen } = setup();
    expect(c.online()).toBe(true);
    win.navigator.onLine = false;
    win.dispatchEvent(new Event("offline"));
    expect(c.online()).toBe(false);
    expect(seen).toHaveBeenCalledTimes(1);
    win.navigator.onLine = true;
    win.dispatchEvent(new Event("online"));
    expect(c.online()).toBe(true);
    expect(seen).toHaveBeenCalledTimes(2);
  });

  it("is offline after a pull that failed while the browser says online, until one succeeds", () => {
    const { c, seen } = setup();
    c.reportPull(false);
    expect(c.online()).toBe(false);
    c.reportPull(false);
    expect(seen).toHaveBeenCalledTimes(1); // no change, no call
    c.reportPull(true);
    expect(c.online()).toBe(true);
    expect(seen).toHaveBeenCalledTimes(2);
  });

  it("an online event doesn't clear a failed pull", () => {
    const { win, c } = setup();
    c.reportPull(false);
    win.dispatchEvent(new Event("online"));
    expect(c.online()).toBe(false);
  });

  it("stops calling an unsubscribed listener", () => {
    const { c, seen } = setup();
    const c2 = vi.fn();
    c.subscribe(c2)();
    c.reportPull(false);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(c2).not.toHaveBeenCalled();
  });
});
