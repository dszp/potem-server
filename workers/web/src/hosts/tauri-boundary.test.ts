/// <reference types="vite/client" />
import ts from "typescript";
import { describe, expect, it } from "vitest";

// A desktop host will live in src/hosts/tauri. Tauri's API is known only there,
// and the app and the engine reach it through Host (src/app/host.ts), never by
// import. The folder may not exist yet; these rules hold either way.
const SRC = "workers/web/src";
const TAURI_DIR = `${SRC}/hosts/tauri`;
const FORBIDDEN_IN_TAURI = [`${SRC}/bff`, `${SRC}/hosts/cloudflare`];

/** A module path without its file extension: "./a", "./a.ts" and "./a.js" name one module. */
const withoutExtension = (path: string) => path.replace(/\.(tsx?|jsx?|mjs)$/, "");

const inDir = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);

const files = import.meta.glob(["../**/*.{ts,tsx}"], {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

/** Every file under src, keyed by its repository path. */
const sources = Object.entries(files).map(([key, src]) => ({
  path: new URL(key, `file:///${SRC}/hosts/`).pathname.slice(1),
  src,
}));

/** Every module specifier the file names; null for one that isn't a string literal. */
function specifiers(path: string, src: string): (string | null)[] {
  const sf = ts.createSourceFile(path, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: (string | null)[] = [];
  const lit = (n: ts.Node | undefined) => (n && ts.isStringLiteralLike(n) ? n.text : null);
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n)) out.push(lit(n.moduleSpecifier));
    else if (ts.isExportDeclaration(n) && n.moduleSpecifier) out.push(lit(n.moduleSpecifier));
    else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) {
      out.push(lit(n.moduleReference.expression));
    } else if (ts.isImportTypeNode(n)) {
      out.push(ts.isLiteralTypeNode(n.argument) ? lit(n.argument.literal) : null);
    } else if (
      ts.isCallExpression(n) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(n.expression) && n.expression.text === "require"))
    ) {
      out.push(lit(n.arguments[0]));
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** The repository path a relative specifier names, without its extension; null for a bare one. */
function resolve(path: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  return withoutExtension(new URL(specifier, new URL(path, "file:///")).pathname.slice(1));
}

/** Any @tauri-apps package: api, plugin-*, cli. */
const isTauriApi = (s: string) => s.startsWith("@tauri-apps/");

/** Violations for one file under src. */
export function violations(path: string, src: string): string[] {
  const bad: string[] = [];
  const insideTauri = inDir(path, TAURI_DIR);
  for (const s of specifiers(path, src)) {
    if (s === null) {
      bad.push("non-literal module specifier");
      continue;
    }
    if (isTauriApi(s) && !insideTauri) bad.push(`imports ${s} outside ${TAURI_DIR}`);
    const resolved = resolve(path, s);
    if (resolved === null) continue;
    if (!insideTauri && inDir(resolved, TAURI_DIR)) bad.push(`imports ${s} (${TAURI_DIR})`);
    if (insideTauri) {
      for (const dir of FORBIDDEN_IN_TAURI) if (inDir(resolved, dir)) bad.push(`imports ${s} (${dir})`);
    }
  }
  return bad;
}

describe("tauri boundary checker", () => {
  const cases: { label: string; path: string; src: string; bad: boolean }[] = [
    { label: "app imports tauri", path: `${SRC}/app/App.tsx`, src: `import { x } from "../hosts/tauri/host.ts";`, bad: true },
    { label: "app imports tauri, no extension", path: `${SRC}/app/App.tsx`, src: `import { x } from "../hosts/tauri/host";`, bad: true },
    { label: "engine dynamic-imports tauri", path: `${SRC}/sync/pull.ts`, src: `const m = await import("../hosts/tauri/db.js");`, bad: true },
    { label: "engine re-exports tauri", path: `${SRC}/sync/pull.ts`, src: `export * from "../hosts/tauri/db";`, bad: true },
    { label: "tauri imports the BFF", path: `${TAURI_DIR}/host.ts`, src: `import x from "../../bff/session.ts";`, bad: true },
    { label: "tauri imports the BFF, no extension", path: `${TAURI_DIR}/deep/host.ts`, src: `import x from "../../../bff/session";`, bad: true },
    { label: "tauri imports the Cloudflare host", path: `${TAURI_DIR}/host.ts`, src: `import x from "../cloudflare/worker.ts";`, bad: true },
    { label: "app imports @tauri-apps/api", path: `${SRC}/app/App.tsx`, src: `import { invoke } from "@tauri-apps/api";`, bad: true },
    { label: "app imports @tauri-apps/api/core", path: `${SRC}/app/App.tsx`, src: `import { invoke } from "@tauri-apps/api/core";`, bad: true },
    { label: "bff imports @tauri-apps/api", path: `${SRC}/bff/x.ts`, src: `const m = await import("@tauri-apps/api/event");`, bad: true },
    { label: "another host imports @tauri-apps/api", path: `${SRC}/hosts/cloudflare/x.ts`, src: `import "@tauri-apps/api/core";`, bad: true },
    { label: "app imports @tauri-apps/plugin-fs", path: `${SRC}/app/App.tsx`, src: `import { readFile } from "@tauri-apps/plugin-fs";`, bad: true },
    { label: "tauri imports @tauri-apps/plugin-fs", path: `${TAURI_DIR}/host.ts`, src: `import { readFile } from "@tauri-apps/plugin-fs";`, bad: false },
    { label: "tauri imports @tauri-apps/api", path: `${TAURI_DIR}/host.ts`, src: `import { invoke } from "@tauri-apps/api/core";`, bad: false },
    { label: "tauri imports the app", path: `${TAURI_DIR}/host.ts`, src: `import type { Host } from "../../app/host.ts";`, bad: false },
    { label: "tauri imports a sibling", path: `${TAURI_DIR}/host.ts`, src: `import { x } from "./db.ts";`, bad: false },
    { label: "app imports the Host", path: `${SRC}/app/App.tsx`, src: `import type { Host } from "./host.ts";`, bad: false },
    { label: "a folder that only starts with tauri", path: `${SRC}/app/App.tsx`, src: `import x from "../hosts/tauri-like/x.ts";`, bad: false },
  ];
  for (const c of cases) {
    it(`${c.bad ? "rejects" : "accepts"}: ${c.label}`, () => {
      expect(violations(c.path, c.src).length > 0).toBe(c.bad);
    });
  }
});

describe("tauri boundary", () => {
  it("finds the app, the engine and the hosts", () => {
    for (const dir of ["app", "sync", "bff", "hosts/cloudflare"]) {
      expect(sources.some((s) => inDir(s.path, `${SRC}/${dir}`)), dir).toBe(true);
    }
  });
  for (const { path, src } of sources) {
    it(`${path.slice(SRC.length + 1)} respects the Tauri boundary`, () => {
      expect(violations(path, src)).toEqual([]);
    });
  }
});
