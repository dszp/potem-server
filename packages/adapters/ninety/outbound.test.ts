import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// The only Ninety client that can send a write is asked for in outbound.ts
// (plan Task 17, ruling I15). Every host factory passes allowWrites through
// from its caller; none sets it. This scans the source tree, tests left out.
const root = new URL("../../../", import.meta.url).pathname;
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".wrangler", ".superpowers", "coverage"]);
// Every spelling of "allowWrites on": a key (bare or quoted) or an assignment, set to true or !0.
const WRITE_CLIENT = /["']?allowWrites["']?\s*[:=]\s*(?:true|!0)\b/g;

function sources(d: string): string[] {
  return readdirSync(d, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return SKIP_DIRS.has(e.name) ? [] : sources(join(d, e.name));
    const p = join(d, e.name);
    if (!/\.(ts|tsx|js|mjs|cjs)$/.test(p) || /\.test\.tsx?$|\.test-support\.ts$|\.d\.ts$/.test(p)) return [];
    return [p];
  });
}

const SETTINGS_WRITE = /\bputSettings\(/g;
// Settings are saved through lifecycle.ts saveSettings, which starts a new
// writes generation; only the stores implement putSettings. Each host's store
// is named here, so a new file that calls it fails this test instead of
// matching a pattern. Both hosts' stores extend sql-store.ts, which holds the
// only SQL; a host store that writes settings itself has to be named here.
const SETTINGS_WRITERS = [
  "packages/adapters/ninety/lifecycle.ts",
  "packages/adapters/ninety/memory-store.ts",
  "packages/adapters/ninety/ports.ts",
  "packages/adapters/ninety/store-contract.ts",
  "packages/adapters/ninety/sql-store.ts",
];

function filesMatching(re: RegExp): string[] {
  const hits: string[] = [];
  for (const dir of ["packages", "workers", "scripts"]) {
    for (const f of sources(join(root, dir))) {
      const n = readFileSync(f, "utf8").match(re)?.length ?? 0;
      for (let i = 0; i < n; i++) hits.push(relative(root, f));
    }
  }
  return hits;
}

describe("settings", () => {
  it("are written only by saveSettings and the stores", () => {
    const outside = [...new Set(filesMatching(SETTINGS_WRITE))].filter((f) => !SETTINGS_WRITERS.includes(f));
    expect(outside).toEqual([]);
  });
});

describe("the writing-client scan", () => {
  it("catches each spelling", () => {
    for (const src of ["allowWrites: true", '"allowWrites": true', "'allowWrites': true", "allowWrites = true", "allowWrites: !0", "allowWrites:true"]) {
      expect(src.match(WRITE_CLIENT), src).toHaveLength(1);
    }
  });
  it("leaves a pass-through alone", () => {
    for (const src of ["allowWrites: o?.allowWrites === true", "allowWrites: false", "allowWrites?: boolean"]) {
      expect(src.match(WRITE_CLIENT), src).toBeNull();
    }
  });
});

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
