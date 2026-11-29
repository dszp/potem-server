import { describe, expect, it, vi } from "vitest";
import { createConnectivity, lapsedAt, networkUp, parseDeadlines } from "./offline.ts";

describe("lapsedAt", () => {
  const d = { endsAt: 1000, idleEnd: 500, idleMs: 100 };
  it("lapses at the earlier deadline, and not a millisecond before", () => {
    expect(lapsedAt(d, 499)).toBe(false);
    expect(lapsedAt(d, 500)).toBe(true);
  });
  it("lapses at the absolute end when the idle end is later", () => {
    const later = { endsAt: 1000, idleEnd: 5000, idleMs: 100 };
    expect(lapsedAt(later, 999)).toBe(false);
    expect(lapsedAt(later, 1000)).toBe(true);
  });
});

describe("parseDeadlines", () => {
  it("reads what was saved and refuses anything else", () => {
    expect(parseDeadlines('{"endsAt":1,"idleEnd":2,"idleMs":3}')).toEqual({ endsAt: 1, idleEnd: 2, idleMs: 3 });
    expect(parseDeadlines(null)).toBeNull();
    expect(parseDeadlines("nope")).toBeNull();
    expect(parseDeadlines('{"endsAt":1}')).toBeNull();
    expect(parseDeadlines('{"endsAt":1,"idleEnd":2}')).toBeNull(); // no idle limit to recompute from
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
    expect(c.state()).toBe("online");
    win.navigator.onLine = false;
    win.dispatchEvent(new Event("offline"));
    expect(c.state()).toBe("offline");
    expect(seen).toHaveBeenCalledTimes(1);
    win.navigator.onLine = true;
    win.dispatchEvent(new Event("online"));
    expect(c.state()).toBe("online");
    expect(seen).toHaveBeenCalledTimes(2);
  });

  it("is offline after a pull that never reached the server, and server after one it refused, until one succeeds", () => {
    const { c, seen } = setup();
    c.reportPull("network");
    expect(c.state()).toBe("offline");
    c.reportPull("network");
    expect(seen).toHaveBeenCalledTimes(1); // no change, no call
    c.reportPull("server");
    expect(c.state()).toBe("server");
    c.reportPull("ok");
    expect(c.state()).toBe("online");
    expect(seen).toHaveBeenCalledTimes(3);
  });

  it("the browser being offline wins over a server answer", () => {
    const { win, c } = setup();
    c.reportPull("server");
    win.navigator.onLine = false;
    win.dispatchEvent(new Event("offline"));
    expect(c.state()).toBe("offline");
  });

  it("an online event doesn't clear a failed pull", () => {
    const { win, c } = setup();
    c.reportPull("network");
    win.dispatchEvent(new Event("online"));
    expect(c.state()).toBe("offline");
  });

  it("stops calling an unsubscribed listener", () => {
    const { c, seen } = setup();
    const c2 = vi.fn();
    c.subscribe(c2)();
    c.reportPull("network");
    expect(seen).toHaveBeenCalledTimes(1);
    expect(c2).not.toHaveBeenCalled();
  });
});

describe("networkUp", () => {
  it("is false only for offline: a server that isn't answering still takes uploads and downloads to retry", () => {
    expect(networkUp("online")).toBe(true);
    expect(networkUp("server")).toBe(true);
    expect(networkUp("offline")).toBe(false);
  });
});
