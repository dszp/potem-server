import { createContext, type ReactNode, useContext, useSyncExternalStore } from "react";
import { type MdBlock, type MdInline, parseMarkdown } from "../markdown.ts";
import { type NoteFormat, noteFormat } from "../note-format.ts";

/**
 * A note's Markdown, formatted, as React elements built from the parsed tree
 * (markdown.ts): nothing in the note becomes markup, and every href has passed
 * safeHref. Headings are paragraphs with a level class, so a note's headings
 * don't enter the page's outline.
 */
export function MarkdownNote({ text }: { text: string }) {
  return <div className="markdown">{blocks(parseMarkdown(text))}</div>;
}

function blocks(list: MdBlock[]): ReactNode[] {
  return list.map((b, i) => {
    switch (b.kind) {
      case "paragraph":
        return <p key={i}>{inline(b.inline)}</p>;
      case "heading":
        return (
          <p key={i} className={`md-h md-h${b.level}`}>
            {inline(b.inline)}
          </p>
        );
      case "list": {
        const items = b.items.map((item, j) => <li key={j}>{blocks(item)}</li>);
        return b.ordered ? (
          <ol key={i} start={b.start === 1 ? undefined : b.start}>
            {items}
          </ol>
        ) : (
          <ul key={i}>{items}</ul>
        );
      }
      case "code":
        return (
          <pre key={i}>
            <code>{b.text}</code>
          </pre>
        );
      case "quote":
        return <blockquote key={i}>{blocks(b.blocks)}</blockquote>;
      case "rule":
        return <hr key={i} />;
    }
  });
}

function inline(list: MdInline[]): ReactNode[] {
  return list.map((n, i) => {
    switch (n.kind) {
      case "text":
        return n.text;
      case "break":
        return <br key={i} />;
      case "code":
        return <code key={i}>{n.text}</code>;
      case "strong":
        return <strong key={i}>{inline(n.children)}</strong>;
      case "em":
        return <em key={i}>{inline(n.children)}</em>;
      case "link":
        return (
          <a key={i} href={n.href} target="_blank" rel="noopener noreferrer">
            {inline(n.children)}
          </a>
        );
    }
  });
}

/** The page's NoteFormat; the default (for tests and the dev server) is on and lasts for the page. */
export const NoteFormatContext = createContext<NoteFormat>(noteFormat(null));

/** Whether notes show formatted, following every change. */
export function useFormatMarkdown(): [boolean, (on: boolean) => void] {
  const format = useContext(NoteFormatContext);
  const on = useSyncExternalStore(format.subscribe, format.get, format.get);
  return [on, format.set];
}
