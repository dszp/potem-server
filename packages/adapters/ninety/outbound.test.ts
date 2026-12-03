import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// The only Ninety client that can send a write is asked for in outbound.ts
// (plan Task 17, ruling I15). Every host factory passes allowWrites through
// from its caller; none sets it. This scans the source tree, tests left out.
const root = new URL("../../../", import.meta.url).pathname;
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".wrangler", ".superpowers", "coverage"]);
const WRITE_CLIENT = /allowWrites\s*:\s*true/g;

function sources(d: string): string[] {
  return readdirSync(d, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return SKIP_DIRS.has(e.name) ? [] : sources(join(d, e.name));
    const p = join(d, e.name);
    if (!/\.(ts|tsx|js|mjs|cjs)$/.test(p) || /\.test\.tsx?$|\.test-support\.ts$|\.d\.ts$/.test(p)) return [];
    return [p];
  });
}

describe("the writing Ninety client", () => {
  it("is asked for in exactly one place: outbound.ts", () => {
    const hits: string[] = [];
    for (const dir of ["packages", "workers", "scripts"]) {
      for (const f of sources(join(root, dir))) {
        const n = readFileSync(f, "utf8").match(WRITE_CLIENT)?.length ?? 0;
        for (let i = 0; i < n; i++) hits.push(relative(root, f));
      }
    }
    expect(hits).toEqual(["packages/adapters/ninety/outbound.ts"]);
  });
});
