import { describe, expect, it } from "vitest";
import { createActiveTab, stepAside } from "./active-tab.ts";

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

/**
 * One browser profile's Web Locks: a lock is held until its callback's
 * promise settles; `ifAvailable` answers null at once when it is held, and
 * any other request waits in line.
 */
function fakeLocks(): LockManager & { held: () => boolean } {
  let holder = false;
  const waiting: Array<() => void> = [];
  const next = () => {
    holder = false;
    waiting.shift()?.();
  };
  const run = <T,>(cb: (lock: Lock | null) => Promise<T>) => {
    holder = true;
    return Promise.resolve(cb({ name: "potem-active", mode: "exclusive" } as Lock)).finally(next);
  };
  const locks = {
    held: () => holder,
    request(name: string, optsOrCb: unknown, maybeCb?: unknown) {
      expect(name).toBe("potem-active");
      const opts = (typeof optsOrCb === "function" ? {} : optsOrCb) as LockOptions;
      const cb = (typeof optsOrCb === "function" ? optsOrCb : maybeCb) as (lock: Lock | null) => Promise<unknown>;
      if (opts.ifAvailable && holder) return Promise.resolve(cb(null));
      if (!holder) return run(cb);
      return new Promise((resolve, reject) => waiting.push(() => run(cb).then(resolve, reject)));
    },
    query: async () => ({}),
  };
  return locks as unknown as LockManager & { held: () => boolean };
}

/** A BroadcastChannel set that delivers at once to every other member, as the browser does to other tabs. */
function fakeBus() {
  const members = new Set<{ listeners: Set<(e: MessageEvent) => void> }>();
  const sent: unknown[] = [];
  return {
    sent,
    channel(): BroadcastChannel {
      const self = { listeners: new Set<(e: MessageEvent) => void>() };
      members.add(self);
      return {
        postMessage(data: unknown) {
          sent.push(data);
          for (const m of members) if (m !== self) for (const fn of m.listeners) fn({ data } as MessageEvent);
        },
        addEventListener: (_type: string, fn: (e: MessageEvent) => void) => void self.listeners.add(fn),
        removeEventListener: (_type: string, fn: (e: MessageEvent) => void) => void self.listeners.delete(fn),
      } as unknown as BroadcastChannel;
    },
  };
}

function twoTabs() {
  const locks = fakeLocks();
  const bus = fakeBus();
  const a = createActiveTab({ locks, channel: bus.channel() });
  const b = createActiveTab({ locks, channel: bus.channel() });
  return { locks, bus, a, b };
}

describe("createActiveTab", () => {
  it("the first tab to claim wins and the second loses, without waiting", async () => {
    const { a, b } = twoTabs();
    expect(await a.claim()).toBe(true);
    expect(await b.claim()).toBe(false);
  });

  it("takeOver asks the holder to step aside and resolves only after the holder releases", async () => {
    const { a, b, bus } = twoTabs();
    await a.claim();
    await b.claim();
    let asked = 0;
    a.onStepAside(() => (asked += 1));
    let taken = false;
    const takeOver = b.takeOver().then(() => (taken = true));
    await tick();
    expect(bus.sent).toEqual([{ type: "step_aside" }]);
    expect(asked).toBe(1);
    expect(taken).toBe(false);
    a.release();
    await takeOver;
    expect(taken).toBe(true);
  });

  it("a holder that never releases leaves takeOver pending: nothing opens by force", async () => {
    const { a, b } = twoTabs();
    await a.claim();
    let taken = false;
    void b.takeOver().then(() => (taken = true));
    for (let i = 0; i < 5; i++) await tick();
    expect(taken).toBe(false);
  });

  it("a released lock lets the next claim win", async () => {
    const { a, b } = twoTabs();
    await a.claim();
    a.release();
    await tick();
    expect(await b.claim()).toBe(true);
    expect(await a.claim()).toBe(false);
  });

  it("without Web Locks every tab is active", async () => {
    const bus = fakeBus();
    const a = createActiveTab({ locks: null, channel: bus.channel() });
    const b = createActiveTab({ locks: null, channel: bus.channel() });
    expect(await a.claim()).toBe(true);
    expect(await b.claim()).toBe(true);
  });

  it("the holder steps aside once, however many tabs ask before it releases", async () => {
    const locks = fakeLocks();
    const bus = fakeBus();
    const a = createActiveTab({ locks, channel: bus.channel() });
    const b = createActiveTab({ locks, channel: bus.channel() });
    const c = createActiveTab({ locks, channel: bus.channel() });
    await a.claim();
    let asked = 0;
    a.onStepAside(() => (asked += 1));
    void b.takeOver();
    void c.takeOver();
    void b.takeOver();
    await tick();
    expect(asked).toBe(1);
  });

  it("a request that arrives before the holder listens reaches its first listener, once", async () => {
    const { a, b } = twoTabs();
    await a.claim();
    void b.takeOver();
    await tick();
    let asked = 0;
    a.onStepAside(() => (asked += 1));
    a.onStepAside(() => (asked += 10));
    expect(asked).toBe(1);
  });

  it("a tab that doesn't hold the lock ignores step_aside", async () => {
    const { a, b } = twoTabs();
    await a.claim();
    await b.claim();
    let bAsked = 0;
    b.onStepAside(() => (bAsked += 1));
    // a holds the lock and asks anyway; b, which holds nothing, hears it.
    void a.takeOver();
    await tick();
    expect(bAsked).toBe(0);
  });

  it("onStepAside's return value stops the callback", async () => {
    const { a, b } = twoTabs();
    await a.claim();
    let asked = 0;
    const stop = a.onStepAside(() => (asked += 1));
    stop();
    void b.takeOver();
    await tick();
    expect(asked).toBe(0);
  });
});

describe("stepAside", () => {
  it("flushes, stops the page, closes storage, releases, then shows the other-tab screen, each after the last finished", async () => {
    const order: string[] = [];
    let finishFlush = () => {};
    let finishClose = () => {};
    const done = stepAside({
      flush: () => {
        order.push("flush");
        return new Promise<void>((r) => (finishFlush = r));
      },
      stop: () => void order.push("stop"),
      close: () => {
        order.push("close");
        return new Promise<void>((r) => (finishClose = r));
      },
      release: () => void order.push("release"),
      show: () => void order.push("show"),
    });
    await tick();
    expect(order).toEqual(["flush"]);
    finishFlush();
    await tick();
    expect(order).toEqual(["flush", "stop", "close"]);
    finishClose();
    await done;
    expect(order).toEqual(["flush", "stop", "close", "release", "show"]);
  });

  it("a storage close that fails still releases and shows the screen", async () => {
    const order: string[] = [];
    await stepAside({
      flush: async () => void order.push("flush"),
      stop: () => void order.push("stop"),
      close: () => Promise.reject(new Error("boom")),
      release: () => void order.push("release"),
      show: () => void order.push("show"),
      log: () => order.push("logged"),
    });
    expect(order).toEqual(["flush", "stop", "logged", "release", "show"]);
  });

  it("a stop that throws is logged, and the tab still closes, releases and shows the screen", async () => {
    const order: string[] = [];
    await stepAside({
      flush: async () => void order.push("flush"),
      stop: () => {
        throw new Error("boom");
      },
      close: async () => void order.push("close"),
      release: () => void order.push("release"),
      show: () => void order.push("show"),
      log: () => order.push("logged"),
    });
    expect(order).toEqual(["flush", "logged", "close", "release", "show"]);
  });
});
