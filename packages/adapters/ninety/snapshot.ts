// Per-field hashes for snapshots (the Snapshot type is in ports.ts).
//
// Each field is reduced to a canonical string, then hashed (SHA-256, hex).
// Ninety's side and Potem's side use the same canonical forms, so a to-do and
// the task the adapter made from it hash the same:
//
//   title     whitespace runs collapsed to one space, trimmed.
//   body      Markdown: Ninety's description through descriptionToMarkdown
//             (HTML converted, plain text escaped with its lines kept);
//             Potem's body as is when its type is text, through
//             htmlToMarkdown when it is html, "" when there is none. Then line
//             endings to \n, trailing spaces and tabs removed from each line,
//             three or more newlines to two, trimmed.
//   due       YYYY-MM-DD: the first ten characters of Ninety's dueDate, or
//             Potem's due; "" for none.
//   completed "1" or "0": Ninety's completed (isDone for a milestone);
//             Potem's status === "completed" (inProgress and waitingOnOthers
//             are both "0").
//   comments  JSON of [author, at, edited_at, text] per comment, sorted by
//             at, author, text, edited_at, so the order a reader returns them
//             in doesn't count as a change; Potem's come from source.comments.
//
// What makes "a body the server rewrote plans nothing" hold for outbound
// (Task 17) is the readback rule: a snapshot's Potem hashes are taken from the
// task as the feed returns it after the adapter's write, never from what the
// adapter sent, so any rewrite the server or Graph makes is already in the
// baseline. The canonical form only absorbs line endings and spacing (and an
// html body with the same content), so those don't count as edits either.

import type { NinetyMilestone, NinetyRock, NinetyTodo } from "@potem/ninety/types";
import { sha256Hex } from "../sha256";
import { descriptionToMarkdown, htmlToMarkdown } from "./markdown";
import type { FeedComment, FeedTask, SyncedField } from "./ports";

export const SNAPSHOT_FIELDS: readonly SyncedField[] = ["title", "body", "due", "completed", "comments"];
export type FieldValues = Record<SyncedField, string>;

export function canonicalTitle(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function canonicalNote(md: string): string {
  return md
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function canonicalDue(s: string | null | undefined): string {
  return /^\d{4}-\d{2}-\d{2}/.exec(s ?? "")?.[0] ?? "";
}

function canonicalComments(cs: readonly FeedComment[]): string {
  const key = (c: FeedComment) => [c.at, c.author, c.text, c.edited_at ?? ""];
  const order = (a: FeedComment, b: FeedComment) => {
    const ka = key(a);
    const kb = key(b);
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] < kb[i] ? -1 : 1;
    return 0;
  };
  return JSON.stringify([...cs].sort(order).map((c) => [c.author, c.at, c.edited_at ?? null, c.text]));
}

export function canonicalNinety(t: NinetyTodo | NinetyRock | NinetyMilestone, comments: readonly FeedComment[]): FieldValues {
  const done = "isDone" in t ? t.isDone : t.completed;
  return {
    title: canonicalTitle(t.title),
    body: canonicalNote(descriptionToMarkdown(t.description ?? "")),
    due: canonicalDue(t.dueDate),
    completed: done ? "1" : "0",
    comments: canonicalComments(comments),
  };
}

export function canonicalPotem(t: FeedTask): FieldValues {
  const body = t.body === null ? "" : t.body.type.toLowerCase() === "html" ? htmlToMarkdown(t.body.content) : t.body.content;
  return {
    title: canonicalTitle(t.title),
    body: canonicalNote(body),
    due: canonicalDue(t.due),
    completed: t.status === "completed" ? "1" : "0",
    comments: canonicalComments(t.source?.comments ?? []),
  };
}

// Hashes canonical values field by field.
export const hashValues = (v: FieldValues): FieldValues =>
  Object.fromEntries(SNAPSHOT_FIELDS.map((f) => [f, sha256Hex(v[f])])) as FieldValues;

export function hashNinety(t: NinetyTodo | NinetyRock | NinetyMilestone, comments: readonly FeedComment[]): FieldValues {
  return hashValues(canonicalNinety(t, comments));
}

export function hashPotem(t: FeedTask): FieldValues {
  return hashValues(canonicalPotem(t));
}

// The fields whose hashes differ, in SNAPSHOT_FIELDS order.
export function changed(a: FieldValues, b: FieldValues): SyncedField[] {
  return SNAPSHOT_FIELDS.filter((f) => a[f] !== b[f]);
}
