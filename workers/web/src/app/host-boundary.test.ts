/// <reference types="vite/client" />
import ts from "typescript";
import { describe, expect, it } from "vitest";

// The app reaches the BFF, the cookie session and the page's platform APIs only
// through the host (host.ts). Only the web host's files may know them; every
// other app file takes a Host, so a desktop host can run the same app.
const APP_DIR = "workers/web/src/app";
const SYNC_DIR = "workers/web/src/sync";
const HOSTS_DIR = "workers/web/src/hosts";

/** A module path without its file extension: "./api", "./api.ts" and "./api.js" name one module. */
const withoutExtension = (path: string) => path.replace(/\.(tsx?|jsx?|mjs)$/, "");

/** The web host. Relative to the app directory. */
const WEB_HOST_FILES = new Set([
  "./api.ts",
  "./session.ts",
  "./download.ts",
  "./web-host.ts",
  "./main.tsx",
  "./crypt.ts",
  "./adapter-seal.ts",
  "./idb-storage.ts",
  "./open-storage.ts",
  "./active-tab.ts",
  "./sw-register.ts",
]);
const WEB_HOST_MODULES = new Set([...WEB_HOST_FILES].map((f) => withoutExtension(`${APP_DIR}/${f.slice(2)}`)));

const appFiles = import.meta.glob(
  [
    "./**/*.{ts,tsx}",
    "!./**/*.test.{ts,tsx}",
    // The fake BFF itself: it runs in the Vite dev server's Node process, not in the page.
    "!./dev/**",
  ],
  { query: "?raw", import: "default", eager: true },
) as Record<string, string>;

const syncFiles = import.meta.glob(["../sync/**/*.{ts,tsx}", "!../sync/**/*.test.{ts,tsx}"], {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

function sourceFile(fileName: string, src: string): ts.SourceFile {
  return ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

/** Every module specifier the file names; null for one that isn't a string literal. */
function specifiers(sf: ts.SourceFile): (string | null)[] {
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
function resolve(dir: string, file: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  return withoutExtension(new URL(specifier, new URL(file, `file:///${dir}/`)).pathname.slice(1));
}

const TOKENS = ["/bff/", "/auth/", "localStorage", "crypto.subtle"] as const;

/** Whether the file constructs a WebSocket: `new WebSocket(…)` or `new <anything>.WebSocket(…)`. */
function constructsWebSocket(sf: ts.SourceFile): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isNewExpression(n)) {
      const callee = n.expression;
      if (
        (ts.isIdentifier(callee) && callee.text === "WebSocket") ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === "WebSocket")
      ) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

/** The file's code with its comments removed: a comment may name the BFF. */
function code(sf: ts.SourceFile): string {
  return ts.createPrinter({ removeComments: true }).printFile(sf);
}

/** Violations for one app file outside the web host. `file` is relative to the app directory. */
export function appViolations(file: string, src: string): string[] {
  const sf = sourceFile(file, src);
  const bad: string[] = [];
  for (const s of specifiers(sf)) {
    if (s === null) {
      bad.push("non-literal module specifier");
      continue;
    }
    const resolved = resolve(APP_DIR, file, s);
    if (resolved === null) continue;
    if (WEB_HOST_MODULES.has(resolved)) bad.push(`imports ${s} (web host)`);
    else if (resolved.startsWith(`${HOSTS_DIR}/`)) bad.push(`imports ${s} (${HOSTS_DIR})`);
  }
  const text = code(sf);
  for (const t of TOKENS) if (text.includes(t)) bad.push(`contains ${t}`);
  if (constructsWebSocket(sf)) bad.push("constructs a WebSocket");
  return bad;
}

/** Violations for one engine file. `file` is relative to the sync directory. */
export function syncViolations(file: string, src: string): string[] {
  const bad: string[] = [];
  for (const s of specifiers(sourceFile(file, src))) {
    const resolved = s === null ? null : resolve(SYNC_DIR, file, s);
    if (resolved?.startsWith(`${HOSTS_DIR}/`)) bad.push(`imports ${s} (${HOSTS_DIR})`);
  }
  return bad;
}

describe("host boundary checker", () => {
  const cases = (
    [
    { label: "imports api.ts", src: `import type { BffFetch } from "./api.ts";`, bad: true },
    {
      label: "imports session.ts from a view",
      src: `import { x } from "../session.ts";`,
      bad: true,
      file: "./views/X.tsx",
    },
    { label: "imports download.ts", src: `import { openAttachment } from "./download.ts";`, bad: true },
    { label: "imports web-host.ts", src: `import { createWebHost } from "./web-host.ts";`, bad: true },
    { label: "imports crypt.ts", src: `import { seal } from "./crypt.ts";`, bad: true },
    { label: "imports idb-storage without an extension", src: `import { openAccountDb } from "./idb-storage";`, bad: true },
    { label: "imports a host", src: `import x from "../hosts/cloudflare/worker.ts";`, bad: true },
    { label: "dynamic import of api.ts", src: `const m = await import("./api.ts");`, bad: true },
    { label: "imports api without an extension", src: `import { createBffFetch } from "./api";`, bad: true },
    { label: "imports session.js", src: `import { createSessionClient } from "./session.js";`, bad: true },
    {
      label: "imports web-host from a view, no extension",
      src: `import { createWebHost } from "../web-host";`,
      bad: true,
      file: "./views/X.tsx",
    },
    { label: "imports a host without an extension", src: `import x from "../hosts/cloudflare/worker";`, bad: true },
    { label: "a /bff/ path in code", src: "const u = `/bff/api/${id}`;", bad: true },
    { label: "an /auth/ path in code", src: `const u = "/auth/login";`, bad: true },
    { label: "localStorage in code", src: `const v = localStorage.getItem("k");`, bad: true },
    { label: "crypto.subtle in code", src: `const k = await crypto.subtle.generateKey(a, false, u);`, bad: true },
    { label: "window.crypto.subtle in code", src: `const s = window.crypto.subtle;`, bad: true },
    { label: "crypto.randomUUID", src: `const id = crypto.randomUUID();`, bad: false },
    { label: "crypto.subtle in a comment", src: `// uses crypto.subtle\nexport const x = 1;`, bad: false },
    { label: "new WebSocket in code", src: `const s = new WebSocket(u);`, bad: true },
    { label: "new window.WebSocket", src: `const s = new window.WebSocket(u);`, bad: true },
    { label: "new win.WebSocket with no arguments", src: `const s = new win.WebSocket;`, bad: true },
    { label: "a WebSocket type only", src: `let s: WebSocket | null = null;`, bad: false },
    { label: "a /bff/ path in JSX", src: `const a = <a href="/bff/api/x">x</a>;`, bad: true },
    { label: "a /bff/ path in a line comment", src: `// GET /bff/session\nexport const x = 1;`, bad: false },
    { label: "localStorage in a block comment", src: `/** localStorage, or null */\nexport const x = 1;`, bad: false },
    { label: "imports host.ts", src: `import type { Host } from "./host.ts";`, bad: false },
    { label: "imports a view", src: `import { X } from "./views/X.tsx";`, bad: false },
    { label: "imports a package", src: `import { useState } from "react";`, bad: false },
    ] as { label: string; src: string; bad: boolean; file?: string }[]
  ).map((c) => ({ file: "./snippet.tsx", ...c }));
  for (const c of cases) {
    it(`${c.bad ? "rejects" : "accepts"}: ${c.label}`, () => {
      expect(appViolations(c.file, c.src).length > 0).toBe(c.bad);
    });
  }
  it("rejects an engine file that imports a host", () => {
    expect(syncViolations("./push.ts", `import x from "../hosts/cloudflare/worker.ts";`)).toHaveLength(1);
    expect(syncViolations("./push.ts", `import x from "./feed.ts";`)).toEqual([]);
  });
});

describe("app files outside the web host", () => {
  const outside = Object.entries(appFiles).filter(([path]) => !WEB_HOST_FILES.has(path));
  it("finds app files on both sides", () => {
    expect(outside.length).toBeGreaterThanOrEqual(10);
    for (const f of WEB_HOST_FILES) expect(Object.keys(appFiles), f).toContain(f);
  });
  it("lists adapter-seal.ts among the web host files, the one place that seals", () => {
    expect(WEB_HOST_FILES.has("./adapter-seal.ts")).toBe(true);
    expect(appViolations("./adapter-seal.ts", appFiles["./adapter-seal.ts"]!)).toContain("contains crypto.subtle");
  });
  for (const [path, src] of outside) {
    it(`${path} reaches the BFF only through the host`, () => {
      expect(appViolations(path, src)).toEqual([]);
    });
  }
});

describe("web host files", () => {
  for (const path of WEB_HOST_FILES) {
    it(`${path} imports nothing from ${HOSTS_DIR}`, () => {
      expect(appViolations(path, appFiles[path]!).filter((v) => v.includes(HOSTS_DIR))).toEqual([]);
    });
  }
});

describe("engine files", () => {
  it("finds engine files", () => {
    expect(Object.keys(syncFiles).length).toBeGreaterThanOrEqual(1);
  });
  for (const [path, src] of Object.entries(syncFiles)) {
    it(`${path} imports nothing from ${HOSTS_DIR}`, () => {
      expect(syncViolations(path.replace(/^\.\.\/sync\//, "./"), src)).toEqual([]);
    });
  }
});
