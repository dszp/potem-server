// The Ninety teams the owner's token can see, by name, for the settings form:
// the `teams` group lists one row per team instead of asking for a typed id.
// Read when a token is saved (inside the token check) and again by a pass at
// most once an hour; the form itself never calls Ninety.

import { NinetyError, type NinetyClient } from "@potem/ninety/client";
import type { AdapterStore, SchemaRow } from "./ports";

export const TEAMS_META = "ninety_teams";
export const TEAMS_REFRESH_MS = 60 * 60_000;
const NAME_MAX = 255;

export interface SeenTeams {
  at: string; // ISO time of the read
  teams: { id: string; name: string }[];
}

export async function readTeams(store: AdapterStore): Promise<SeenTeams | null> {
  const raw = await store.getMeta(TEAMS_META);
  return raw ? (JSON.parse(raw) as SeenTeams) : null;
}

export async function rememberTeams(store: AdapterStore, teams: { id: string; name: string }[], now: Date): Promise<void> {
  const clean = teams.map((t) => ({ id: t.id, name: [...(t.name ?? "").trim()].slice(0, NAME_MAX).join("") || t.id }));
  await store.putMeta(TEAMS_META, JSON.stringify({ at: now.toISOString(), teams: clean } satisfies SeenTeams));
}

// A pass's refresh: skipped while the stored list is younger than an hour.
// A failed read keeps the old list; the next pass tries again.
export async function refreshTeams(store: AdapterStore, ninety: NinetyClient, now: Date): Promise<void> {
  const seen = await readTeams(store);
  if (seen && now.getTime() - Date.parse(seen.at) < TEAMS_REFRESH_MS) return;
  try {
    await rememberTeams(store, await ninety.teams(), now);
  } catch (e) {
    if (!(e instanceof NinetyError)) throw e;
  }
}

// The form's rows: every team the token sees, by name, then every mapped team
// it doesn't (so the owner can clear it). Before any read, a mapped team is
// shown by its id alone.
export function teamRows(seen: SeenTeams | null, mapped: string[]): SchemaRow[] {
  const byName = [...(seen?.teams ?? [])].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const rows: SchemaRow[] = byName.map((t) => ({ key: t.id, label: t.name }));
  const known = new Set(rows.map((r) => r.key));
  for (const id of [...mapped].sort()) {
    if (!known.has(id)) rows.push({ key: id, label: seen ? `${id} (not found in Ninety)` : id });
  }
  return rows;
}
