// Which Potem list a Ninety to-do belongs in, from the owner's settings, and
// a to-do as the record inbound syncs.

import type { NinetyComment, NinetyMilestone, NinetyRock, NinetyTodo } from "@potem/ninety/types";
import { descriptionToMarkdown } from "./markdown";
import type { ListRef, NinetySettings, Snapshot } from "./ports";
import type { FieldValues } from "./snapshot";

// A personal to-do goes to the personal list. A team to-do goes to its team's
// list when the team has a row, even a row mapped to null (the owner turned
// that team off), and to unmapped_teams only when the team has no row. null
// means the to-do isn't synced.
export function listFor(todo: NinetyTodo, s: NinetySettings): ListRef | null {
  if (todo.isPersonal) return s.personal.todos;
  const team = todo.teamId;
  if (team && Object.hasOwn(s.teams, team)) return s.teams[team].todos;
  return s.unmapped_teams;
}

// A to-do (here) or a rock or milestone (rocks.ts), as inbound syncs it.
export interface Upstream {
  snapId: string;
  kind: Snapshot["kind"];
  // The task's source.external_id: the mark without "ninety:".
  external: string;
  // The marked link's URL, which is also how an unowned task linking to it
  // is adopted; null for none (a milestone).
  url: string | null;
  // A milestone task: its rock's URL as a plain link, added once; for an
  // own rock only after the rock has a snapshot (rocks.ts says why).
  rockLink?: { url: string; rockSnapId?: string };
  // A milestone kept as a step of its rock's task.
  step?: { rockSnapId: string; sid: string };
  // A milestone: its rock's id.
  parent?: string;
  ref: ListRef | null;
  title: string;
  body: string; // Markdown
  due: string | null; // YYYY-MM-DD
  completed: boolean;
  archived: boolean;
  // When it was completed, for import_completed_days; NaN when unknown.
  doneMs: number;
  record: NinetyTodo | NinetyRock | NinetyMilestone;
  comments: NinetyComment[];
  // Hashes other than hashNinety's (a step carries only some fields).
  hashes?: FieldValues;
}

export function todoUpstream(t: NinetyTodo, s: NinetySettings): Upstream {
  return {
    snapId: `todo-${t.id}`,
    kind: "todo",
    external: t.id,
    url: `https://app.ninety.io/company/${t.companyId}/todos/${t.id}`,
    ref: listFor(t, s),
    title: t.title,
    body: descriptionToMarkdown(t.description ?? ""),
    due: /^\d{4}-\d{2}-\d{2}/.exec(t.dueDate ?? "")?.[0] ?? null,
    completed: t.completed,
    archived: t.archived,
    doneMs: Date.parse(t.completedDate ?? t.updatedDate),
    record: t,
    comments: t.comments ?? [],
  };
}
