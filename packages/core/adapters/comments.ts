// An adapter's comments on a task it owns (task_source.comments). The adapter
// sends the full list with each task.update (source_comments); the server
// keeps the newest 50, then drops the oldest until the text is at most 32 KiB,
// and counts what it dropped. The list rides in every feed record and export,
// which is what the cap bounds.

export interface SourceComment {
  author: string;
  // ISO 8601 UTC.
  at: string;
  edited_at: string | null;
  // Plain text: the adapter converts upstream HTML.
  text: string;
}

export const MAX_COMMENTS = 50;
export const MAX_COMMENT_TEXT_BYTES = 32 * 1024;

const ISO = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:?\d{2})$/i;
const isTime = (v: unknown): v is string => typeof v === "string" && ISO.test(v) && !Number.isNaN(Date.parse(v));

// The comments as sent, or null when any of them isn't the documented shape.
export function parseSourceComments(v: unknown): SourceComment[] | null {
  if (!Array.isArray(v)) return null;
  const out: SourceComment[] = [];
  for (const c of v) {
    if (!c || typeof c !== "object" || Array.isArray(c)) return null;
    const o = c as Record<string, unknown>;
    if (Object.keys(o).some((k) => !["author", "at", "edited_at", "text"].includes(k))) return null;
    const edited = o.edited_at ?? null;
    if (typeof o.author !== "string" || !isTime(o.at) || typeof o.text !== "string" || (edited !== null && !isTime(edited))) {
      return null;
    }
    out.push({ author: o.author, at: o.at, edited_at: edited, text: o.text });
  }
  return out;
}

const textBytes = (cs: SourceComment[]) => cs.reduce((n, c) => n + new TextEncoder().encode(c.text).byteLength, 0);

// Oldest first, capped: the newest 50, then the oldest dropped until the text
// fits. `dropped` is how many of `comments` were left out.
export function capComments(comments: SourceComment[]): { kept: SourceComment[]; dropped: number } {
  const sorted = comments
    .map((c, i) => ({ c, i }))
    .sort((a, b) => Date.parse(a.c.at) - Date.parse(b.c.at) || a.i - b.i)
    .map((x) => x.c);
  let kept = sorted.slice(-MAX_COMMENTS);
  while (kept.length && textBytes(kept) > MAX_COMMENT_TEXT_BYTES) kept = kept.slice(1);
  return { kept, dropped: comments.length - kept.length };
}
