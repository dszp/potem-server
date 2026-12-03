import { describe, expect, it } from "vitest";
import { htmlToMarkdown, markdownToHtml } from "./markdown";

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
});

describe("note conversion on hostile input", () => {
  it("stays linear on unclosed tags and quotes", () => {
    for (const unit of ['<a "', "<a '", "<a x", "<", "<b x='", "[a](", "**a", "*_["]) {
      const input = unit.repeat(20000);
      const t = performance.now();
      htmlToMarkdown(input);
      markdownToHtml(input);
      expect(performance.now() - t, unit).toBeLessThan(1000);
    }
  });
});
