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

// The longest body cutGraphBody reads, far above what Graph keeps in a task
// body. A longer one is `unreadable`, so the cut's work stays bounded.
export const MAX_CUT_BODY_LENGTH = 1024 * 1024;

// The description from a body Graph returned. To Do may hand the body back
// with CRLF or CR line endings and trailing white space on each line, so a
// line is compared with its trailing white space removed, but the
// description is the original text before the first separator line, with
// only the white space at its end dropped (the blank line composeGraphBody
// puts before the separator). Without a separator the body is the
// description byte for byte, less the escape on an escaped line. The token
// anywhere else (inside HTML, mid-line) is `unreadable`: the caller keeps
// the description it has.
export function cutGraphBody(body: string): { description: string } | { unreadable: true } {
  if (body.length > MAX_CUT_BODY_LENGTH) return { unreadable: true };
  // Lines at even indexes, each followed by its line ending.
  const parts = body.split(/(\r\n|\r|\n)/);
  const head: string[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i]!;
    const ending = parts[i + 1] ?? "";
    const bare = line.trimEnd();
    if (SEPARATOR_LINE.test(bare)) return { description: head.join("").trimEnd() };
    if (line.startsWith("\\") && escapedToken(bare)) head.push(line.slice(1), ending);
    else if (line.includes(SEPARATOR_TOKEN)) return { unreadable: true };
    else head.push(line, ending);
  }
  return { description: head.join("") };
}
