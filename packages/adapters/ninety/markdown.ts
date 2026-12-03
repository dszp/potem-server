// Note conversion between Ninety's HTML descriptions and Potem's Markdown
// notes. Small on purpose: paragraphs, line breaks, bold, italic, links,
// bulleted and numbered lists (one level). Everything else is text.
//
// htmlToMarkdown keeps the subset, turns other tags into paragraph breaks or
// nothing, drops script and style contents, decodes entities, and escapes
// Markdown characters in text so they stay text. markdownToHtml renders the
// subset and escapes everything else, so raw HTML in a note is shown as text,
// never passed through. Links are kept only for http, https and mailto; any
// other link keeps its text and loses its target.

const LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

export function safeLink(url: string): boolean {
  try {
    return LINK_PROTOCOLS.has(new URL(url).protocol);
  } catch {
    return false;
  }
}

// --- HTML to Markdown ---

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeEntities(s: string): string {
  return s.replace(/&(#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED[body.toLowerCase()] ?? whole;
  });
}

const BLOCK = new Set(["p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "section", "article", "header", "footer", "table", "tr"]);
const SKIP = new Set(["script", "style", "head", "title", "template"]);
// No part of a tag may contain "<" or ">", quoted or not, so a tag that never
// closes stops the match at the next "<" and the scan stays linear.
const TOKEN = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b((?:"[^"<>]*"|'[^'<>]*'|[^'"<>])*)>|[^<]+|</g;
const HREF = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;

// Characters that would mean something to markdownToHtml, anywhere in text.
const escapeInline = (s: string) => s.replace(/[\\*_[\]`]/g, "\\$&");
// A URL inside (…): spaces and parentheses would end or split it.
const markdownUrl = (u: string) => u.replace(/ /g, "%20").replace(/\(/g, "%28").replace(/\)/g, "%29");

// The Markdown being built, as parts: reading the end of one long string
// that grows by concatenation makes V8 flatten it on every read, which turns
// the conversion quadratic.
class Output {
  private parts: string[] = [];
  add(s: string): void {
    if (s !== "") this.parts.push(s);
  }
  empty(): boolean {
    return this.parts.length === 0;
  }
  endsWith(suffix: string): boolean {
    let tail = "";
    for (let k = this.parts.length - 1; k >= 0 && tail.length < suffix.length; k--) tail = this.parts[k] + tail;
    return tail.endsWith(suffix);
  }
  trimEnd(): void {
    while (this.parts.length > 0) {
      const last = this.parts[this.parts.length - 1].replace(/[ \t]+$/, "");
      if (last !== "") {
        this.parts[this.parts.length - 1] = last;
        return;
      }
      this.parts.pop();
    }
  }
  text(): string {
    return this.parts.join("");
  }
}

export function htmlToMarkdown(html: string): string {
  const out = new Output();
  const links: (string | null)[] = [];
  const lists: { ordered: boolean; n: number }[] = [];
  let skip: string | null = null;

  const atLineStart = () => out.empty() || out.endsWith("\n");
  const trimEnd = () => out.trimEnd();
  const block = () => {
    trimEnd();
    if (!out.empty() && !out.endsWith("\n\n")) out.add(out.endsWith("\n") ? "\n" : "\n\n");
  };

  for (const m of html.matchAll(TOKEN)) {
    const [whole, closing, rawName, attrs] = m;
    if (whole.startsWith("<!--")) continue;
    const name = rawName?.toLowerCase();
    if (skip) {
      if (closing && name === skip) skip = null;
      continue;
    }
    if (!name) {
      let text = decodeEntities(whole).replace(/[ \t\r\n\f]+/g, " ");
      if (atLineStart() || out.endsWith(" ")) text = text.replace(/^ /, "");
      if (text === "") continue;
      text = escapeInline(text);
      if (atLineStart()) text = escapeLineStart(text);
      out.add(text);
      continue;
    }
    if (SKIP.has(name)) {
      if (!closing) skip = name;
      continue;
    }
    if (name === "br") {
      trimEnd();
      out.add("\n");
    } else if (name === "strong" || name === "b") {
      out.add("**");
    } else if (name === "em" || name === "i") {
      out.add("*");
    } else if (name === "a") {
      if (!closing) {
        const h = HREF.exec(attrs ?? "");
        const href = h ? decodeEntities(h[1] ?? h[2] ?? h[3]).trim() : null;
        const kept = href !== null && safeLink(href) ? href : null;
        links.push(kept);
        if (kept) out.add("[");
      } else {
        const href = links.pop();
        if (href) out.add(`](${markdownUrl(href)})`);
      }
    } else if (name === "ul" || name === "ol") {
      if (!closing) {
        if (lists.length === 0) block();
        lists.push({ ordered: name === "ol", n: 0 });
      } else {
        lists.pop();
        if (lists.length === 0) block();
      }
    } else if (name === "li") {
      if (!closing) {
        trimEnd();
        if (!atLineStart()) out.add("\n");
        const list = lists.at(-1);
        out.add(list?.ordered ? `${++list.n}. ` : "- ");
      }
    } else if (BLOCK.has(name) && lists.length === 0) {
      block();
    }
  }

  return out
    .text()
    .split("\n")
    .map((l) => l.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// A Ninety description, which may be HTML or plain text. It counts as HTML
// when it holds "<" followed by a letter, "/" or "!" (a tag, a closing tag, a
// comment); otherwise it is text: line endings become \n, newlines are kept,
// entities are left as typed, and Markdown characters are escaped so the text
// stays text.
export function descriptionToMarkdown(description: string): string {
  if (/<[a-zA-Z/!]/.test(description)) return htmlToMarkdown(description);
  return description
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => escapeLineStart(escapeInline(line)))
    .join("\n");
}

// A Ninety comment as plain text, which is what the apps show (they never
// render it as Markdown or HTML). HTML by the same test as descriptions: tags
// dropped (script and style with their contents), <br>, list items and block
// tags as line breaks, entities decoded, HTML whitespace collapsed. Text
// without tags keeps its lines and its characters as typed.
export function htmlToText(html: string): string {
  if (!/<[a-zA-Z/!]/.test(html)) return html.replace(/\r\n?/g, "\n").trim();
  const out = new Output();
  let skip: string | null = null;
  for (const m of html.matchAll(TOKEN)) {
    const [whole, closing, rawName] = m;
    if (whole.startsWith("<!--")) continue;
    const name = rawName?.toLowerCase();
    if (skip) {
      if (closing && name === skip) skip = null;
      continue;
    }
    if (!name) {
      let text = decodeEntities(whole).replace(/[ \t\r\n\f]+/g, " ");
      if (out.empty() || out.endsWith("\n") || out.endsWith(" ")) text = text.replace(/^ /, "");
      out.add(text);
    } else if (SKIP.has(name)) {
      if (!closing) skip = name;
    } else if (name === "br" || (name === "li" && !closing) || BLOCK.has(name) || name === "ul" || name === "ol") {
      out.trimEnd();
      if (!out.empty() && !out.endsWith("\n")) out.add("\n");
    }
  }
  return out
    .text()
    .split("\n")
    .map((l) => l.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Escapes what would make a line a list item, heading or quote, after any indent.
function escapeLineStart(line: string): string {
  return line.replace(/^(\s*)([-+#>])/, "$1\\$2").replace(/^(\s*)(\d+)\.(?= |$)/, "$1$2\\.");
}

// --- Markdown to HTML ---

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const PUNCT = /[!-/:-@[-`{-~]/;

// Where each delimiter next appears, worked out once per string: from any
// position, the next unescaped "**", "*", "_" or "]", and for each unescaped
// "(" its matching ")". Every lookup is then O(1), so runs of unclosed or
// unmatched delimiters stay linear. Escapes are read left to right, as
// inline() reads them: a backslash before ASCII punctuation makes it text.
function delimiters(s: string) {
  const n = s.length;
  const escaped = new Uint8Array(n + 1);
  for (let k = 0; k < n; k++) {
    if (s[k] === "\\" && k + 1 < n && PUNCT.test(s[k + 1])) {
      escaped[k + 1] = 1;
      k++;
    }
  }
  const is = (c: string, k: number) => k < n && s[k] === c && escaped[k] === 0;
  const table = (match: (k: number) => boolean) => {
    const t = new Int32Array(n + 1);
    t[n] = -1;
    for (let k = n - 1; k >= 0; k--) t[k] = match(k) ? k : t[k + 1];
    return t;
  };
  const next = {
    "**": table((k) => is("*", k) && is("*", k + 1)),
    "*": table((k) => is("*", k)),
    _: table((k) => is("_", k)),
    "]": table((k) => is("]", k)),
  };
  const paren = new Int32Array(n).fill(-1);
  const open: number[] = [];
  for (let k = 0; k < n; k++) {
    if (is("(", k)) open.push(k);
    else if (is(")", k) && open.length > 0) paren[open.pop()!] = k;
  }
  return {
    // The index where `tok` next starts at or after `from`; -1 when it doesn't.
    close: (from: number, tok: keyof typeof next) => (from <= n ? next[tok][from] : -1),
    // The ")" matching the "(" at `at`; -1 when there is none.
    paren: (at: number) => (at < n && is("(", at) ? paren[at] : -1),
  };
}

function inline(s: string): string {
  let out = "";
  let i = 0;
  const d = delimiters(s);
  const close = d.close;
  while (i < s.length) {
    const c = s[i];
    if (c === "\\" && i + 1 < s.length && PUNCT.test(s[i + 1])) {
      out += escapeHtml(s[i + 1]);
      i += 2;
      continue;
    }
    if (c === "*" && s[i + 1] === "*") {
      const j = close(i + 2, "**");
      if (j > i + 2) {
        out += `<strong>${inline(s.slice(i + 2, j))}</strong>`;
        i = j + 2;
        continue;
      }
    }
    if (c === "*" || c === "_") {
      const j = close(i + 1, c as "*" | "_");
      if (j > i + 1) {
        out += `<em>${inline(s.slice(i + 1, j))}</em>`;
        i = j + 1;
        continue;
      }
    }
    if (c === "[") {
      const bracket = close(i + 1, "]");
      if (bracket > i && s[bracket + 1] === "(") {
        const end = d.paren(bracket + 1);
        if (end > 0) {
          const text = inline(s.slice(i + 1, bracket));
          const url = s.slice(bracket + 2, end).trim();
          out += safeLink(url) ? `<a href="${escapeHtml(url)}">${text}</a>` : text;
          i = end + 1;
          continue;
        }
      }
    }
    out += escapeHtml(c);
    i++;
  }
  return out;
}

// A note longer than this (UTF-8) goes to Ninety as escaped plain text, not
// parsed as Markdown: delimiters() builds four Int32 tables per paragraph,
// which on a note of megabytes costs more memory than the note is worth.
export const MARKDOWN_HTML_MAX_BYTES = 256 * 1024;

function utf8Length(s: string): number {
  // Every UTF-16 unit is one to three bytes, so most notes are decided
  // without encoding.
  if (s.length > MARKDOWN_HTML_MAX_BYTES || s.length * 3 <= MARKDOWN_HTML_MAX_BYTES) return s.length;
  return new TextEncoder().encode(s).length;
}

// The same paragraphs and line breaks as markdownToHtml, every character as text.
function plainTextToHtml(text: string): string {
  let out = "";
  for (const raw of text.replace(/\r\n?/g, "\n").split(/\n[ \t]*\n+/)) {
    const block = raw.trim();
    if (block === "") continue;
    out += `<p>${block
      .split("\n")
      .map((l) => escapeHtml(l.trim()))
      .join("<br>")}</p>`;
  }
  return out;
}

export function markdownToHtml(md: string): string {
  if (utf8Length(md) > MARKDOWN_HTML_MAX_BYTES) return plainTextToHtml(md);
  const blocks = md.replace(/\r\n?/g, "\n").split(/\n[ \t]*\n+/);
  let out = "";
  for (const raw of blocks) {
    const block = raw.trim();
    if (block === "") continue;
    const lines = block.split("\n").map((l) => l.trim());
    if (lines.every((l) => /^[-*+] /.test(l))) {
      out += `<ul>${lines.map((l) => `<li>${inline(l.slice(2))}</li>`).join("")}</ul>`;
    } else if (lines.every((l) => /^\d+\. /.test(l))) {
      out += `<ol>${lines.map((l) => `<li>${inline(l.replace(/^\d+\. /, ""))}</li>`).join("")}</ol>`;
    } else {
      out += `<p>${lines.map(inline).join("<br>")}</p>`;
    }
  }
  return out;
}
