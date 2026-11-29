import { type ReactElement, type ReactNode, createElement, isValidElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { RASTER_TYPES } from "../bff/api.ts";
import { PREVIEW_TYPES, canPreview } from "./model.ts";
import { ImagePreview, outsideRect } from "./views/ImagePreview.tsx";
import { FilesCard } from "./views/TaskDetail.tsx";

const noop = () => {};

describe("canPreview", () => {
  it.each([
    ["image/png", true],
    ["image/jpeg", true],
    ["IMAGE/JPEG; name=x.jpg", true],
    ["image/webp", true],
    ["image/svg+xml", false],
    ["image/heic", false],
    ["application/pdf", false],
    ["text/plain", false],
    [null, false],
  ])("%s → %s", (type, want) => {
    expect(canPreview(type)).toBe(want);
  });

  it("previews exactly the types the BFF passes through for attachments as images", () => {
    // Any other type reaches the page as application/octet-stream, which an <img> can't show.
    expect([...PREVIEW_TYPES].sort()).toEqual([...RASTER_TYPES].sort());
  });
});

const attachmentUrl = (id: string) => `test://files/${id}`;

type FilesCardProps = Parameters<typeof FilesCard>[0];

/** Renders FilesCard and keeps the element tree it returned, so a test can call its handlers. */
function renderFilesCard(props: FilesCardProps): { html: string; tree: ReactNode } {
  let tree: ReactNode = null;
  function Probe() {
    tree = FilesCard(props);
    return tree;
  }
  return { html: renderToStaticMarkup(createElement(Probe)), tree };
}

/** The intrinsic elements in `node` (not inside child components) that `match` accepts. */
function findAll(node: ReactNode, match: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap((n: ReactNode) => findAll(n, match));
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  const here = match(node) ? [node] : [];
  return [...here, ...findAll(node.props["children"] as ReactNode, match)];
}

describe("FilesCard", () => {
  const html = renderToStaticMarkup(
    createElement(FilesCard, {
      attachmentUrl,
      links: [],
      attachments: [
        { id: "a1", name: "photo.jpg", size: 1000, content_type: "image/jpeg" },
        { id: "a2", name: "notes.txt", size: 10, content_type: "text/plain" },
      ],
      uploads: [],
      refused: [],
      onOpen: noop,
      onPreview: noop,
      onDismissUpload: noop,
      onDismissRefused: noop,
    }),
  );

  it("gives an image a Download button beside its name", () => {
    expect(html).toContain('aria-label="Download photo.jpg"');
  });

  it("gives another file no Download button (its name downloads it)", () => {
    expect(html).not.toContain('aria-label="Download notes.txt"');
  });

  it("gives an image no Download button when there is no preview", () => {
    const plain = renderToStaticMarkup(
      createElement(FilesCard, {
        links: [],
        attachmentUrl,
        attachments: [{ id: "a1", name: "photo.jpg", size: 1000, content_type: "image/jpeg" }],
        uploads: [],
        refused: [],
        onOpen: noop,
        onDismissUpload: noop,
        onDismissRefused: noop,
      }),
    );
    expect(plain).not.toContain('aria-label="Download photo.jpg"');
  });

  describe("handlers", () => {
    const onOpen = vi.fn();
    const onPreview = vi.fn();
    const { html, tree } = renderFilesCard({
      attachmentUrl,
      links: [],
      attachments: [
        { id: "a1", name: "photo.jpg", size: 1000, content_type: "image/jpeg" },
        { id: "a2", name: "notes.txt", size: 10, content_type: "text/plain" },
      ],
      uploads: [],
      refused: [],
      onOpen,
      onPreview,
      onDismissUpload: noop,
      onDismissRefused: noop,
    });
    const link = (name: string) => findAll(tree, (el) => el.type === "a" && el.props["download"] === name)[0]!;
    const click = (el: ReactElement<Record<string, unknown>>) =>
      (el.props["onClick"] as (e: { preventDefault(): void }) => void)({ preventDefault: noop });

    it("links each file to attachmentUrl(id)", () => {
      expect(html).toContain('href="test://files/a1"');
      expect(html).toContain('href="test://files/a2"');
    });

    it("calls onPreview with an image's id and name", () => {
      onPreview.mockClear();
      click(link("photo.jpg"));
      expect(onPreview).toHaveBeenCalledWith("a1", "photo.jpg");
    });

    it("calls onOpen with another file's id and name", () => {
      onOpen.mockClear();
      click(link("notes.txt"));
      expect(onOpen).toHaveBeenCalledWith("a2", "notes.txt");
    });

    it("calls onOpen with an image's id and name from its Download button", () => {
      onOpen.mockClear();
      const button = findAll(tree, (el) => el.type === "button" && el.props["aria-label"] === "Download photo.jpg")[0]!;
      click(button);
      expect(onOpen).toHaveBeenCalledWith("a1", "photo.jpg");
    });
  });
});

describe("ImagePreview", () => {
  const html = renderToStaticMarkup(
    createElement(ImagePreview, { href: "/bff/api/attachments/a1", name: "photo <1>.jpg", onDownload: noop, onClose: noop }),
  );

  it("shows the image from the attachment's address, named by its file name", () => {
    expect(html).toContain('src="/bff/api/attachments/a1"');
    expect(html).toContain('alt="photo &lt;1&gt;.jpg"');
  });

  it("has Download and Close buttons", () => {
    expect(html).toMatch(/<button[^>]*>(?:(?!<\/button>).)*Download<\/button>/);
    expect(html).toContain('aria-label="Close"');
  });
});

describe("outsideRect", () => {
  const r = { left: 100, right: 300, top: 50, bottom: 250 };
  it.each([
    [200, 150, false],
    [100, 50, false],
    [300, 250, false],
    [99, 150, true],
    [301, 150, true],
    [200, 49, true],
    [200, 251, true],
  ])("(%d, %d) → %s", (x, y, want) => {
    expect(outsideRect(r, x, y)).toBe(want);
  });
});

describe("FilesCard offline", () => {
  const props = (over: Partial<FilesCardProps> = {}): FilesCardProps => ({
    attachmentUrl,
    links: [],
    attachments: [
      { id: "a1", name: "photo.jpg", size: 1000, content_type: "image/jpeg" },
      { id: "a2", name: "notes.txt", size: 10, content_type: "text/plain" },
    ],
    uploads: [],
    refused: [],
    onOpen: vi.fn(),
    onPreview: vi.fn(),
    onAdd: vi.fn(),
    onDismissUpload: noop,
    onDismissRefused: noop,
    ...over,
  });
  const click = (el: ReactElement<Record<string, unknown>>) =>
    (el.props["onClick"] as (e: { preventDefault(): void }) => void)({ preventDefault: noop });

  it("disables Add file and says to connect", () => {
    const { html, tree } = renderFilesCard(props({ online: false }));
    expect(html).toContain("Connect to add files.");
    const add = findAll(tree, (el) => el.type === "button" && el.props["disabled"] === true);
    expect(add).toHaveLength(1);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*title="Connect to add files\."/);
  });

  it("leaves Add file enabled and says nothing while online", () => {
    const { html } = renderFilesCard(props({ online: true }));
    expect(html).not.toContain("Connect to add files.");
    expect(html).not.toMatch(/<button[^>]*disabled/);
  });

  it("says downloads and previews need a connection, and sends neither", () => {
    const p = props({ online: false });
    const { html, tree } = renderFilesCard(p);
    expect(html).toContain("Opening a file needs a connection.");
    const photo = findAll(tree, (el) => el.type === "a" && el.props["download"] === "photo.jpg")[0]!;
    const notes = findAll(tree, (el) => el.type === "a" && el.props["download"] === "notes.txt")[0]!;
    const download = findAll(tree, (el) => el.type === "button" && el.props["aria-label"] === "Download photo.jpg")[0]!;
    click(photo);
    click(notes);
    click(download);
    expect(p.onPreview).not.toHaveBeenCalled();
    expect(p.onOpen).not.toHaveBeenCalled();
  });

  it("doesn't say so while online, and the files open as before", () => {
    const p = props({ online: true });
    const { html, tree } = renderFilesCard(p);
    expect(html).not.toContain("needs a connection");
    click(findAll(tree, (el) => el.type === "a" && el.props["download"] === "notes.txt")[0]!);
    expect(p.onOpen).toHaveBeenCalledWith("a2", "notes.txt");
  });

  it("says nothing about opening when there are no files", () => {
    const { html } = renderFilesCard(props({ online: false, attachments: [] }));
    expect(html).not.toContain("needs a connection");
  });
});
