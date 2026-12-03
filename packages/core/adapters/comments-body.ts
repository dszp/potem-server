// The Graph copy of a task an adapter owns: its note (the description), then a
// separator line, then the adapter's comments (task_source.comments). Graph
// has one body field, so this is the only place the two meet. The server
// writes the combined text (composeGraphBody) and cuts it again when the body
// comes back from Graph (cutGraphBody), so the feed's `body` is only the
// description and the comments ride in `source.comments`. Text below the
// separator is the server's: an edit made there in To Do is dropped on the
// next write. The exact text is held by comments-body.fixture.json.
import type { FeedComment } from "../index/feed-types";

export const SEPARATOR_TOKEN = "⸻ Comments (from ";

// `⸻ Comments (from <name>) · managed by Potem ⸻`, for any name.
const SEPARATOR_LINE = /^⸻ Comments \(from .+\) · managed by Potem ⸻$/;

function separatorLine(adapterName: string): string {
  return `${SEPARATOR_TOKEN}${adapterName.replace(/[\r\n]+/g, " ")}) · managed by Potem ⸻`;
}

// A line that starts with backslashes and then the token. Escaping adds one
// backslash and the cut removes one, so a description line that already
// starts with a backslash and the token round-trips too.
const escapedToken = (line: string) => line.replace(/^\\*/, "").startsWith(SEPARATOR_TOKEN);

// "2026-11-30T14:05:09Z" → "2026-11-30 14:05 UTC".
function stamp(at: string): string {
  const ms = Date.parse(at);
  if (Number.isNaN(ms)) return at;
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

// The description with every line that could read as the separator escaped,
// then, when there are comments, a blank line, the separator and each comment
// (oldest first, as stored): a bold author and the time, then its text.
// Comments are separated by a blank line. Without comments nothing is added.
export function composeGraphBody(description: string, adapterName: string, comments: FeedComment[]): string {
  const desc = description
    .split("\n")
    .map((line) => (escapedToken(line) ? `\\${line}` : line))
    .join("\n");
  if (comments.length === 0) return desc;
  const rendered = comments.map((c) => `**${c.author}** · ${stamp(c.at)}\n${c.text}`).join("\n\n");
  return `${desc}\n\n${separatorLine(adapterName)}\n${rendered}`;
}

// The description from a body Graph returned. Line endings become LF and each
// line loses its trailing white space (Graph doesn't keep a body byte for
// byte), then the body is cut at the first line that is exactly a separator
// line, and the blank lines before it go. The token anywhere else (inside
// HTML, mid-line) is `unreadable`: the caller keeps the description it has.
export function cutGraphBody(body: string): { description: string } | { unreadable: true } {
  const lines = body.replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(/\s+$/u, ""));
  const head: string[] = [];
  let cut = false;
  for (const line of lines) {
    if (SEPARATOR_LINE.test(line)) {
      cut = true;
      break;
    }
    if (line.startsWith("\\") && escapedToken(line)) head.push(line.slice(1));
    else if (line.includes(SEPARATOR_TOKEN)) return { unreadable: true };
    else head.push(line);
  }
  if (cut) while (head.length > 0 && head[head.length - 1] === "") head.pop();
  return { description: head.join("\n") };
}
