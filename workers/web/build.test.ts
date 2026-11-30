import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "vite";
import { expect, it } from "vitest";
import { DATA_KEY as FAKE_DATA_KEY } from "./src/app/dev/fake-bff.ts";

// The Worker's CSP is script-src 'self'; style-src 'self': an inline script or
// style in the built page would be blocked at runtime. Builds in memory.
it("builds an index.html with no inline script or style", async () => {
  const out = await build({
    configFile: new URL("./vite.config.ts", import.meta.url).pathname,
    logLevel: "silent",
    build: { write: false },
  });
  const outputs = (Array.isArray(out) ? out : [out]).flatMap((o) => ("output" in o ? o.output : []));
  const page = outputs.find((o) => o.fileName === "index.html");
  expect(page?.type).toBe("asset");
  const html = String((page as { source: string | Uint8Array }).source);
  const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)].map((m) => m[1]!);
  expect(scripts.length).toBeGreaterThan(0);
  for (const attrs of scripts) expect(attrs).toMatch(/\bsrc=/);
  expect(html).not.toMatch(/<style\b/i);
  expect(html).not.toMatch(/\son[a-z]+=/i);
  expect(html).not.toMatch(/\sstyle=/i);
});

// The dev server's fake BFF (src/app/dev/fake-bff.ts) answers "signed in" to
// anyone; nothing of it may reach a build.
it("leaves the fake BFF out of the build", async () => {
  const out = await build({
    configFile: new URL("./vite.config.ts", import.meta.url).pathname,
    logLevel: "silent",
    build: { write: false },
  });
  const outputs = (Array.isArray(out) ? out : [out]).flatMap((o) => ("output" in o ? o.output : []));
  expect(outputs.length).toBeGreaterThan(0);
  for (const o of outputs) {
    const text = o.type === "chunk" ? o.code : String(typeof o.source === "string" ? o.source : new TextDecoder().decode(o.source));
    expect(text, o.fileName).not.toContain("potem-fake-bff");
    expect(text, o.fileName).not.toContain(FAKE_DATA_KEY);
  }
});

// The boot script sets data-theme before first paint. The CSP allows only a
// file, and it must be a classic script: a module would run after paint.
it("loads /theme.js from the head, classic and before the stylesheet, and ships it", async () => {
  const out = await build({
    configFile: new URL("./vite.config.ts", import.meta.url).pathname,
    logLevel: "silent",
    build: { write: false },
  });
  const outputs = (Array.isArray(out) ? out : [out]).flatMap((o) => ("output" in o ? o.output : []));
  const html = String((outputs.find((o) => o.fileName === "index.html") as { source: string | Uint8Array }).source);
  const tag = [...html.matchAll(/<script\b([^>]*)>/gi)].map((m) => m[1]!).find((a) => /\bsrc="\/theme\.js"/.test(a));
  expect(tag, "script tag for /theme.js").toBeDefined();
  expect(tag).not.toMatch(/\btype="module"|\bdefer\b|\basync\b/);
  const head = html.slice(0, html.indexOf("</head>"));
  expect(head).toContain('src="/theme.js"');
  const sheet = head.search(/<link[^>]*rel="stylesheet"/i);
  expect(sheet, "stylesheet link in head").toBeGreaterThan(-1);
  expect(head.indexOf('src="/theme.js"')).toBeLessThan(sheet);
  expect(html).toContain('<meta name="color-scheme" content="light dark"');
});

// Vite copies public/ only when it writes, so this builds into a temp directory.
it("ships theme.js at the root of the build output", async () => {
  const outDir = mkdtempSync(join(tmpdir(), "potem-web-build-"));
  try {
    await build({
      configFile: new URL("./vite.config.ts", import.meta.url).pathname,
      logLevel: "silent",
      build: { outDir, emptyOutDir: true },
    });
    expect(existsSync(join(outDir, "theme.js"))).toBe(true);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

// The service worker caches the files this list names (public/sw.js install).
it("writes sw-assets.json listing index.html, every emitted asset, the icons and theme.js", async () => {
  const outDir = mkdtempSync(join(tmpdir(), "potem-web-build-"));
  try {
    const out = await build({
      configFile: new URL("./vite.config.ts", import.meta.url).pathname,
      logLevel: "silent",
      build: { outDir, emptyOutDir: true },
    });
    const emitted = (Array.isArray(out) ? out : [out])
      .flatMap((o) => ("output" in o ? o.output : []))
      .map((o) => o.fileName)
      .filter((f) => f.startsWith("assets/"));
    expect(emitted.length).toBeGreaterThan(0);
    const list = JSON.parse(readFileSync(join(outDir, "sw-assets.json"), "utf8")) as { files: string[] };
    expect(list.files).toContain("/index.html");
    for (const f of emitted) expect(list.files, f).toContain(`/${f}`);
    for (const f of ["/theme.js", "/favicon.svg", "/icon-192.png", "/icon-512.png", "/manifest.webmanifest"]) {
      expect(list.files, f).toContain(f);
      expect(existsSync(join(outDir, f)), `${f} in the output`).toBe(true);
    }
    // Everything listed exists, and the worker is not caching itself or the list.
    for (const f of list.files) if (f !== "/index.html") expect(existsSync(join(outDir, f)), f).toBe(true);
    expect(list.files).not.toContain("/sw.js");
    expect(list.files).not.toContain("/sw-assets.json");
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

// A worker whose bytes never change is never seen as updated, and its cache would never be replaced.
it("stamps sw.js with a hash of the asset list, so each deploy has its own", async () => {
  const stamp = async () => {
    const outDir = mkdtempSync(join(tmpdir(), "potem-web-build-"));
    try {
      await build({
        configFile: new URL("./vite.config.ts", import.meta.url).pathname,
        logLevel: "silent",
        build: { outDir, emptyOutDir: true },
      });
      return readFileSync(join(outDir, "sw.js"), "utf8");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  };
  const sw = await stamp();
  expect(sw).not.toContain("__ASSET_HASH__");
  expect(sw).toMatch(/const ASSET_HASH = "[0-9a-f]{16}";/);
  expect(await stamp()).toBe(sw);
});

it("links the manifest from the head", async () => {
  const out = await build({
    configFile: new URL("./vite.config.ts", import.meta.url).pathname,
    logLevel: "silent",
    build: { write: false },
  });
  const outputs = (Array.isArray(out) ? out : [out]).flatMap((o) => ("output" in o ? o.output : []));
  const html = String((outputs.find((o) => o.fileName === "index.html") as { source: string | Uint8Array }).source);
  expect(html.slice(0, html.indexOf("</head>"))).toMatch(/<link rel="manifest" href="\/manifest\.webmanifest"/);
  // Sent with cookies: behind Cloudflare Access a credential-less manifest fetch gets the sign-in redirect.
  expect(html).toMatch(/<link rel="manifest"[^>]*crossorigin="use-credentials"/);
});

// The teal icons aren't in the list the worker caches (a teal deployment serves
// them under the blue names), but a change to them alone must still give the
// worker new bytes, so the browser installs it and the old cache goes.
it("changes the stamp when only the teal icons change", async () => {
  const publicDir = new URL("./public", import.meta.url).pathname;
  const stamp = async (edit: (dir: string) => void) => {
    const work = mkdtempSync(join(tmpdir(), "potem-web-pub-"));
    const outDir = mkdtempSync(join(tmpdir(), "potem-web-build-"));
    try {
      cpSync(publicDir, join(work, "public"), { recursive: true });
      edit(join(work, "public"));
      await build({
        configFile: new URL("./vite.config.ts", import.meta.url).pathname,
        logLevel: "silent",
        publicDir: join(work, "public"),
        build: { outDir, emptyOutDir: true },
      });
      return /ASSET_HASH = "([0-9a-f]+)"/.exec(readFileSync(join(outDir, "sw.js"), "utf8"))![1];
    } finally {
      rmSync(work, { recursive: true, force: true });
      rmSync(outDir, { recursive: true, force: true });
    }
  };
  const same = await stamp(() => {});
  expect(await stamp(() => {})).toBe(same);
  const changed = await stamp((dir) => appendFileSync(join(dir, "icons/teal/icon-192.png"), "x"));
  expect(changed).not.toBe(same);
});
