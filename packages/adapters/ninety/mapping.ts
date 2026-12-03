// Which Potem list a Ninety to-do belongs in, from the owner's settings.

import type { NinetyTodo } from "@potem/ninety/types";
import type { ListRef, NinetySettings } from "./ports";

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
