import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

// packages/adapters runs on both hosts (the adapter Worker and the Node
// process): no host runtime, no host code, and Potem's core only as types.
// Everything the adapter needs from Potem comes through its ports
// (ninety/ports.ts), which the hosts implement.
const FORBIDDEN = /^(cloudflare:|node:|@cloudflare\/|agents(\/|$))|(^|\/)hosts\//;
const CORE = /^@potem\/core(\/|$)/;
const dir = new URL(".", import.meta.url).pathname;

function sources(d: string): string[] {
  return readdirSync(d, { withFileTypes: true }).flatMap((e) => {
    const p = join(d, e.name);
    if (e.isDirectory()) return sources(p);
    // *.gen.ts are generators run by hand on Node (seal-vector.gen.ts is the
    // node:crypto second implementation of the sealing scheme), not adapter code.
    return p.endsWith(".ts") && !p.endsWith(".test.ts") && !p.endsWith(".test-support.ts") && !p.endsWith(".gen.ts") ? [p] : [];
  });
}

// Each import or export statement that names a module, with its specifier.
function statements(src: string): { text: string; spec: string }[] {
  const out: { text: string; spec: string }[] = [];
  const re = /(?:^|\n)\s*((?:import|export)\s[^"';]*?from\s*["']([^"']+)["'])|(?:^|\n)\s*(import\s*["']([^"']+)["'])|(import\(\s*["']([^"']+)["']\s*\))|(require\(\s*["']([^"']+)["']\s*\))/g;
  for (const m of src.matchAll(re)) {
    const text = m[1] ?? m[3] ?? m[5] ?? m[7];
    const spec = m[2] ?? m[4] ?? m[6] ?? m[8];
    out.push({ text: text.trim(), spec });
  }
  return out;
}

function problems(file: string, src: string): string[] {
  const bad: string[] = [];
  for (const { text, spec } of statements(src)) {
    if (FORBIDDEN.test(spec)) bad.push(spec);
    else if (CORE.test(spec) && !/^(import|export)\s+type\s/.test(text)) bad.push(`${spec} (not type-only)`);
    else if (spec.startsWith(".") && relative(dir, resolve(join(file, ".."), spec)).startsWith("..")) bad.push(`${spec} (outside packages/adapters)`);
  }
  return bad;
}

describe("packages/adapters import boundary", () => {
  it("finds source files to check", () => {
    expect(sources(dir).length).toBeGreaterThan(0);
  });

  it("catches each forbidden form (guards the checker)", () => {
    const f = join(dir, "ninety", "x.ts");
    expect(problems(f, 'import { a } from "cloudflare:workers";')).toHaveLength(1);
    expect(problems(f, 'import { createHash } from "node:crypto";')).toHaveLength(1);
    expect(problems(f, 'import { log } from "@potem/core/log";')).toHaveLength(1);
    expect(problems(f, 'export { log } from "@potem/core/log";')).toHaveLength(1);
    expect(problems(f, 'const m = await import("@potem/core/log");')).toHaveLength(1);
    expect(problems(f, 'import { x } from "../../core/log";')).toHaveLength(1);
    expect(problems(f, 'import { x } from "../../../workers/server/src/hosts/node/env";')).toHaveLength(1);
    expect(problems(f, 'import type { FeedTask } from "@potem/core/index/feed-types";')).toEqual([]);
    expect(problems(f, 'export type { FeedTask } from "@potem/core/index/feed-types";')).toEqual([]);
    expect(problems(f, 'import { sealAtRest } from "../at-rest";')).toEqual([]);
    expect(problems(f, 'import type { NinetyTodo } from "@potem/ninety/types";')).toEqual([]);
  });

  for (const file of sources(dir)) {
    it(`${file.slice(dir.length)} imports no host runtime and core only as types`, () => {
      expect(problems(file, readFileSync(file, "utf8"))).toEqual([]);
    });
  }
});
