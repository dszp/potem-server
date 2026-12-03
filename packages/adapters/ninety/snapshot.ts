// Per-field hashes for snapshots (the Snapshot type is in ports.ts).
//
// Each field is reduced to a canonical string, then hashed (SHA-256, hex).
// Ninety's side and Potem's side use the same canonical forms, so a to-do and
// the task the adapter made from it hash the same:
//
//   title     whitespace runs collapsed to one space, trimmed.
//   body      Markdown: Ninety's HTML description through htmlToMarkdown;
//             Potem's body as is when its type is text, through
//             htmlToMarkdown when it is html, "" when there is none. Then line
//             endings to \n, trailing spaces and tabs removed from each line,
//             three or more newlines to two, trimmed.
//   due       YYYY-MM-DD: the first ten characters of Ninety's dueDate, or
//             Potem's due; "" for none.
//   completed "1" or "0": Ninety's completed (isDone for a milestone);
//             Potem's status === "completed" (inProgress and waitingOnOthers
//             are both "0").
//   comments  JSON of [author, at, edited_at, text] per comment, in the order
//             given; Potem's come from source.comments.
//
// The body normalisation is what lets outbound (Task 17) treat a body the
// server rewrote (line endings, spacing, an html body Graph returned for
// text) as unchanged: only a change to the canonical Markdown is an edit.
// Snapshots store Potem's hashes as read back from the feed, never as sent.

import type { NinetyMilestone, NinetyRock, NinetyTodo } from "@potem/ninety/types";
import { sha256Hex } from "../sha256";
import { htmlToMarkdown } from "./markdown";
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
  return JSON.stringify(cs.map((c) => [c.author, c.at, c.edited_at ?? null, c.text]));
}

export function canonicalNinety(t: NinetyTodo | NinetyRock | NinetyMilestone, comments: readonly FeedComment[]): FieldValues {
  const done = "isDone" in t ? t.isDone : t.completed;
  return {
    title: canonicalTitle(t.title),
    body: canonicalNote(htmlToMarkdown(t.description ?? "")),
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

const hashAll = (v: FieldValues): FieldValues =>
  Object.fromEntries(SNAPSHOT_FIELDS.map((f) => [f, sha256Hex(v[f])])) as FieldValues;

export function hashNinety(t: NinetyTodo | NinetyRock | NinetyMilestone, comments: readonly FeedComment[]): FieldValues {
  return hashAll(canonicalNinety(t, comments));
}

export function hashPotem(t: FeedTask): FieldValues {
  return hashAll(canonicalPotem(t));
}

// The fields whose hashes differ, in SNAPSHOT_FIELDS order.
export function changed(a: FieldValues, b: FieldValues): SyncedField[] {
  return SNAPSHOT_FIELDS.filter((f) => a[f] !== b[f]);
}
