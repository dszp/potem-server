import { describe, expect, it } from "vitest";
import { guardRelay } from "./relay-guard";

const SECRET_TEXT = "tok-made-up-secret-in-an-error-message";

describe("guardRelay", () => {
  it("passes an answer through unchanged", async () => {
    const res = new Response("{}", { status: 422 });
    const guarded = guardRelay(async () => res, () => {});
    expect(await guarded(new Request("https://adapter.internal/settings"))).toBe(res);
  });

  it("answers a generic 500 and logs only the error's name when relay throws", async () => {
    const lines: unknown[] = [];
    class Weird extends Error {
      constructor() {
        super(SECRET_TEXT);
        this.name = "WeirdError";
      }
    }
    const guarded = guardRelay(
      async () => {
        throw new Weird();
      },
      (event, fields) => lines.push({ event, fields }),
    );
    const res = await guarded(new Request("https://adapter.internal/settings"));
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: "relay_failed" });
    expect(text).not.toContain(SECRET_TEXT);
    expect(lines).toEqual([{ event: "relay_failed", fields: { error: "WeirdError" } }]);
    expect(JSON.stringify(lines)).not.toContain(SECRET_TEXT);
  });

  it("logs a thrown non-Error as unknown", async () => {
    const lines: unknown[] = [];
    const guarded = guardRelay(
      async () => {
        throw SECRET_TEXT;
      },
      (event, fields) => lines.push({ event, fields }),
    );
    expect((await guarded(new Request("https://adapter.internal/x"))).status).toBe(500);
    expect(lines).toEqual([{ event: "relay_failed", fields: { error: "unknown" } }]);
  });
});
