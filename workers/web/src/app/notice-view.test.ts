import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NoticeItem, UpdatePrompt, StatusLine, copyText } from "./views/Notice.tsx";

describe("NoticeItem", () => {
  it("offers Copy my text for a refused note", () => {
    const html = renderToStaticMarkup(
      createElement(NoticeItem, {
        notice: { id: 1, op: "task.update", sid: "t1", error: "too_large", recoverText: "My note" },
        onDismiss: () => {},
      }),
    );
    expect(html).toContain("Couldn&#x27;t save: the edit is too large to send.");
    expect(html).toContain(">Copy my text</button>");
    // The text itself is copied on demand, not written into the page twice.
    expect(html).not.toContain("My note");
  });

  it("has no copy button for any other notice", () => {
    const html = renderToStaticMarkup(
      createElement(NoticeItem, { notice: { id: 1, op: "task.update", sid: "t1", error: "deleted" }, onDismiss: () => {} }),
    );
    expect(html).not.toContain("Copy my text");
  });
});

describe("NoticeItem edit id", () => {
  it("shows the edit's id, so it can be matched with the server's log", () => {
    const html = renderToStaticMarkup(
      createElement(NoticeItem, {
        notice: { id: 1, op: "task.update", sid: "t1", error: "deleted", mutationId: "0b5f-e1" },
        onDismiss: () => {},
      }),
    );
    expect(html).toContain('<span class="notice-ref">Edit ID 0b5f-e1</span>');
  });

  it("shows no id for a notice the page made itself", () => {
    const html = renderToStaticMarkup(
      createElement(NoticeItem, { notice: { id: 1, op: "task.create", sid: "t1", error: "no_default_list" }, onDismiss: () => {} }),
    );
    expect(html).not.toContain("Edit ID");
  });
});

describe("copyText", () => {
  it("is false, without throwing, when the browser has no clipboard", async () => {
    await expect(copyText("x", undefined)).resolves.toBe(false);
  });

  it("is false when the write is refused, true when it succeeds", async () => {
    await expect(copyText("x", { writeText: () => Promise.reject(new Error("denied")) })).resolves.toBe(false);
    await expect(copyText("x", { writeText: () => { throw new Error("sync"); } })).resolves.toBe(false);
    await expect(copyText("x", { writeText: async () => {} })).resolves.toBe(true);
  });
});

describe("StatusLine", () => {
  const render = (props: { state: "online" | "offline" | "server"; unsent: number; stored?: boolean }) =>
    renderToStaticMarkup(createElement(StatusLine, { stored: true, ...props }));

  it("is empty while online with nothing unsent", () => {
    expect(render({ state: "online", unsent: 0 })).toBe("");
  });

  it("says Saving while online with edits unsent", () => {
    expect(render({ state: "online", unsent: 2 })).toContain("Saving…");
  });

  it("says edits are saved offline, with the count beside the sentence", () => {
    const html = render({ state: "offline", unsent: 3 });
    expect(html).toContain("Offline. Edits are saved and will be sent when you reconnect.");
    expect(html).toContain('<span class="waiting">3 waiting</span>');
  });

  it("says it offline with no count when nothing waits", () => {
    const html = render({ state: "offline", unsent: 0 });
    expect(html).toContain("Offline. Edits are saved and will be sent when you reconnect.");
    expect(html).not.toContain("waiting</span>");
  });

  it("says the server isn't answering, not offline, when the network is up", () => {
    const html = render({ state: "server", unsent: 2 });
    expect(html).toContain("The server isn&#x27;t answering. Edits are saved and will be sent when it does.");
    expect(html).not.toContain("Offline");
    expect(html).toContain('<span class="waiting">2 waiting</span>');
  });

  it("on memory storage doesn't claim edits are saved, and still counts them", () => {
    const html = render({ state: "offline", unsent: 2, stored: false });
    expect(html).toContain("Offline. Edits will be sent when you reconnect.");
    expect(html).not.toContain("saved");
    expect(html).toContain('<span class="waiting">2 waiting</span>');
  });
});

describe("UpdatePrompt", () => {
  const render = (ready: boolean) =>
    renderToStaticMarkup(createElement(UpdatePrompt, { update: { ready: () => ready, subscribe: () => () => {}, apply: () => {} } }));

  it("says a new version is ready, with a Reload button", () => {
    const html = render(true);
    expect(html).toContain("<span>A new version is ready.</span>");
    expect(html).toContain(">Reload</button>");
  });

  it("shows nothing when no new version waits", () => {
    expect(render(false)).toBe("");
  });
});
