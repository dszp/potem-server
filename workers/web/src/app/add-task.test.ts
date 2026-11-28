import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AddTask } from "./views/AddTask.tsx";

describe("AddTask", () => {
  it("puts the + icon and the box in one label, so a click on the + (or the row) focuses the box", () => {
    const html = renderToStaticMarkup(createElement(AddTask, { onAdd: () => true }));
    expect(html).toMatch(/<label[^>]*>(?:(?!<\/label>).)*class="icon add-icon"(?:(?!<\/label>).)*<input[^>]*class="add-input"(?:(?!<\/label>).)*<\/label>/);
  });
});
