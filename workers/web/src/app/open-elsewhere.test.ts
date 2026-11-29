import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { OpenElsewhere } from "./views/OpenElsewhere.tsx";

describe("OpenElsewhere", () => {
  it("says Potem is open in another tab and offers Use here", () => {
    const html = renderToStaticMarkup(createElement(OpenElsewhere, { onUseHere: async () => {} }));
    expect(html).toContain("<p>Potem is open in another tab.</p>");
    expect(html).toContain('<button type="button">Use here</button>');
  });
});
