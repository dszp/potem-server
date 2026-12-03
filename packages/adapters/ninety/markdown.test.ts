import { describe, expect, it } from "vitest";
import { MARKDOWN_HTML_MAX_BYTES, descriptionToMarkdown, htmlToMarkdown, htmlToText, markdownToHtml } from "./markdown";

describe("htmlToText", () => {
  it("drops tags, keeps line breaks and decodes entities", () => {
    expect(htmlToText("<p>First <b>note</b> &amp; more</p><p>line<br>two</p><ul><li>a</li><li>b</li></ul><script>x()</script>")).toBe(
      "First note & more\nline\ntwo\na\nb",
    );
  });

  it("keeps text without tags as typed", () => {
    expect(htmlToText("a *b* &amp; c\r\nnext")).toBe("a *b* &amp; c\nnext");
  });
});

describe("htmlToMarkdown", () => {
  it("htmlToMarkdown keeps lists, bold, links", () => {
    const html =
      '<p>Call <strong>Pat</strong> about the <em>renewal</em>, see <a href="https://example.com/a?b=1&amp;c=2">the notes</a>.</p>' +
      "<ul><li>first</li><li>second <b>point</b></li></ul>" +
      "<ol><li>one</li><li>two</li></ol>" +
      "<p>line one<br>line two</p>";
    expect(htmlToMarkdown(html)).toBe(
      "Call **Pat** about the *renewal*, see [the notes](https://example.com/a?b=1&c=2).\n\n" +
        "- first\n- second **point**\n\n" +
        "1. one\n2. two\n\n" +
        "line one\nline two",
    );
  });

  it("drops links that aren't http, https or mailto, keeping their text", () => {
    expect(htmlToMarkdown('<a href="javascript:alert(1)">click</a> <a href="mailto:pat@example.com">mail</a>')).toBe(
      "click [mail](mailto:pat@example.com)",
    );
    expect(htmlToMarkdown('<a href="data:text/html,x">x</a><a>bare</a>')).toBe("xbare");
  });

  it("strips other tags, script and style contents, and decodes entities", () => {
    expect(htmlToMarkdown("<div><h1>Title</h1><span style=\"x\">a &lt;b&gt; &amp; c&nbsp;d</span></div><script>alert(1)</script><style>p{}</style>")).toBe(
      "Title\n\na <b> & c d",
    );
  });

  it("escapes Markdown in text so it stays text", () => {
    expect(htmlToMarkdown("<p>2 * 3 = 6, a_b, [x](y), `code`, \\</p><p>- not a list</p><p>1. not a list</p>")).toBe(
      "2 \\* 3 = 6, a\\_b, \\[x\\](y), \\`code\\`, \\\\\n\n\\- not a list\n\n1\\. not a list",
    );
  });

  it("collapses HTML whitespace and returns plain text unchanged in content", () => {
    expect(htmlToMarkdown("  hello \n   world  ")).toBe("hello world");
    expect(htmlToMarkdown("")).toBe("");
  });
});

describe("descriptionToMarkdown", () => {
  it("reads a description with tags as HTML", () => {
    expect(descriptionToMarkdown("<p>a &amp; <b>b</b></p>")).toBe("a & **b**");
    expect(descriptionToMarkdown("line<br/>two")).toBe("line\ntwo");
    expect(descriptionToMarkdown("<!-- c -->text")).toBe("text");
  });

  it("reads a description without tags as plain text", () => {
    // Newlines kept, CRLF normalised, entities left as typed, "<" not before a letter is text.
    expect(descriptionToMarkdown("one\r\ntwo\n\nthree")).toBe("one\ntwo\n\nthree");
    expect(descriptionToMarkdown("a &amp; b < c")).toBe("a &amp; b < c");
    // Markdown characters escaped, anywhere and at a line's start.
    expect(descriptionToMarkdown("2 * 3, a_b, [x](y), `c`, \\")).toBe("2 \\* 3, a\\_b, \\[x\\](y), \\`c\\`, \\\\");
    expect(descriptionToMarkdown("- dash\n+ plus\n# hash\n> quote\n1. one\n  - indented")).toBe(
      "\\- dash\n\\+ plus\n\\# hash\n\\> quote\n1\\. one\n  \\- indented",
    );
    expect(descriptionToMarkdown("")).toBe("");
  });

  it("plain text survives the trip to HTML as the same text", () => {
    const text = "- not a list\n1. not a list\n# not a heading\n2 * 3 & < x";
    expect(markdownToHtml(descriptionToMarkdown(text))).toBe(
      "<p>- not a list<br>1. not a list<br># not a heading<br>2 * 3 &amp; &lt; x</p>",
    );
  });
});

describe("markdownToHtml", () => {
  it("renders the subset", () => {
    expect(markdownToHtml("Call **Pat** about *it*, see [notes](https://example.com/x).\n\n- a\n- b\n\n1. one\n2. two\n\nline one\nline two")).toBe(
      '<p>Call <strong>Pat</strong> about <em>it</em>, see <a href="https://example.com/x">notes</a>.</p>' +
        "<ul><li>a</li><li>b</li></ul><ol><li>one</li><li>two</li></ol><p>line one<br>line two</p>",
    );
  });

  it("escapes raw HTML and refuses unsafe links", () => {
    expect(markdownToHtml('<script>alert(1)</script> & "q"')).toBe("<p>&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;q&quot;</p>");
    expect(markdownToHtml("[click](javascript:alert(1))")).toBe("<p>click</p>");
    expect(markdownToHtml('[x](https://example.com/"onmouseover="y)')).toBe('<p><a href="https://example.com/&quot;onmouseover=&quot;y">x</a></p>');
  });

  it("reads backslash escapes as text", () => {
    expect(markdownToHtml("2 \\* 3 \\*not em\\*\n\n\\- not a list")).toBe("<p>2 * 3 *not em*</p><p>- not a list</p>");
  });

  it("markdownToHtml round-trips the same subset", () => {
    const docs = [
      "Call **Pat** about the *renewal*, see [the notes](https://example.com/a?b=1&c=2).",
      "- first\n- second **point**\n- [link](mailto:pat@example.com)",
      "1. one\n2. two *em*",
      "line one\nline two\n\nnext paragraph",
      "2 \\* 3 = 6, a\\_b, \\[x\\](y), \\`code\\`, \\\\",
      "\\- not a list\n\n1\\. not a list",
      "a <b> & c \"q\"",
      "",
    ];
    for (const md of docs) {
      expect(htmlToMarkdown(markdownToHtml(md)), md).toBe(md);
    }
    const html = markdownToHtml(docs.join("\n\n"));
    expect(markdownToHtml(htmlToMarkdown(html))).toBe(html);
  });

  it("renders a note of exactly 256 KB as Markdown", () => {
    const head = "**bold** & <i>\n";
    const md = head + "x".repeat(MARKDOWN_HTML_MAX_BYTES - head.length);
    expect(new TextEncoder().encode(md).length).toBe(MARKDOWN_HTML_MAX_BYTES);
    expect(markdownToHtml(md).startsWith("<p><strong>bold</strong> &amp; &lt;i&gt;<br>")).toBe(true);
  });

  it("sends a note over 256 KB as escaped plain text", () => {
    const head = "**bold** & <i> [a](https://example.com)\nsecond line\n\n- item\n\n";
    const tail = "x".repeat(MARKDOWN_HTML_MAX_BYTES + 1 - head.length);
    const md = head + tail;
    expect(new TextEncoder().encode(md).length).toBe(MARKDOWN_HTML_MAX_BYTES + 1);
    expect(markdownToHtml(md)).toBe(
      "<p>**bold** &amp; &lt;i&gt; [a](https://example.com)<br>second line</p><p>- item</p>" + `<p>${tail}</p>`,
    );
  });

  it("counts the cap in UTF-8 bytes, not characters", () => {
    const md = "é".repeat(MARKDOWN_HTML_MAX_BYTES / 2 - 2) + "**a**";
    expect(new TextEncoder().encode(md).length).toBe(MARKDOWN_HTML_MAX_BYTES + 1);
    expect(markdownToHtml(md)).toBe(`<p>${"é".repeat(MARKDOWN_HTML_MAX_BYTES / 2 - 2)}**a**</p>`);
  });
});

describe("note conversion on hostile input", () => {
  it("stays linear on unclosed tags, quotes and brackets", () => {
    const n = 100_000;
    const inputs: Record<string, string> = Object.fromEntries(['<a "', "<a '", "<a x", "<", "<b x='", "[a](", "**a", "*_["].map((u) => [u, u.repeat(n)]));
    // A "]" at the end that no "(" follows: every "[" finds it and fails.
    inputs['"[" run, then "]"'] = "[".repeat(n) + "]";
    inputs['"[a" run, then "]"'] = "[a".repeat(n) + "]";
    for (const [label, input] of Object.entries(inputs)) {
      const t = performance.now();
      htmlToMarkdown(input);
      markdownToHtml(input);
      expect(performance.now() - t, label).toBeLessThan(5000);
    }
  });
});
