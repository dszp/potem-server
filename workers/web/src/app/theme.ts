// The Light / Dark / System choice. "system" is the absence of a stored value
// and of the data-theme attribute; styles.css then follows prefers-color-scheme.
// public/theme.js applies a stored choice before first paint.
//
// Everything the browser provides is a parameter, so a host with its own
// preference store (the desktop app) can supply one, and the tests need no DOM.

export type Theme = "light" | "dark" | "system";

export const THEME_KEY = "potem.theme";

export interface ThemeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
export interface ThemeRoot {
  dataset: Record<string, string | undefined>;
}
export interface MediaQueryLike {
  addEventListener(type: "change", handler: (e: { matches: boolean }) => void): void;
  removeEventListener(type: "change", handler: (e: { matches: boolean }) => void): void;
}

export function getTheme(env: { storage: ThemeStorage | null }): Theme {
  try {
    const v = env.storage?.getItem(THEME_KEY);
    return v === "light" || v === "dark" ? v : "system";
  } catch {
    return "system";
  }
}

/** Applies the choice to the page first; a storage failure only loses persistence. */
export function setTheme(theme: Theme, env: { storage: ThemeStorage | null; root: ThemeRoot }): void {
  if (theme === "system") delete env.root.dataset.theme;
  else env.root.dataset.theme = theme;
  try {
    if (theme === "system") env.storage?.removeItem(THEME_KEY);
    else env.storage?.setItem(THEME_KEY, theme);
  } catch {
    /* storage blocked: the choice lasts until reload */
  }
}

/** Calls back with whether the system now prefers dark. Returns the unsubscribe. */
export function watchSystem(cb: (dark: boolean) => void, matchMedia: (query: string) => MediaQueryLike): () => void {
  const mq = matchMedia("(prefers-color-scheme: dark)");
  const handler = (e: { matches: boolean }) => cb(e.matches);
  mq.addEventListener("change", handler);
  return () => mq.removeEventListener("change", handler);
}
