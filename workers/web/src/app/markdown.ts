import { linkify, safeHref } from "./model.ts";

/**
 * Markdown in task notes: the subset the Apple app formats (headings, lists,
 * quotes, code, rules; bold, italic, code, links), parsed into a tree the view
 * renders as React elements. Nothing here produces HTML: raw HTML in a note is
 * text, images are their alt text (linked when the URL is safe), and every
 * link's href has passed safeHref.
 *
 * Not CommonMark: no setext headings, indented code, tables or reference
 * links, and emphasis stays within one line. Notes are typed by people (and,
 * later, written by the email adapter), and this is what they use.
 */

export type MdInline =
  | { kind: "text"; text: string }
  | { kind: "strong" | "em"; children: MdInline[] }
  | { kind: "code"; text: string }
  | { kind: "link"; href: string; children: MdInline[] }
  | { kind: "break" };

export type MdBlock =
  | { kind: "paragraph"; inline: MdInline[] }
  | { kind: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; inline: MdInline[] }
  | { kind: "list"; ordered: boolean; start: number; items: MdBlock[][] }
  | { kind: "code"; text: string }
  | { kind: "quote"; blocks: MdBlock[] }
  | { kind: "rule" };

// The Apple app's Markdown.looks patterns (cases in note-fixtures.json), made
// linear: [ \t]* for \s* (which crossed line breaks, rescanning every blank
// line from each line start), and a link label that stops at "[" (else each "["
// rescans to the line's end), and a url that stops at brackets and parens
// (else "[a](" repeated backtracks from every "["). They match the same notes.
const LOOKS = [
  /^#{1,6} \S/m, // heading
  /^[ \t]*[-*+] \S/m, // bullet
  /^[ \t]*\d+[.)] \S/m, // numbered item
  /^> /m, // quote
  /^```/m, // code fence
  /\*\*[^*\n]+\*\*/, // bold
  /`[^`\n]+`/, // inline code
  /\[[^[\]\n]+\]\([^()[\]\s]+\)/, // link (the url stops at brackets and parens, as linkAt's does)
];

/** Whether a note uses Markdown enough to be worth formatting. Plain notes stay plain. */
export function looksLikeMarkdown(text: string): boolean {
  return LOOKS.some((re) => re.test(text));
}

/** The blocks of a note. Single line breaks are kept, as people type notes that way. */
export function parseMarkdown(text: string): MdBlock[] {
  // Mail pasted into To Do often has CR LF line ends.
  return blocks(text.replace(/\r\n?/g, "\n").split("\n"), 0);
}

// ---------------------------------------------------------------- blocks

const FENCE = /^ {0,3}```/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const HEADING = /^ {0,3}(#{1,6})[ \t]+/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])[ \t]+(?=\S)/;
// Quotes inside quotes, lists inside lists: deeper than this reads as text.
const MAX_DEPTH = 16;

const blank = (line: string) => line.trim() === "";
const indentOf = (line: string) => line.length - line.trimStart().length;

function startsBlock(line: string): boolean {
  return FENCE.test(line) || RULE.test(line) || HEADING.test(line) || QUOTE.test(line) || ITEM.test(line);
}

function blocks(lines: string[], depth: number): MdBlock[] {
  const out: MdBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (blank(line)) {
      i++;
      continue;
    }
    if (depth < MAX_DEPTH) {
      if (FENCE.test(line)) {
        const body: string[] = [];
        i++;
        while (i < lines.length && !FENCE.test(lines[i]!)) body.push(lines[i++]!);
        i++; // the closing fence, or past the end
        out.push({ kind: "code", text: body.join("\n") });
        continue;
      }
      if (RULE.test(line)) {
        out.push({ kind: "rule" });
        i++;
        continue;
      }
      const h = HEADING.exec(line);
      if (h) {
        const level = h[1]!.length as 1 | 2 | 3 | 4 | 5 | 6;
        out.push({ kind: "heading", level, inline: inlineLines([headingText(line.slice(h[0].length))]) });
        i++;
        continue;
      }
      if (QUOTE.test(line)) {
        const inner: string[] = [];
        while (i < lines.length && QUOTE.test(lines[i]!)) inner.push(lines[i++]!.replace(QUOTE, ""));
        out.push({ kind: "quote", blocks: blocks(inner, depth + 1) });
        continue;
      }
      if (ITEM.test(line)) {
        i = list(lines, i, depth, out);
        continue;
      }
    }
    const para: string[] = [];
    while (i < lines.length && !blank(lines[i]!) && (para.length === 0 || depth >= MAX_DEPTH || !startsBlock(lines[i]!))) {
      para.push(lines[i++]!.trim());
    }
    out.push({ kind: "paragraph", inline: inlineLines(para) });
  }
  return out;
}

/** A heading's text without its optional closing "#"s, stripped by walking back (no backtracking regex). */
function headingText(rest: string): string {
  const t = rest.trimEnd();
  let end = t.length;
  while (end > 0 && t[end - 1] === "#") end--;
  if (end === 0) return "";
  return end < t.length && /[ \t]/.test(t[end - 1]!) ? t.slice(0, end).trimEnd() : t;
}

const ordered = (marker: string) => /\d/.test(marker[0]!);

/** Reads the list starting at lines[at] into out; returns the index after it. */
function list(lines: string[], at: number, depth: number, out: MdBlock[]): number {
  const first = ITEM.exec(lines[at]!)!;
  const base = first[1]!.length;
  const isOrdered = ordered(first[2]!);
  const items: MdBlock[][] = [];
  let current: string[] = [];
  let contentIndent = 0;
  let i = at;
  const isItemHere = (line: string) => {
    const m = ITEM.exec(line);
    return m !== null && m[1]!.length <= base && ordered(m[2]!) === isOrdered ? m : null;
  };
  while (i < lines.length) {
    const line = lines[i]!;
    const m = isItemHere(line);
    if (m) {
      if (i > at) items.push(blocks(current, depth + 1));
      contentIndent = m[0].length;
      current = [line.slice(contentIndent)];
      i++;
      continue;
    }
    if (blank(line)) {
      // A blank line ends the list unless an item or an indented line follows.
      let j = i + 1;
      while (j < lines.length && blank(lines[j]!)) j++;
      if (j < lines.length && (isItemHere(lines[j]!) || indentOf(lines[j]!) > base)) {
        current.push("");
        i = j;
        continue;
      }
      break;
    }
    if (indentOf(line) > base) {
      current.push(line.slice(Math.min(indentOf(line), contentIndent)));
      i++;
      continue;
    }
    // Another list, or another block, ends this one; plain text continues the item.
    if (startsBlock(line)) break;
    current.push(line.trim());
    i++;
  }
  items.push(blocks(current, depth + 1));
  out.push({ kind: "list", ordered: isOrdered, start: isOrdered ? Number.parseInt(first[2]!, 10) : 1, items });
  return i;
}

// ---------------------------------------------------------------- inline

/** Lines of one block, each parsed on its own, joined by line breaks. */
function inlineLines(lines: string[]): MdInline[] {
  const out: MdInline[] = [];
  lines.forEach((line, n) => {
    if (n > 0) out.push({ kind: "break" });
    out.push(...inline(line, false, 0));
  });
  return merge(out);
}

const PUNCT = /[!-/:-@[-`{-~]/;
const WORD = /[\p{L}\p{N}]/u;
const SPACE = /\s/;
const MAX_URL = 2048;
const MAX_NEST = 8;
const MAX_TICKS = 16;

/**
 * One line's inline content. A single left-to-right pass; each search for a
 * closer that finds none is remembered, so a later opener of the same kind
 * doesn't search again, which keeps hostile input (thousands of openers, no
 * closers) linear.
 */
function inline(s: string, inLink: boolean, nest: number): MdInline[] {
  const out: MdInline[] = [];
  let plain = "";
  const flush = () => {
    if (plain === "") return;
    if (inLink) out.push({ kind: "text", text: plain });
    else for (const p of linkify(plain)) out.push(p.href === undefined ? { kind: "text", text: p.text } : { kind: "link", href: p.href, children: [{ kind: "text", text: p.text }] });
    plain = "";
  };
  // Positions from which a search for this closer is known to fail.
  const noCloser = new Map<string, number>();
  const find = (key: string, from: number, search: () => number): number => {
    const failed = noCloser.get(key);
    if (failed !== undefined && from >= failed) return -1;
    const at = search();
    if (at === -1) noCloser.set(key, Math.min(failed ?? Infinity, from));
    return at;
  };

  let nextBracket = 0;
  // linkAt depends only on where the label ends, so openers sharing that "]" share its answer.
  let lastLink = null as { labelEnd: number; link: ReturnType<typeof linkAt> } | null;
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (c === "\\" && i + 1 < s.length && PUNCT.test(s[i + 1]!)) {
      plain += s[i + 1];
      i += 2;
      continue;
    }
    if (c === "`") {
      let n = 1;
      while (s[i + n] === "`") n++;
      // A run longer than any fence people type is text: each run length costs
      // one search of the line, so lengths are bounded to keep that linear.
      if (n > MAX_TICKS) {
        plain += "`".repeat(n);
        i += n;
        continue;
      }
      const fence = "`".repeat(n);
      const close = find(fence, i + n, () => codeClose(s, i + n, fence));
      if (close !== -1) {
        flush();
        let code = s.slice(i + n, close);
        if (code.length > 2 && code.startsWith(" ") && code.endsWith(" ")) code = code.slice(1, -1);
        out.push({ kind: "code", text: code });
        i = close + n;
      } else {
        plain += fence;
        i += n;
      }
      continue;
    }
    if ((c === "*" || c === "_") && nest < MAX_NEST) {
      let run = 1;
      while (s[i + run] === c) run++;
      const len = run >= 2 ? 2 : 1;
      const delim = c.repeat(len);
      const next = s[i + len];
      const prev = s[i - 1];
      const opens = next !== undefined && !SPACE.test(next) && (c === "*" || prev === undefined || !WORD.test(prev));
      const close = opens ? find(delim, i + len, () => emphasisClose(s, i + len, delim)) : -1;
      if (close !== -1) {
        flush();
        out.push({ kind: len === 2 ? "strong" : "em", children: inline(s.slice(i + len, close), inLink, nest + 1) });
        i = close + len;
      } else {
        plain += c.repeat(run);
        i += run;
      }
      continue;
    }
    const image = c === "!" && s[i + 1] === "[";
    if ((c === "[" || image) && !inLink) {
      const open = image ? i + 1 : i;
      // The next "]" is cached: openers only move right, so each search starts past the last.
      if (nextBracket !== -1 && nextBracket <= open) nextBracket = s.indexOf("]", open + 1);
      if (nextBracket !== -1 && lastLink?.labelEnd !== nextBracket) lastLink = { labelEnd: nextBracket, link: linkAt(s, nextBracket) };
      const link = nextBracket === -1 ? null : lastLink!.link;
      if (link) {
        flush();
        const href = safeHref(link.url);
        const label = s.slice(open + 1, link.labelEnd);
        const children: MdInline[] = image ? [{ kind: "text", text: label }] : inline(label, true, nest + 1);
        if (href === null) out.push(...children);
        else out.push({ kind: "link", href, children });
        i = link.end;
        continue;
      }
    }
    plain += c;
    i++;
  }
  flush();
  return merge(out);
}

/** The next run of exactly fence's length at or after from, or -1. */
function codeClose(s: string, from: number, fence: string): number {
  let at = s.indexOf(fence, from);
  while (at !== -1) {
    let end = at + fence.length;
    if (s[end] !== "`") return at;
    while (s[end] === "`") end++;
    at = s.indexOf(fence, end);
  }
  return -1;
}

/** The first closing delim after from that ends a non-empty span, or -1. */
function emphasisClose(s: string, from: number, delim: string): number {
  const c = delim[0]!;
  let at = s.indexOf(delim, from + 1);
  while (at !== -1) {
    const before = s[at - 1]!;
    const after = s[at + delim.length];
    const closes = !SPACE.test(before) && (c === "*" || after === undefined || !WORD.test(after));
    // A longer run (*** for **) closes at its last delimiter.
    if (closes && s[at + delim.length] !== c) return at;
    at = s.indexOf(delim, at + 1);
  }
  return -1;
}

/**
 * The link whose label ends at labelEnd, the first "]" after its "[":
 * "[label](url)" with no whitespace, brackets or angle brackets
 * in the url and balanced parentheses, or null.
 */
function linkAt(s: string, labelEnd: number): { labelEnd: number; url: string; end: number } | null {
  if (s[labelEnd + 1] !== "(") return null;
  let depth = 1;
  const start = labelEnd + 2;
  for (let j = start; j < s.length && j - start <= MAX_URL; j++) {
    const ch = s[j]!;
    // A url stops at whitespace, and at a bracket, so no character is scanned
    // for two openers ("[a](x[a](x…" would otherwise scan up to MAX_URL each).
    if (SPACE.test(ch) || ch === "[" || ch === "]" || ch === "<" || ch === ">") return null;
    if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return j === start ? null : { labelEnd, url: s.slice(start, j), end: j + 1 };
  }
  return null;
}

/** Joins neighbouring text nodes. */
function merge(nodes: MdInline[]): MdInline[] {
  const out: MdInline[] = [];
  for (const n of nodes) {
    const last = out[out.length - 1];
    if (n.kind === "text" && last?.kind === "text") out[out.length - 1] = { kind: "text", text: last.text + n.text };
    else if (n.kind !== "text" || n.text !== "") out.push(n);
  }
  return out;
}
