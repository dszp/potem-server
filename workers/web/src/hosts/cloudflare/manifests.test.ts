import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The blue set is production's, the teal set development's (WEB_ICON). Each set's
// manifest must name its own colour and list the same icons, or an installed
// app shows the other deployment's colour.
const SETS = [
  { label: "blue", dir: "public", theme: "#123cdd" },
  { label: "teal", dir: "public/icons/teal", theme: "#009680" },
];

function manifest(dir: string) {
  return JSON.parse(readFileSync(new URL(`../../../${dir}/manifest.webmanifest`, import.meta.url), "utf8"));
}

describe("web app manifests", () => {
  for (const set of SETS) {
    it(`${set.label}: theme colour and a maskable icon`, () => {
      const m = manifest(set.dir);
      expect(m.theme_color).toBe(set.theme);
      expect(m.icons).toContainEqual({ src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" });
      for (const icon of m.icons) {
        expect(() => readFileSync(new URL(`../../../${set.dir}${icon.src}`, import.meta.url)), `${set.label} ${icon.src}`).not.toThrow();
      }
    });
  }

  it("the two manifests differ only in colour", () => {
    const { theme_color: _b, ...blue } = manifest("public");
    const { theme_color: _t, ...teal } = manifest("public/icons/teal");
    expect(teal).toEqual(blue);
  });

  // The Worker swaps these paths to the teal set (ICON_FILES in worker.ts); the
  // build must hash every teal file, or a change to one alone gives the service
  // worker no new bytes and installs keep the old copy offline.
  it("the build hashes every file the Worker serves from the teal set", () => {
    const source = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
    const list = (text: string, name: string) => {
      const m = new RegExp(`${name} = (?:new Set\\()?(\\[[^\\]]*\\])`).exec(text);
      if (!m) throw new Error(`${name} not found`);
      return JSON.parse(m[1].replace(/,\s*\]$/, "]")) as string[];
    };
    const swapped = list(source("src/hosts/cloudflare/worker.ts"), "ICON_FILES");
    const hashed = list(source("vite.config.ts"), "TEAL_ICON_FILES");
    expect([...hashed].sort()).toEqual(swapped.map((p) => `/icons/teal${p}`).sort());
  });
});
