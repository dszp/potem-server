import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import type { NinetyMilestone, NinetyRock, NinetyTodo } from "@potem/ninety/types";
import type { FeedComment, FeedTask } from "./ports";
import { canonicalNinety, canonicalPotem, changed, hashNinety, hashPotem, SNAPSHOT_FIELDS } from "./snapshot";
import { sha256Hex } from "../sha256";

const todo: NinetyTodo = {
  id: "bbbbbbbbbbbbbbbbbbbbbbb1",
  title: "  Call   Pat  ",
  description: "<p>Ask about the <strong>renewal</strong>.</p><ul><li>price</li></ul>",
  dueDate: "2026-12-10T00:00:00.000Z",
  isPersonal: false,
  completed: false,
  archived: false,
  teamId: "aaaaaaaaaaaaaaaaaaaaaaa1",
  userId: "ccccccccccccccccccccccc1",
  companyId: "ddddddddddddddddddddddd1",
  createdDate: "2026-12-01T12:00:00.000Z",
  updatedDate: "2026-12-01T12:00:00.000Z",
};

const comments: FeedComment[] = [{ author: "Pat Example", at: "2026-12-02T09:00:00.000Z", edited_at: null, text: "Sent the quote." }];

function task(over: Partial<FeedTask>): FeedTask {
  return {
    list_id: "11111111-1111-4111-8111-111111111111",
    title: "Call Pat",
    status: "notStarted",
    body: { type: "text", content: "Ask about the **renewal**.\n\n- price" },
    importance: "normal",
    categories: [],
    due: "2026-12-10",
    start: null,
    reminder: { on: false, at: null },
    completed_at: null,
    recurrence: null,
    created_at: null,
    modified_at: null,
    order: null,
    my_day: { committed_day: null, committed_order: null, postponed_day: null },
    subresources_complete: true,
    steps: [],
    links: [],
    attachments: [],
    source: {
      adapter: "ninety",
      external_id: "todo-bbbbbbbbbbbbbbbbbbbbbbb1",
      url: null,
      name: "Ninety.io",
      comments,
      comments_dropped: 0,
      body_unreadable: false,
    },
    ...over,
  };
}

describe("snapshot hashes", () => {
  it("sha256Hex matches the standard vectors", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("a".repeat(1000))).toBe("41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3");
    // Block-boundary lengths and multi-byte text, against node:crypto.
    for (const s of ["é", "日本語 ✓", ...[55, 56, 63, 64, 65, 119, 120].map((n) => "x".repeat(n))]) {
      expect(sha256Hex(s), s).toBe(createHash("sha256").update(s, "utf8").digest("hex"));
    }
  });

  it("a to-do and the task made from it hash the same, field by field", () => {
    // The two sides are compared only with themselves, but sharing a
    // canonical form keeps the baseline readable and makes this check possible.
    expect(canonicalNinety(todo, comments)).toEqual(canonicalPotem(task({})));
    expect(hashNinety(todo, comments)).toEqual(hashPotem(task({})));
  });

  it("changed of identical hashes is empty", () => {
    expect(changed(hashNinety(todo, comments), hashNinety(structuredClone(todo), structuredClone(comments)))).toEqual([]);
  });

  it("changed reports only changed fields", () => {
    const before = hashNinety(todo, comments);
    expect(changed(before, hashNinety({ ...todo, title: "Call Sam" }, comments))).toEqual(["title"]);
    expect(changed(before, hashNinety({ ...todo, completed: true, dueDate: null }, comments))).toEqual(["due", "completed"]);
    expect(changed(before, hashNinety(todo, [...comments, { ...comments[0], text: "And again." }]))).toEqual(["comments"]);
    expect(changed(before, hashNinety({ ...todo, description: "<p>Other</p>" }, comments))).toEqual(["body"]);
    expect(SNAPSHOT_FIELDS).toEqual(["title", "body", "due", "completed", "comments"]);
  });

  it("a body the server rewrote without changing its text hashes the same", () => {
    const base = hashPotem(task({}));
    // Line endings, trailing spaces, extra blank lines, an HTML body with the same content.
    for (const body of [
      { type: "text", content: "Ask about the **renewal**.\r\n\r\n- price\r\n" },
      { type: "text", content: "\nAsk about the **renewal**.   \n\n\n\n- price  \n\n" },
      { type: "html", content: "<p>Ask about the <b>renewal</b>.</p><ul><li>price</li></ul>" },
    ]) {
      expect(changed(base, hashPotem(task({ body })))).toEqual([]);
    }
    expect(changed(base, hashPotem(task({ body: { type: "text", content: "Ask about the renewal." } })))).toEqual(["body"]);
    expect(hashPotem(task({ body: null })).body).toBe(hashPotem(task({ body: { type: "text", content: "" } })).body);
  });

  it("comments hash the same in any order", () => {
    const more: FeedComment[] = [
      ...comments,
      { author: "Sam Example", at: "2026-12-01T09:00:00.000Z", edited_at: null, text: "First." },
      { author: "Alex Example", at: "2026-12-02T09:00:00.000Z", edited_at: "2026-12-02T10:00:00.000Z", text: "Same time." },
    ];
    const a = hashNinety(todo, more);
    expect(hashNinety(todo, [...more].reverse())).toEqual(a);
    expect(hashNinety(todo, [more[1], more[2], more[0]])).toEqual(a);
    expect(hashNinety(todo, more.slice(1)).comments).not.toBe(a.comments);
  });

  it("a plain-text description keeps its lines", () => {
    expect(canonicalNinety({ ...todo, description: "one\r\ntwo &amp; - three" }, []).body).toBe("one\ntwo &amp; - three");
  });

  it("status other than completed is not completed, and comments come from source", () => {
    const base = hashPotem(task({}));
    expect(changed(base, hashPotem(task({ status: "inProgress" })))).toEqual([]);
    expect(changed(base, hashPotem(task({ status: "completed" })))).toEqual(["completed"]);
    expect(changed(base, hashPotem(task({ source: null })))).toEqual(["comments"]);
  });

  it("hashes rocks and milestones", () => {
    const rock: NinetyRock = {
      id: "eeeeeeeeeeeeeeeeeeeeeee1",
      userId: "ccccccccccccccccccccccc1",
      teamId: "aaaaaaaaaaaaaaaaaaaaaaa1",
      companyId: "ddddddddddddddddddddddd1",
      title: "Example rock",
      archived: false,
      deleted: false,
      completed: true,
      dueDate: "2027-03-31T00:00:00.000Z",
      statusCode: "DONE",
    };
    const milestone: NinetyMilestone = {
      id: "fffffffffffffffffffffff1",
      rockId: rock.id,
      companyId: rock.companyId,
      teamId: rock.teamId,
      userId: rock.userId,
      title: "Example milestone",
      dueDate: "2027-01-15T00:00:00.000Z",
      isDone: false,
      isDeleted: false,
    };
    expect(canonicalNinety(rock, [])).toEqual({ title: "Example rock", body: "", due: "2027-03-31", completed: "1", comments: "[]" });
    expect(canonicalNinety(milestone, [])).toMatchObject({ due: "2027-01-15", completed: "0" });
  });
});
