import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarkdownNote } from "./views/MarkdownNote.tsx";

const render = (text: string) => renderToStaticMarkup(createElement(MarkdownNote, { text }));

describe("MarkdownNote", () => {
  it("renders headings as paragraphs with a level class", () => {
    expect(render("## Plan")).toBe('<div class="markdown"><p class="md-h md-h2">Plan</p></div>');
  });

  it("renders lists, with an ordered list's start", () => {
    expect(render("- a\n- b")).toBe('<div class="markdown"><ul><li><p>a</p></li><li><p>b</p></li></ul></div>');
    expect(render("3. a")).toContain('<ol start="3"><li><p>a</p></li></ol>');
    expect(render("1. a")).toContain("<ol><li>");
  });

  it("renders a dated line as a bullet", () => {
    expect(render("- 2026-11-30 - called\n\nBody")).toBe(
      '<div class="markdown"><ul><li><p>2026-11-30 - called</p></li></ul><p>Body</p></div>',
    );
  });

  it("renders inline styles, code, quotes, rules and line breaks", () => {
    expect(render("**b** *i* `c`\nnext")).toBe(
      '<div class="markdown"><p><strong>b</strong> <em>i</em> <code>c</code><br/>next</p></div>',
    );
    expect(render("> q")).toContain("<blockquote><p>q</p></blockquote>");
    expect(render("a\n\n---")).toContain("<hr/>");
    expect(render("```\n<b>x</b>\n```")).toContain("<pre><code>&lt;b&gt;x&lt;/b&gt;</code></pre>");
  });

  it("renders safe links to open in a new tab without a referrer", () => {
    expect(render("[site](https://x.example/)")).toContain(
      '<a href="https://x.example/" target="_blank" rel="noopener noreferrer">site</a>',
    );
  });

  it("never renders note content as markup", () => {
    const html = render(
      "<script>alert(1)</script>\n![x](https://x.example/i.png) ![y](data:image/png;base64,AA)\n[bad](javascript:alert(1)) <a href=\"javascript:x\">a</a>",
    );
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("javascript:alert");
    expect(html).not.toContain('<a href="javascript');
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain('<a href="https://x.example/i.png" target="_blank" rel="noopener noreferrer">x</a>');
  });
});

import { NoteCard, NoteEditor } from "./views/TaskDetail.tsx";
import { NoteFormatContext } from "./views/MarkdownNote.tsx";
import { noteFormat } from "./note-format.ts";
import type { Prefs } from "./host.ts";

function withFormat(on: boolean, node: ReturnType<typeof createElement>) {
  const prefs: Prefs = { getItem: () => (on ? null : "0"), setItem: () => {}, removeItem: () => {} };
  return renderToStaticMarkup(createElement(NoteFormatContext.Provider, { value: noteFormat(prefs) }, node));
}

describe("NoteEditor and NoteCard", () => {
  const editor = (text: string) => createElement(NoteEditor, { text, onSave: () => {} });

  it("shows a plain note as text, with no format switch", () => {
    const html = withFormat(true, editor("call back\nhttps://x.example"));
    expect(html).not.toContain('class="markdown"');
    expect(html).not.toContain("Show as Plain Text");
    expect(html).not.toContain("Show Markdown Formatted");
    expect(html).toContain('aria-label="Add Dated Line"');
    expect(html).toContain('aria-label="Edit note"');
  });

  it("shows a Markdown note formatted, with Show as Plain Text", () => {
    const html = withFormat(true, editor("- 2026-11-30 - called\n\n**Body**"));
    expect(html).toContain('class="card note formatted"');
    expect(html).toContain('<div class="markdown">');
    expect(html).toContain('aria-label="Show as Plain Text"');
    expect(html).toContain('aria-label="Add Dated Line"');
  });

  it("shows a Markdown note as text when formatting is off, with Show Markdown Formatted", () => {
    const html = withFormat(false, editor("**Body**"));
    expect(html).not.toContain('class="markdown"');
    expect(html).toContain("**Body**");
    expect(html).toContain('aria-label="Show Markdown Formatted"');
  });

  it("offers Add a note for an empty note", () => {
    const html = withFormat(true, editor(""));
    expect(html).toContain("Add a note");
    expect(html).toContain('aria-label="Add Dated Line"');
  });

  it("shows a read-only Markdown note formatted, without edit buttons", () => {
    const html = withFormat(true, createElement(NoteCard, { text: "# Plan" }));
    expect(html).toContain('<p class="md-h md-h1">Plan</p>');
    expect(html).not.toContain("Add Dated Line");
    expect(html).not.toContain("Edit note");
  });
});
