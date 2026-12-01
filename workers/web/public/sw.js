// The app shell's service worker: it makes the page load with no network.
// A plain script served from the site root, with no imports: the build only
// stamps ASSET_HASH below (vite.config.ts), which changes this file's bytes on
// every deploy so the browser sees an update, and gives each deploy its own cache.
//
// What it does not do: it never answers /bff/* or /auth/* (session and API
// traffic is always the network's), never stores a redirect, and serves the
// cached shell only when a navigation's network request rejects. A server
// error or a 302 passes through unchanged.
"use strict";

const ASSET_HASH = "__ASSET_HASH__";
const PREFIX = "potem-shell-";
const CACHE = PREFIX + ASSET_HASH;
const SHELL = "/index.html";

/** The host redirects /index.html to /, and a redirect is never stored: the shell is fetched from / and kept under /index.html. */
const fetchPath = (path) => (path === SHELL ? "/" : path);

// The files from public/ the install caches beside the bundle (vite.config.ts
// lists the same ones). They are served network first and from the cache only
// when the network rejects, so an offline start still has the saved theme,
// icons and manifest while an online one always sees the current copy.
const PUBLIC_FILES = new Set(["/theme.js", "/favicon.svg", "/favicon.ico", "/apple-touch-icon.png", "/icon-192.png", "/icon-512.png", "/icon-maskable-512.png", "/manifest.webmanifest"]);

/** Whether a response may be kept: a plain 200 that did not arrive by redirect. */
const storable = (res) => res.status === 200 && !res.redirected && res.type !== "opaqueredirect";

/** A hashed asset is never HTML: the host answers a missing one with the page, which must not be kept under the asset's URL. */
const isHtml = (res) => /^text\/html\b/i.test(res.headers.get("content-type") || "");

async function install() {
  const listRes = await fetch("/sw-assets.json", { cache: "reload" });
  if (!listRes.ok) throw new Error("sw-assets.json: " + listRes.status);
  const { files } = await listRes.json();
  const cache = await caches.open(CACHE);
  // One failed file fails the install, so a half-filled cache never becomes the active one.
  await Promise.all(
    files.map(async (path) => {
      const res = await fetch(fetchPath(path), { cache: "reload" });
      if (!storable(res)) throw new Error(path + ": " + res.status);
      await cache.put(path, res);
    }),
  );
}

async function activate() {
  const names = await caches.keys();
  await Promise.all(names.filter((n) => n.startsWith(PREFIX) && n !== CACHE).map((n) => caches.delete(n)));
  await clients.claim();
}

async function hashedAsset(request) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  if (storable(res) && !isHtml(res)) await cache.put(request, res.clone());
  return res;
}

async function navigation(request) {
  try {
    return await fetch(request);
  } catch (e) {
    const cache = await caches.open(CACHE);
    const shell = await cache.match(SHELL);
    if (shell) return shell;
    throw e;
  }
}

async function networkFirst(request) {
  try {
    return await fetch(request);
  } catch (e) {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(request);
    if (hit) return hit;
    throw e;
  }
}

const under = (pathname, dir) => pathname === dir || pathname.startsWith(dir + "/");

self.addEventListener("install", (event) => event.waitUntil(install()));
self.addEventListener("activate", (event) => event.waitUntil(activate()));

// The page posts this when the person presses Reload on "A new version is ready."
self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "skip_waiting") self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (under(url.pathname, "/bff") || under(url.pathname, "/auth")) return;
  if (request.mode === "navigate") return event.respondWith(navigation(request));
  if (url.pathname.startsWith("/assets/")) return event.respondWith(hashedAsset(request));
  if (PUBLIC_FILES.has(url.pathname)) return event.respondWith(networkFirst(request));
});
