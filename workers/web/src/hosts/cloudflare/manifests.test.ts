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
});
