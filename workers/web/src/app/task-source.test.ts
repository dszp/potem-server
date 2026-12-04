import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { FeedChange, FeedSource, FeedTask } from "../sync/feed.ts";
import { MirrorStore, type MirrorTask } from "../sync/store.ts";
import { markLink, plainLinks, sourceOpenUrl } from "./model.ts";
import { FilesCard } from "./views/TaskDetail.tsx";
import { SourceCard } from "./views/SourceCard.tsx";
import { adapterIcon, PlugIcon } from "./views/icons.tsx";
import { TaskCard } from "./views/TaskRow.tsx";

const MARK = { id: "ln-mark", url: "https://ninety.example.com/todos/42", title: "Ninety to-do", app: "Ninety", external_id: "ninety:42" };
const OTHER = { id: "ln-other", url: "https://example.com/ticket/7", title: "Ticket 7", app: "Example Desk", external_id: null };
const source = (over: Partial<FeedSource> = {}): FeedSource => ({
  adapter: "ninety", external_id: "42", url: MARK.url, name: "Ninety.io",
  comments: [], comments_dropped: 0, body_unreadable: false, ...over,
});
function taskData(over: Partial<FeedTask> = {}): FeedTask {
  return {
    list_id: "L1", title: "Owned task", status: "notStarted", body: null, importance: "normal", categories: [],
    due: null, start: null, reminder: { on: false, at: null }, completed_at: null, recurrence: null,
    created_at: "2026-11-01T10:00:00Z", modified_at: "2026-11-01T10:00:00Z", order: null,
    my_day: { committed_day: null, committed_order: null, postponed_day: null },
    subresources_complete: true, steps: [], links: [], attachments: [], source: null, ...over,
  };
}
const owned = (over: Partial<FeedTask> = {}): MirrorTask => ({ id: "t1", ...taskData({ links: [MARK], source: source(), ...over }) });

const store = new MirrorStore();
const card = (t: MirrorTask) =>
  renderToStaticMarkup(
    createElement(TaskCard, { store, t, view: { kind: "list", id: "L1" } as never, today: "2026-12-03", timeZone: "UTC", selected: false, options: { showList: false, showMyDay: false, showCompletedDay: false } }),
  );
const files = (t: MirrorTask) =>
  renderToStaticMarkup(
    createElement(FilesCard, {
      attachmentUrl: (id: string) => id, links: plainLinks(t), attachments: [], uploads: [], refused: [],
      onOpen: () => {}, onDismissUpload: () => {}, onDismissRefused: () => {},
    }),
  );
const detail = (s: FeedSource) => renderToStaticMarkup(createElement(SourceCard, { source: s, timeZone: "UTC" }));

describe("source on a row", () => {
  it("an owned task shows the source badge instead of the link chip", () => {
    const html = card(owned());
    expect(html).toContain("source-badge");
    expect(html).toContain("Ninety.io");
    expect(html).not.toMatch(/<\/svg> Ninety<\/span>/);
  });

  it("the badge replaces only the mark link: the other links stay visible", () => {
    const html = card(owned({ links: [MARK, OTHER] }));
    expect(html).toContain("source-badge");
    expect(html).toContain("Example Desk");
    expect(files(owned({ links: [MARK, OTHER] }))).toContain("Ticket 7");
  });

  it("a task whose link only looks like a mark keeps its chip", () => {
    const t = { id: "t2", ...taskData({ links: [MARK] }) };
    expect(card(t)).not.toContain("source-badge");
    expect(card(t)).toMatch(/<\/svg> Ninety<\/span>/);
    expect(markLink(t)).toBeUndefined();
  });

  it("a pending create shows no source", () => {
    const s = new MirrorStore();
    s.setPending([{ id: "m1", at: "2026-12-03T12:00:00.000Z", op: "task.create", sid: "new1", fields: { title: "Draft", list_id: "L1" } }], { today: "2026-12-03", defaultListId: "L1" });
    expect(s.task("new1")?.source).toBeNull();
  });

  it("an ownership change in the feed updates the row without another edit", () => {
    const s = new MirrorStore();
    const change = (src: FeedSource | null, seq: number): FeedChange => ({
      kind: "task", id: "t1", seq, deleted: false, field_clock: {}, data: taskData({ links: [MARK], source: src }),
    });
    s.applyPage([change(source(), 1)]);
    expect(card(s.task("t1")!)).toContain("source-badge");
    s.applyPage([change(null, 2)]);
    expect(card(s.task("t1")!)).not.toContain("source-badge");
    expect(card(s.task("t1")!)).toMatch(/<\/svg> Ninety<\/span>/);
  });
});

describe("markLink", () => {
  it("prefers the link whose url is the source's url, else the first", () => {
    const dup = { ...MARK, id: "ln-dup", url: "https://elsewhere.example.com/x" };
    expect(markLink({ links: [dup, MARK], source: source() })?.id).toBe("ln-mark");
    expect(markLink({ links: [dup, MARK], source: source({ url: null }) })?.id).toBe("ln-dup");
  });
});

describe("adapterIcon", () => {
  it("uses the generic icon for an unknown adapter key", () => {
    expect(adapterIcon("some-new-adapter")).toBe(PlugIcon);
    expect(adapterIcon("constructor")).toBe(PlugIcon);
    expect(adapterIcon("ninety")).not.toBe(PlugIcon);
  });
});

describe("source in the detail", () => {
  it("shows Open in <name> once, linking to the source url", () => {
    const html = detail(source());
    expect(html.split("Open in Ninety.io")).toHaveLength(2);
    expect(html).toContain('href="https://ninety.example.com/todos/42"');
  });

  it("shows no open link when the url is null", () => {
    const html = detail(source({ url: null }));
    expect(html).not.toContain("Open in");
    expect(html).not.toContain("<a ");
    expect(html).toContain("Ninety.io");
    expect(sourceOpenUrl(source({ url: null }))).toBeNull();
  });

  it("never links a url that isn't http or https", () => {
    expect(sourceOpenUrl(source({ url: "javascript:alert(1)" }))).toBeNull();
    for (const url of ["mailto:a@example.com", " javascript:x", "JaVaScRiPt:x", "//evil.example", "data:text/html,x", "ftp://x"]) {
      expect(sourceOpenUrl(source({ url })), url).toBeNull();
    }
  });

  it("renders comments as text, never HTML, with only safe links", () => {
    const html = detail(
      source({
        comments: [
          { author: "<b>Ann</b>", at: "2026-12-01T10:00:00Z", edited_at: null, text: '<img src=x onerror=alert(1)> see https://example.com/a and javascript:alert(2) and mailto:a@example.com' },
        ],
      }),
    );
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain('href="https://example.com/a"');
    expect(html).toContain('href="mailto:a@example.com"');
    expect(html).not.toContain('href="javascript');
  });

  it("names a comment with no author as Unknown author", () => {
    const html = detail(source({ comments: [{ author: "", at: "2026-12-01T10:00:00Z", edited_at: null, text: "Hi" }] }));
    expect(html).toContain("Unknown author");
  });

  it("notes dropped comments and an unreadable note in one sentence each", () => {
    const html = detail(source({ comments_dropped: 3, body_unreadable: true }));
    expect(html).toContain("3 earlier comments aren&#x27;t shown.");
    expect(html).toContain("The note couldn&#x27;t be read, so it may be out of date.");
    expect(detail(source({ comments_dropped: 1 }))).toContain("1 earlier comment isn&#x27;t shown.");
  });

  it("offers no remove control on the owned link: the mark link isn't listed at all", () => {
    const t = owned({ links: [MARK, OTHER] });
    expect(files(t)).not.toContain("ninety.example.com");
    expect(files(t)).not.toContain("<button");
    expect(detail(source())).not.toContain("<button");
  });
});
