import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MirrorStore } from "../sync/store.ts";
import { adaptersOf } from "./loader.ts";
import { adapterProblems } from "./model.ts";
import { ProblemBar } from "./views/ProblemBar.tsx";

const a = (over: Record<string, unknown> = {}) => ({ id: "ninety", name: "Ninety", state: "active", synced_fields: [], problem: null, ...over });

describe("adapter problems", () => {
  it("reads problem as a string or null", () => {
    expect(adaptersOf([a({ problem: "token_expired" })])[0]?.problem).toBe("token_expired");
    for (const p of [undefined, 3, "", null]) expect(adaptersOf([a({ problem: p })])[0]?.problem, String(p)).toBeNull();
  });

  it("names each known problem, any other as needing attention, and an error state", () => {
    const text = (over: Record<string, unknown>) => adapterProblems(adaptersOf([a(over)]))[0]?.text ?? null;
    expect(text({ problem: "token_expired" })).toBe("Ninety sync is paused: the token expired.");
    expect(text({ problem: "token_refused" })).toBe("Ninety sync is paused: Ninety refused the token.");
    expect(text({ problem: "budget_too_small" })).toBe("Ninety can't finish a sync within its limit of calls.");
    expect(text({ problem: "deletions_held" })).toBe("Ninety is holding deletions for you to confirm.");
    expect(text({ problem: "something_new" })).toBe("Ninety needs attention.");
    expect(text({ state: "error" })).toBe("Ninety sync stopped with an error.");
    expect(text({})).toBeNull();
    // An adapter that is off or being removed shows nothing, whatever it last reported.
    expect(text({ state: "off", problem: "token_expired" })).toBeNull();
    expect(text({ state: "removing", problem: "token_expired" })).toBeNull();
  });

  it("the bar lists each problem with a link to that adapter's settings, and hides on those settings", () => {
    const store = new MirrorStore();
    store.setAdapters(adaptersOf([a({ problem: "token_refused" }), a({ id: "other", name: "Other" })]));
    const html = renderToStaticMarkup(createElement(ProblemBar, { store, current: null }));
    expect(html).toContain("Ninety sync is paused: Ninety refused the token.");
    expect(html).toContain('href="/settings/adapters/ninety"');
    expect(html).not.toContain("Other");
    expect(renderToStaticMarkup(createElement(ProblemBar, { store, current: "ninety" }))).toBe("");
    expect(renderToStaticMarkup(createElement(ProblemBar, { store: new MirrorStore(), current: null }))).toBe("");
  });

  it("a change of problem notifies the adapters key", () => {
    const store = new MirrorStore();
    store.setAdapters(adaptersOf([a()]));
    const v = store.version("adapters");
    store.setAdapters(adaptersOf([a({ problem: "deletions_held" })]));
    expect(store.version("adapters")).toBeGreaterThan(v);
  });
});
