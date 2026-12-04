import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

// packages/ninety is a standalone client for the Ninety.io public API: it must
// not reach into Potem code or any host runtime.
const FORBIDDEN = /^(@potem\/|cloudflare:|node:|@cloudflare\/|agents)/;
const dir = new URL(".", import.meta.url).pathname;

function sources(d: string): string[] {
  return readdirSync(d, { withFileTypes: true }).flatMap((e) => {
    const p = join(d, e.name);
    if (e.isDirectory()) return sources(p);
    return p.endsWith(".ts") && !p.endsWith(".test.ts") ? [p] : [];
  });
}

function specifiers(src: string): string[] {
  const out: string[] = [];
  const re = /(?:^|\n)\s*(?:import|export)\s[^"';]*?from\s*["']([^"']+)["']|(?:^|\n)\s*import\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|require\(\s*["']([^"']+)["']\s*\)/g;
  for (const m of src.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3] ?? m[4]);
  return out;
}

// A relative import that leaves packages/ninety reaches Potem code by path,
// which the package-name check above can't see.
function escapes(file: string, spec: string): boolean {
  if (!spec.startsWith(".")) return false;
  const target = resolve(dirname(file), spec);
  const root = resolve(dir);
  return target !== root && !target.startsWith(root + sep);
}

describe("the relative-escape check", () => {
  const f = join(dir, "client.ts");
  it("catches a path out of the package, however it is spelled", () => {
    expect(escapes(f, "../adapters/ninety/ports")).toBe(true);
    expect(escapes(f, "../core/log")).toBe(true);
    expect(escapes(f, "./../../core/log")).toBe(true);
    expect(escapes(join(dir, "sub", "x.ts"), "../../core/log")).toBe(true);
    // A sibling directory that merely shares the name's start.
    expect(escapes(f, "../ninety-extra/x")).toBe(true);
  });
  it("lets a path inside the package through", () => {
    expect(escapes(f, "./types")).toBe(false);
    expect(escapes(f, "./errors")).toBe(false);
    expect(escapes(join(dir, "sub", "x.ts"), "../types")).toBe(false);
    expect(escapes(f, "zod")).toBe(false);
  });
});

describe("packages/ninety import boundary", () => {
  it("has types.ts", () => {
    expect(existsSync(join(dir, "types.ts"))).toBe(true);
  });

  it("finds source files to check", () => {
    expect(sources(dir).length).toBeGreaterThan(0);
  });

  for (const file of existsSync(dir) ? sources(dir) : []) {
    it(`${file.slice(dir.length)} imports nothing from Potem or a host runtime`, () => {
      const bad = specifiers(readFileSync(file, "utf8")).filter((s) => FORBIDDEN.test(s));
      expect(bad).toEqual([]);
    });
    it(`${file.slice(dir.length)} imports nothing by a path outside the package`, () => {
      const out = specifiers(readFileSync(file, "utf8")).filter((spec) => escapes(file, spec));
      expect(out).toEqual([]);
    });
  }
});
