import { describe, expect, it, vi } from "vitest";
import { NO_UPDATES, createUpdates, registerServiceWorker } from "./sw-register.ts";

type Handler = () => void;

function fakeWorker(state = "installed") {
  const handlers = new Map<string, Handler>();
  const posted: unknown[] = [];
  return {
    state,
    posted,
    postMessage: (m: unknown) => void posted.push(m),
    addEventListener: (t: string, h: Handler) => void handlers.set(t, h),
    fire: (t: string) => handlers.get(t)?.(),
  };
}

function fakeNav(opts: { controller?: boolean; waiting?: ReturnType<typeof fakeWorker> | null; reject?: boolean } = {}) {
  const regHandlers = new Map<string, Handler>();
  const swHandlers = new Map<string, Handler>();
  const registration = {
    waiting: opts.waiting ?? null,
    installing: null as ReturnType<typeof fakeWorker> | null,
    addEventListener: (t: string, h: Handler) => void regHandlers.set(t, h),
  };
  const registered: string[] = [];
  const nav = {
    serviceWorker: {
      controller: opts.controller === false ? null : {},
      register: async (url: string) => {
        registered.push(url);
        if (opts.reject) throw new Error("refused");
        return registration;
      },
      addEventListener: (t: string, h: Handler) => void swHandlers.set(t, h),
    },
  };
  return {
    nav: nav as unknown as Navigator,
    registration,
    registered,
    updateFound: (w: ReturnType<typeof fakeWorker>) => {
      registration.installing = w;
      regHandlers.get("updatefound")?.();
    },
    controllerChange: () => swHandlers.get("controllerchange")?.(),
  };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("registerServiceWorker", () => {
  it("registers /sw.js", async () => {
    const t = fakeNav();
    registerServiceWorker(t.nav, () => {});
    await settle();
    expect(t.registered).toEqual(["/sw.js"]);
  });

  it("does nothing, without throwing, when the browser has no service workers", () => {
    const onUpdate = vi.fn();
    expect(() => registerServiceWorker({} as Navigator, onUpdate)).not.toThrow();
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("swallows a refused registration", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const onUpdate = vi.fn();
    registerServiceWorker(fakeNav({ reject: true }).nav, onUpdate);
    await settle();
    expect(onUpdate).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("reports a worker already waiting when the page loads", async () => {
    const waiting = fakeWorker();
    const onUpdate = vi.fn();
    registerServiceWorker(fakeNav({ waiting }).nav, onUpdate);
    await settle();
    expect(onUpdate).toHaveBeenCalledWith(waiting);
  });

  it("reports a new worker once it has installed, when an older one controls the page", async () => {
    const t = fakeNav();
    const onUpdate = vi.fn();
    registerServiceWorker(t.nav, onUpdate);
    await settle();
    const w = fakeWorker("installing");
    t.updateFound(w);
    expect(onUpdate).not.toHaveBeenCalled();
    w.state = "installed";
    w.fire("statechange");
    expect(onUpdate).toHaveBeenCalledWith(w);
  });

  it("does not report the very first install: nothing is being replaced", async () => {
    const t = fakeNav({ controller: false });
    const onUpdate = vi.fn();
    registerServiceWorker(t.nav, onUpdate);
    await settle();
    const w = fakeWorker("installing");
    t.updateFound(w);
    w.state = "installed";
    w.fire("statechange");
    expect(onUpdate).not.toHaveBeenCalled();
  });
});

describe("createUpdates", () => {
  it("is not ready until a worker waits, and tells subscribers when one does", async () => {
    const t = fakeNav();
    const updates = createUpdates(t.nav, () => {});
    const seen = vi.fn();
    updates.subscribe(seen);
    await settle();
    expect(updates.ready()).toBe(false);
    const w = fakeWorker("installing");
    t.updateFound(w);
    w.state = "installed";
    w.fire("statechange");
    expect(updates.ready()).toBe(true);
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("apply posts skip_waiting to the waiting worker and reloads when it takes control", async () => {
    const waiting = fakeWorker();
    const t = fakeNav({ waiting });
    const reload = vi.fn();
    const updates = createUpdates(t.nav, reload);
    await settle();
    updates.apply();
    expect(waiting.posted).toEqual([{ type: "skip_waiting" }]);
    expect(reload).not.toHaveBeenCalled();
    t.controllerChange();
    expect(reload).toHaveBeenCalledTimes(1);
    t.controllerChange();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does not reload on a controller change the person didn't ask for", async () => {
    const t = fakeNav();
    const reload = vi.fn();
    createUpdates(t.nav, reload);
    await settle();
    t.controllerChange();
    expect(reload).not.toHaveBeenCalled();
  });

  it("reloads at once on a second press when the new worker already controls the page", async () => {
    const waiting = fakeWorker();
    const t = fakeNav({ waiting });
    const reload = vi.fn();
    const updates = createUpdates(t.nav, reload);
    await settle();
    updates.apply();
    waiting.state = "activated";
    t.controllerChange();
    expect(reload).toHaveBeenCalledTimes(1);
    // The leave prompt was cancelled; no further controller change will come.
    updates.apply();
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("reloads at once when the waiting worker is already the controller", async () => {
    const waiting = fakeWorker();
    const t = fakeNav({ waiting });
    (t.nav.serviceWorker as any).controller = waiting;
    const reload = vi.fn();
    const updates = createUpdates(t.nav, reload);
    await settle();
    updates.apply();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(waiting.posted).toEqual([]);
  });

  it("apply with nothing waiting does nothing", async () => {
    const t = fakeNav();
    const reload = vi.fn();
    const updates = createUpdates(t.nav, reload);
    await settle();
    updates.apply();
    t.controllerChange();
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("NO_UPDATES", () => {
  it("is never ready", () => {
    expect(NO_UPDATES.ready()).toBe(false);
  });
});
