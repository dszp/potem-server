// The Graph copy of an owned task's note: the description, the separator line,
// then the adapter's comments (packages/core/adapters/comments-body.ts). Core is
// host-independent, so these run once. The exact text is held by the fixture.
import { describe, it, expect } from "vitest";
import { composeGraphBody, cutGraphBody, SEPARATOR_TOKEN } from "@potem/core/adapters/comments-body";
import fixture from "@potem/core/adapters/comments-body.fixture.json";

const NAME = fixture.adapter_name;
const SEP = fixture.separator;

describe("comments in the Graph body", () => {
  it("the fixture's separator starts with SEPARATOR_TOKEN", () => {
    expect(SEP.startsWith(SEPARATOR_TOKEN)).toBe(true);
  });

  for (const c of fixture.compose) {
    it(`composeGraphBody matches the fixture: ${c.name}`, () => {
      expect(composeGraphBody(c.description, NAME, c.comments)).toBe(c.body);
    });
    it(`cutGraphBody gives the fixture's description back: ${c.name}`, () => {
      expect(cutGraphBody(c.body)).toEqual({ description: c.description });
    });
  }

  it("cutGraphBody cuts at the separator with CRLF line endings", () => {
    const body = composeGraphBody("Line one\nLine two", NAME, fixture.compose[0].comments).replaceAll("\n", "\r\n");
    expect(cutGraphBody(body)).toEqual({ description: "Line one\nLine two" });
    expect(cutGraphBody(`Old Mac\r\rline\r\r${SEP}\r**A** · x\rtext`)).toEqual({ description: "Old Mac\n\nline" });
  });

  it("cutGraphBody trims trailing spaces on each line, the separator's included", () => {
    expect(cutGraphBody(`Note  \nsecond \t\n\n${SEP}   \n**A** · x\ntext`)).toEqual({ description: "Note\nsecond" });
  });

  it("a separator token inside HTML is unreadable", () => {
    expect(cutGraphBody(`<p>Note</p><p>${SEP}</p><p>**A**</p>`)).toEqual({ unreadable: true });
  });

  it("a separator token in the middle of a line is unreadable", () => {
    expect(cutGraphBody(`Note ${SEPARATOR_TOKEN}x) and more`)).toEqual({ unreadable: true });
  });

  it("a description line starting with the token round-trips escaped", () => {
    const description = `${SEP}\n${SEPARATOR_TOKEN}something\n\\${SEPARATOR_TOKEN}typed with a backslash`;
    const body = composeGraphBody(description, NAME, fixture.compose[0].comments);
    expect(body.split("\n")[0]).toBe(`\\${SEP}`);
    expect(cutGraphBody(body)).toEqual({ description });
  });

  it("only the first separator line cuts; anything below it is dropped", () => {
    expect(cutGraphBody(`Note\n\n${SEP}\n**A** · x\n${SEP}\nedited in To Do`)).toEqual({ description: "Note" });
  });

  it("a body without a separator is the description", () => {
    expect(cutGraphBody("Just text\nline two")).toEqual({ description: "Just text\nline two" });
  });
});
