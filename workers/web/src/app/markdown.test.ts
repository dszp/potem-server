import { describe, expect, it } from "vitest";
import fixtures from "./note-fixtures.json";
import { looksLikeMarkdown, parseMarkdown, type MdBlock, type MdInline } from "./markdown.ts";

describe("looksLikeMarkdown", () => {
  for (const c of fixtures.looks) {
    it(`${JSON.stringify(c.text)} → ${c.looks}`, () => {
      expect(looksLikeMarkdown(c.text)).toBe(c.looks);
    });
  }
});

const text = (t: string): MdInline => ({ kind: "text", text: t });
const para = (...inline: MdInline[]): MdBlock => ({ kind: "paragraph", inline });

describe("parseMarkdown blocks", () => {
  it("reads heading levels", () => {
    expect(parseMarkdown("# One\n###### Six")).toEqual([
      { kind: "heading", level: 1, inline: [text("One")] },
      { kind: "heading", level: 6, inline: [text("Six")] },
    ]);
  });

  it("drops a heading's closing #s, but not a # inside a word", () => {
    expect(parseMarkdown("## Title ##\n# C#")).toEqual([
      { kind: "heading", level: 2, inline: [text("Title")] },
      { kind: "heading", level: 1, inline: [text("C#")] },
    ]);
  });

  it("does not read #word as a heading", () => {
    expect(parseMarkdown("#nospace")).toEqual([para(text("#nospace"))]);
  });

  it("reads a bullet list", () => {
    expect(parseMarkdown("- a\n* b")).toEqual([
      { kind: "list", ordered: false, start: 1, items: [[para(text("a"))], [para(text("b"))]] },
    ]);
  });

  it("reads an ordered list with its start", () => {
    expect(parseMarkdown("3. a\n4) b")).toEqual([
      { kind: "list", ordered: true, start: 3, items: [[para(text("a"))], [para(text("b"))]] },
    ]);
  });

  it("nests an indented list under an item", () => {
    expect(parseMarkdown("- a\n  - b\n- c")).toEqual([
      {
        kind: "list",
        ordered: false,
        start: 1,
        items: [
          [para(text("a")), { kind: "list", ordered: false, start: 1, items: [[para(text("b"))]] }],
          [para(text("c"))],
        ],
      },
    ]);
  });

  it("reads a dated line as a list item", () => {
    expect(parseMarkdown("- 2026-11-30 - called them\n\nBody")).toEqual([
      { kind: "list", ordered: false, start: 1, items: [[para(text("2026-11-30 - called them"))]] },
      para(text("Body")),
    ]);
  });

  it("reads a quote, with blocks inside", () => {
    expect(parseMarkdown("> q1\n> - i")).toEqual([
      {
        kind: "quote",
        blocks: [para(text("q1")), { kind: "list", ordered: false, start: 1, items: [[para(text("i"))]] }],
      },
    ]);
  });

  it("keeps a fenced block verbatim", () => {
    expect(parseMarkdown("```js\na **b**\n<i>\n```\nafter")).toEqual([
      { kind: "code", text: "a **b**\n<i>" },
      para(text("after")),
    ]);
  });

  it("runs an unclosed fence to the end", () => {
    expect(parseMarkdown("```\nx")).toEqual([{ kind: "code", text: "x" }]);
  });

  it("reads rules", () => {
    expect(parseMarkdown("a\n\n---\n\n* * *\n___")).toEqual([para(text("a")), { kind: "rule" }, { kind: "rule" }, { kind: "rule" }]);
  });

  it("keeps single line breaks", () => {
    expect(parseMarkdown("line1\nline2")).toEqual([para(text("line1"), { kind: "break" }, text("line2"))]);
  });

  it("reads CR LF and CR as LF", () => {
    expect(parseMarkdown("a\r\nb\rc")).toEqual(parseMarkdown("a\nb\nc"));
  });

  it("splits paragraphs on blank lines", () => {
    expect(parseMarkdown("a\n\n\nb")).toEqual([para(text("a")), para(text("b"))]);
  });

  it("is empty for an empty note", () => {
    expect(parseMarkdown("")).toEqual([]);
    expect(parseMarkdown("\n\n")).toEqual([]);
  });
});

describe("parseMarkdown inline", () => {
  const inline = (s: string) => {
    const [b] = parseMarkdown(s);
    if (b?.kind !== "paragraph") throw new Error(`not a paragraph: ${s}`);
    return b.inline;
  };

  it("reads bold and italic", () => {
    expect(inline("**b** and *i* and __u__ and _e_")).toEqual([
      { kind: "strong", children: [text("b")] },
      text(" and "),
      { kind: "em", children: [text("i")] },
      text(" and "),
      { kind: "strong", children: [text("u")] },
      text(" and "),
      { kind: "em", children: [text("e")] },
    ]);
  });

  it("leaves a lone star and snake_case alone", () => {
    expect(inline("a * b and snake_case_name")).toEqual([text("a * b and snake_case_name")]);
  });

  it("reads a run of more than 16 backticks as text", () => {
    const run = "`".repeat(17);
    // Not at the start of a line, where three backticks open a fence.
    expect(inline(`a ${run}x${run}`)).toEqual([text(`a ${run}x${run}`)]);
  });

  it("reads inline code, with nothing parsed inside", () => {
    expect(inline("run `a **b**` now")).toEqual([text("run "), { kind: "code", text: "a **b**" }, text(" now")]);
  });

  it("reads a safe link", () => {
    expect(inline("[the site](https://x.example/a)")).toEqual([
      { kind: "link", href: "https://x.example/a", children: [text("the site")] },
    ]);
  });

  it("drops an unsafe link to its text", () => {
    expect(inline("[x](javascript:alert(1))")).toEqual([text("x")]);
  });

  it("shows an image as its alt text, linked when safe, never as an image", () => {
    expect(inline("![logo](https://x.example/l.png)")).toEqual([
      { kind: "link", href: "https://x.example/l.png", children: [text("logo")] },
    ]);
    expect(inline("![logo](data:image/png;base64,AAAA)")).toEqual([text("logo")]);
  });

  it("keeps raw HTML as text", () => {
    expect(inline("<script>alert(1)</script> <img src=x onerror=y>")).toEqual([
      text("<script>alert(1)</script> <img src=x onerror=y>"),
    ]);
  });

  it("links bare URLs, without trailing punctuation", () => {
    expect(inline("see https://x.example/p.")).toEqual([
      text("see "),
      { kind: "link", href: "https://x.example/p", children: [text("https://x.example/p")] },
      text("."),
    ]);
  });

  it("reads a backslash escape as the character", () => {
    expect(inline("\\*not em\\*")).toEqual([text("*not em*")]);
  });
});

// Each input is large enough that a quadratic pass would take minutes; a
// linear one takes milliseconds. The budget is wide so a busy machine passes.
describe("parseMarkdown cost", () => {
  const lines = ["# H", "- item **b** `c` [l](https://x.example)", "plain line with * and _ and [ and (", "> quote", "1. n"];
  let note = "";
  while (note.length < 100_000) note += lines.join("\n") + "\n\n";
  const cases: [string, () => unknown][] = [
    ["a 100 KB note", () => parseMarkdown(note)],
    ["openers without closers", () => parseMarkdown("**".repeat(20_000) + "[".repeat(20_000) + "`".repeat(5_000))],
    ["many [ before one ]", () => parseMarkdown("[".repeat(50_000) + "]")],
    ["unclosed link urls", () => parseMarkdown("[a](x".repeat(20_000))],
    ["many [ sharing one long url", () => parseMarkdown("[".repeat(20_000) + "](" + "x".repeat(2_000))],
    ["lone stars", () => parseMarkdown("*a ".repeat(30_000))],
    ["deep quotes", () => parseMarkdown("> ".repeat(10_000) + "deep")],
    ["a heading of whitespace", () => parseMarkdown("# " + " \t".repeat(50_000) + "x")],
    ["looks: many [", () => looksLikeMarkdown("[".repeat(100_000))],
    ["looks: [a]( repeated", () => looksLikeMarkdown("[a](".repeat(50_000))],
    ["backtick runs of every length", () => parseMarkdown(Array.from({ length: 500 }, (_, k) => "a" + "`".repeat(k + 1)).join(""))],
    ["looks: many line breaks", () => looksLikeMarkdown("\n".repeat(100_000) + "x")],
    ["looks: many spaces", () => looksLikeMarkdown(" ".repeat(100_000) + "x")],
  ];
  for (const [name, run] of cases) {
    it(`stays linear: ${name}`, () => {
      const started = performance.now();
      run();
      expect(performance.now() - started).toBeLessThan(1_000);
    });
  }
});
