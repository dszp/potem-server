import type { Prefs } from "./host.ts";

/** Whether notes that look like Markdown show formatted ("Format Markdown in notes" in the Mac app). */
export interface NoteFormat {
  get(): boolean;
  set(on: boolean): void;
  /** Calls listener after every set, so every open note follows the switch. */
  subscribe(listener: () => void): () => void;
}

/** "0" is off; absent (the default) or any other value is on. */
export const FORMAT_MARKDOWN_PREF = "potem.format_markdown";

/**
 * The switch, kept in the host's prefs. Without prefs, or when they throw
 * (storage blocked), it lasts for the page.
 */
export function noteFormat(prefs: Prefs | null): NoteFormat {
  let on = true;
  try {
    on = prefs?.getItem(FORMAT_MARKDOWN_PREF) !== "0";
  } catch {
    // Unreadable prefs: the default.
  }
  const listeners = new Set<() => void>();
  return {
    get: () => on,
    set(next) {
      on = next;
      try {
        if (next) prefs?.removeItem(FORMAT_MARKDOWN_PREF);
        else prefs?.setItem(FORMAT_MARKDOWN_PREF, "0");
      } catch {
        // Kept for this page only.
      }
      for (const l of listeners) l();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
