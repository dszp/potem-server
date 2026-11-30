/**
 * Adds a dated line at the top of a note, as a Markdown list item
 * ("- 2026-11-30 - "), with a blank line between it and what was there. A port
 * of the Apple app's NoteText.addingDatedLine (cases in note-fixtures.json).
 * `caret` is where typing continues, in UTF-16 units (the line's end), which is
 * what a textarea's selection uses.
 */
export function addingDatedLine(note: string, today: string): { text: string; caret: number } {
  const line = `- ${today} - `;
  const rest = note.replace(/^[\r\n]+/, "");
  return { text: rest === "" ? line : `${line}\n\n${rest}`, caret: line.length };
}

/** `now` as YYYY-MM-DD in the browser's time zone, as the Apple app uses the device's. */
export function localDay(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
