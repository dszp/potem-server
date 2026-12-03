// The stored form of an adapter's comments (task_source.comments) is bounded
// as a whole: every field counts toward the 32 KiB, and each field is bounded
// on its own when parsed.
import { describe, it, expect } from "vitest";
import { capComments, parseSourceComments, MAX_COMMENT_BYTES } from "@potem/core/adapters/comments";

const at = (i: number) => new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString();
const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).byteLength;

describe("adapter comments", () => {
  it("an author longer than 200 characters is refused", () => {
    expect(parseSourceComments([{ author: "a".repeat(200), at: at(0), edited_at: null, text: "t" }])).not.toBeNull();
    expect(parseSourceComments([{ author: "a".repeat(201), at: at(0), edited_at: null, text: "t" }])).toBeNull();
  });

  it("the byte budget counts each serialized comment, not only its text", () => {
    // 200 three-byte characters: legal, and 50 of them exceed 32 KiB stored.
    const author = "€".repeat(200);
    const comments = Array.from({ length: 50 }, (_, i) => ({ author, at: at(i), edited_at: at(i), text: "x" }));
    expect(parseSourceComments(comments)).not.toBeNull();
    const { kept, dropped } = capComments(comments);
    expect(bytes(kept)).toBeLessThanOrEqual(MAX_COMMENT_BYTES);
    expect(dropped).toBeGreaterThan(0);
    expect(kept.at(-1)?.at).toBe(at(49));
  });

  it("at and edited_at must be ISO timestamps of bounded length", () => {
    const long = `2026-12-01T00:00:00.${"0".repeat(100)}Z`;
    expect(parseSourceComments([{ author: "a", at: long, edited_at: null, text: "t" }])).toBeNull();
    expect(parseSourceComments([{ author: "a", at: at(0), edited_at: long, text: "t" }])).toBeNull();
    expect(parseSourceComments([{ author: "a", at: "2026-12-01T00:00:00.123+02:00", edited_at: null, text: "t" }])).not.toBeNull();
  });
});
