import { describe, expect, it, vi } from "vitest";
import { openAttachment, saveMadeFile } from "./download.ts";

describe("openAttachment", () => {
  it("makes sure the session is fresh before the download starts", async () => {
    const order: string[] = [];
    const session = {
      ensureFresh: vi.fn(async () => {
        order.push("ensureFresh");
        return true;
      }),
    };
    await openAttachment(session, "/bff/api/attachments/A_1", "a.pdf", (href, name) => order.push(`save ${href} ${name}`));
    expect(order).toEqual(["ensureFresh", "save /bff/api/attachments/A_1 a.pdf"]);
  });

  it("doesn't start the download when the session is over", async () => {
    const save = vi.fn();
    await openAttachment({ ensureFresh: async () => false }, "/bff/api/attachments/A_1", "a.pdf", save);
    expect(save).not.toHaveBeenCalled();
  });

  it("still starts the download when the check can't reach the BFF", async () => {
    const save = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await openAttachment(
      {
        ensureFresh: async () => {
          throw new TypeError("offline");
        },
      },
      "/bff/api/attachments/A_1",
      "a.pdf",
      save,
    );
    expect(save).toHaveBeenCalledWith("/bff/api/attachments/A_1", "a.pdf");
    warn.mockRestore();
  });
});

describe("saveMadeFile", () => {
  it("saves the parts, joined, through a Blob URL under the name, and revokes the URL a minute later", async () => {
    const blobs: Blob[] = [];
    const urls = {
      createObjectURL: vi.fn((b: Blob) => (blobs.push(b), "blob:https://web.example.com/1")),
      revokeObjectURL: vi.fn(),
    };
    const save = vi.fn();
    const timers: Array<{ fn: () => void; ms: number }> = [];
    saveMadeFile(save, urls, (fn, ms) => timers.push({ fn, ms }))("Potem Tasks 2026-11-28.json", ['{"a":', "1}"], "application/json");
    expect(save).toHaveBeenCalledWith("blob:https://web.example.com/1", "Potem Tasks 2026-11-28.json");
    expect(blobs[0]!.type).toBe("application/json");
    expect(await blobs[0]!.text()).toBe('{"a":1}');
    expect(urls.revokeObjectURL).not.toHaveBeenCalled();
    expect(timers.map((t) => t.ms)).toEqual([60_000]);
    timers[0]!.fn();
    expect(urls.revokeObjectURL).toHaveBeenCalledWith("blob:https://web.example.com/1");
  });
});
