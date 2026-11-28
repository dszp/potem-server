import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getTheme, setTheme, watchSystem, type ThemeRoot, type ThemeStorage } from "./theme.ts";

function fakeStorage(initial: Record<string, string> = {}): ThemeStorage & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (k) => data[k] ?? null,
    setItem: (k, v) => void (data[k] = v),
    removeItem: (k) => void delete data[k],
  };
}
const throwing: ThemeStorage = {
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
const fakeRoot = (): ThemeRoot => ({ dataset: {} });

describe("theme", () => {
  it("setTheme('dark') stores the key and sets the attribute", () => {
    const storage = fakeStorage();
    const root = fakeRoot();
    setTheme("dark", { storage, root });
    expect(storage.data["potem.theme"]).toBe("dark");
    expect(root.dataset.theme).toBe("dark");
    expect(getTheme({ storage })).toBe("dark");
  });

  it("setTheme('light') stores light", () => {
    const storage = fakeStorage();
    const root = fakeRoot();
    setTheme("light", { storage, root });
    expect(storage.data["potem.theme"]).toBe("light");
    expect(root.dataset.theme).toBe("light");
  });

  it("setTheme('system') removes the key and the attribute", () => {
    const storage = fakeStorage({ "potem.theme": "dark" });
    const root: ThemeRoot = { dataset: { theme: "dark" } };
    setTheme("system", { storage, root });
    expect("potem.theme" in storage.data).toBe(false);
    expect("theme" in root.dataset).toBe(false);
    expect(getTheme({ storage })).toBe("system");
  });

  it("reads a stored garbage value as system", () => {
    expect(getTheme({ storage: fakeStorage({ "potem.theme": "purple" }) })).toBe("system");
  });

  it("reads system when storage is null or throws, and still sets the attribute", () => {
    expect(getTheme({ storage: null })).toBe("system");
    expect(getTheme({ storage: throwing })).toBe("system");
    const root = fakeRoot();
    expect(() => setTheme("dark", { storage: throwing, root })).not.toThrow();
    expect(root.dataset.theme).toBe("dark");
  });

  it("watchSystem reports changes of prefers-color-scheme and stops on unsubscribe", () => {
    let handler: ((e: { matches: boolean }) => void) | null = null;
    const queries: string[] = [];
    const matchMedia = (q: string) => {
      queries.push(q);
      return {
        addEventListener: (_: "change", h: (e: { matches: boolean }) => void) => void (handler = h),
        removeEventListener: (_: "change", h: (e: { matches: boolean }) => void) => {
          if (handler === h) handler = null;
        },
      };
    };
    const seen: boolean[] = [];
    const stop = watchSystem((dark) => seen.push(dark), matchMedia);
    expect(queries).toEqual(["(prefers-color-scheme: dark)"]);
    handler!({ matches: true });
    handler!({ matches: false });
    expect(seen).toEqual([true, false]);
    stop();
    expect(handler).toBeNull();
  });
});

describe("public/theme.js boot script", () => {
  const src = readFileSync(new URL("../../public/theme.js", import.meta.url), "utf8");
  const run = (localStorage: unknown) => {
    const documentElement = { dataset: {} as Record<string, string> };
    new Function("document", "localStorage", src)({ documentElement }, localStorage);
    return documentElement.dataset;
  };

  it("sets data-theme from a stored dark or light", () => {
    expect(run({ getItem: () => "dark" }).theme).toBe("dark");
    expect(run({ getItem: () => "light" }).theme).toBe("light");
  });

  it("sets nothing for an absent or garbage value", () => {
    expect(run({ getItem: () => null }).theme).toBeUndefined();
    expect(run({ getItem: () => "purple" }).theme).toBeUndefined();
  });

  it("does not throw or set anything when localStorage throws", () => {
    const ls = {
      getItem: () => {
        throw new Error("blocked");
      },
    };
    expect(run(ls).theme).toBeUndefined();
  });

  it("is a classic script, not a module", () => {
    expect(src).not.toMatch(/^\s*(import|export)\b/m);
  });
});

describe("styles.css dark tokens", () => {
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
  // The body of the rule whose selector line is `selector {`: up to the first
  // closing brace (the token rules hold no nested braces).
  const block = (selector: string): string => {
    const start = css.indexOf(selector + " {");
    expect(start, selector).toBeGreaterThan(-1);
    const open = css.indexOf("{", start);
    return css.slice(open + 1, css.indexOf("}", open));
  };
  const decls = (body: string) => body.split(/;\s*\n/).map((s) => s.trim()).filter((s) => s.startsWith("--") || s.startsWith("color-scheme")).sort();

  it("the attribute rule and the system-dark rule carry the same declarations", () => {
    const explicit = decls(block(':root[data-theme="dark"]'));
    const system = decls(block(':root:not([data-theme="light"])'));
    expect(explicit.length).toBeGreaterThan(20);
    expect(explicit).toEqual(system);
    expect(explicit).toContain("color-scheme: dark");
  });

  it("pins color-scheme for an explicit light choice", () => {
    expect(css).toMatch(/:root\[data-theme="light"\]\s*\{\s*color-scheme:\s*light;?\s*\}/);
  });
});
