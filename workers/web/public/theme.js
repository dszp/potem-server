// Sets data-theme before the first paint so a stored Light or Dark choice
// never flashes the other scheme. A classic script: the page's CSP is
// script-src 'self', so it can't be inline, and a module would load deferred.
// Keep the key and values in step with src/app/theme.ts.
try {
  var t = localStorage.getItem("potem.theme");
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
} catch (e) {
  /* storage blocked: follow the system */
}
