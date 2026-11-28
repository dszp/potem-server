import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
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

describe("FilesCard", () => {
  const html = renderToStaticMarkup(
    createElement(FilesCard, {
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
