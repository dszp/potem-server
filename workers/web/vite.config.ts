import { defineConfig, type PluginOption } from "vite";
import react from "@vitejs/plugin-react";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Files from public/ the service worker keeps beside the build's own: the
// build doesn't emit them, so the list names them.
const PUBLIC_SHELL_FILES = ["/theme.js", "/favicon.svg", "/favicon.ico", "/apple-touch-icon.png", "/icon-192.png", "/icon-512.png", "/icon-maskable-512.png", "/manifest.webmanifest"];

// Not listed (a teal deployment serves them under the blue names), but hashed:
// a change to them alone must still give the worker new bytes.
const TEAL_ICON_FILES = ["/icons/teal/favicon.svg", "/icons/teal/favicon.ico", "/icons/teal/apple-touch-icon.png", "/icons/teal/icon-192.png", "/icons/teal/icon-512.png", "/icons/teal/icon-maskable-512.png", "/icons/teal/manifest.webmanifest"];

// Writes sw-assets.json, the list public/sw.js caches at install, and stamps
// the worker with a hash of the listed files' bytes. The stamp changes sw.js
// on every deploy that changes the shell, which is how a browser notices an
// update, and names the cache so the old one is deleted on activation. The
// worker itself and the list are left off: the browser fetches both fresh.
function serviceWorkerAssets(): PluginOption {
  return {
    name: "potem-sw-assets",
    apply: "build",
    writeBundle: {
      order: "post",
      handler(options, bundle) {
        const dir = options.dir!;
        const files = [
          "/index.html",
          ...Object.keys(bundle).filter((f) => f.startsWith("assets/")).map((f) => `/${f}`),
          ...PUBLIC_SHELL_FILES,
        ].sort();
        const hash = createHash("sha256");
        for (const f of [...files, ...TEAL_ICON_FILES]) hash.update(f).update("\0").update(readFileSync(join(dir, f)));
        writeFileSync(join(dir, "sw-assets.json"), JSON.stringify({ files }) + "\n");
        const sw = join(dir, "sw.js");
        writeFileSync(sw, readFileSync(sw, "utf8").replace("__ASSET_HASH__", hash.digest("hex").slice(0, 16)));
      },
    },
  };
}

// The app build. The Worker's CSP forbids inline script and style, so the
// modulepreload polyfill (an inline script) is off and the built index.html is
// checked for inline code by workers/web/build.test.ts.
//
// The dev server (`pnpm run web:dev`) answers /bff/* and /auth/* from a fake
// BFF (src/app/dev/fake-bff.ts). It is imported only when serving, so a build
// never loads it.
export default defineConfig(async ({ command }) => {
  const plugins: PluginOption[] = [react(), serviceWorkerAssets()];
  if (command === "serve") plugins.push((await import("./src/app/dev/fake-bff.ts")).fakeBff());
  return {
    root: fileURLToPath(new URL(".", import.meta.url)),
    plugins,
    server: { host: "127.0.0.1", port: 5173, strictPort: true },
    build: { outDir: "dist", emptyOutDir: true, modulePreload: { polyfill: false } },
  };
});
