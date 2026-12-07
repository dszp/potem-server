// Whose Ninety token this is. The public API has no "me" route, so the owner
// enters the email they sign in with (settings `ninety_email`): GET
// /users?email= must name exactly one user, and the caller's own to-dos
// (queryTodos with no filter returns only the caller's) must all carry that
// user's id and one company. The pair is stored when a token is accepted and
// checked again on every tick: a token for another account would otherwise
// read as every to-do reassigned, and deletions would follow.

import { NinetyError, type NinetyClient } from "@potem/ninety/client";
import type { NinetyTeam, NinetyTodo } from "@potem/ninety/types";
import type { AdapterStore } from "./ports";

export interface Identity {
  userId: string;
  // null while the caller has no to-dos to read it from.
  companyId: string | null;
}

// token_refused: Ninety answered 401. identity_unknown: the email doesn't
// name exactly one user. identity_mismatch: the caller's to-dos aren't that
// user's, or a tick found another account than the stored one.
// identity_unavailable: Ninety couldn't answer (5xx, network, 429, a bad
// body); nothing changes and the next tick asks again.
export type IdentityError = "token_refused" | "identity_unknown" | "identity_mismatch" | "identity_unavailable";

export const IDENTITY_META = "identity";

// The caller's to-dos: team ones (a query without isPersonal returns only
// those) and personal ones (isPersonal: true), once each by id.
export async function readOwnTodos(ninety: NinetyClient): Promise<NinetyTodo[]> {
  const [team, personal] = [await ninety.queryTodos({}), await ninety.queryTodos({ isPersonal: true })];
  return [...new Map([...team, ...personal].map((t) => [t.id, t])).values()];
}

const TRANSIENT = new Set(["server", "network", "rate_limited", "bad_response"]);

function mapError(e: unknown): { error: IdentityError } {
  if (!(e instanceof NinetyError)) throw e;
  if (e.code === "unauthorized") return { error: "token_refused" };
  if (TRANSIENT.has(e.code)) return { error: "identity_unavailable" };
  return { error: "identity_unknown" };
}

// `todos`: the caller's to-dos when this tick has already read them.
export async function resolveIdentity(ninety: NinetyClient, email: string, todos?: NinetyTodo[]): Promise<Identity | { error: IdentityError }> {
  const want = email.trim().toLowerCase();
  if (want === "") return { error: "identity_unknown" };
  let users;
  try {
    users = await ninety.usersByEmail(email.trim());
  } catch (e) {
    return mapError(e);
  }
  // Ninety may match the email in any case; a user whose address differs, or
  // who has none, isn't the owner.
  const match = users.filter((u) => u.primaryEmail?.trim().toLowerCase() === want);
  if (match.length !== 1) return { error: "identity_unknown" };
  const userId = match[0].id;
  if (todos === undefined) {
    try {
      todos = await readOwnTodos(ninety);
    } catch (e) {
      return mapError(e);
    }
  }
  // With no to-dos of their own nothing here confirms the user beyond the
  // email; the deletion pass then still checks each gone to-do's owner by
  // id (gone.ts), so a wrong user can't delete through an empty list.
  const companies = new Set(todos.map((t) => t.companyId));
  if (todos.some((t) => t.userId !== userId) || companies.size > 1) return { error: "identity_mismatch" };
  return { userId, companyId: companies.size === 1 ? [...companies][0] : null };
}

async function stored(store: AdapterStore): Promise<Identity | null> {
  const raw = await store.getMeta(IDENTITY_META);
  return raw ? (JSON.parse(raw) as Identity) : null;
}

// Same account: the same user, and the same company when both are known.
function same(a: Identity, b: Identity): boolean {
  return a.userId === b.userId && (a.companyId === null || b.companyId === null || a.companyId === b.companyId);
}

// Resolves, compares with the stored pair, and stores it (filling in a
// company learned since). `other` is the error a different account gets.
async function check<E extends string>(store: AdapterStore, found: Identity | { error: IdentityError }, other: E): Promise<{ identity: Identity } | { error: IdentityError | E }> {
  if ("error" in found) return found;
  const was = await stored(store);
  if (was && !same(was, found)) return { error: other };
  const identity = { userId: found.userId, companyId: found.companyId ?? was?.companyId ?? null };
  if (!was || was.companyId !== identity.companyId) await store.putMeta(IDENTITY_META, JSON.stringify(identity));
  return { identity };
}

// A settings PUT with a new token: another account than the stored one is
// token_other_user (422 on the token field); removal is the way to switch.
// Nothing is stored: the caller stores the identity with rememberIdentity
// once the settings it goes with are saved, so a save refused as stale
// leaves none behind.
// Also reads the teams the token sees, for the settings form (teams.ts).
export async function acceptToken(
  ninety: NinetyClient,
  store: AdapterStore,
  email: string,
): Promise<{ identity: Identity; teams: NinetyTeam[] } | { error: IdentityError | "token_other_user" }> {
  const found = await resolveIdentity(ninety, email);
  if ("error" in found) return found;
  const was = await stored(store);
  if (was && !same(was, found)) return { error: "token_other_user" };
  let teams: NinetyTeam[];
  try {
    teams = await ninety.teams();
  } catch (e) {
    return mapError(e);
  }
  return { identity: { userId: found.userId, companyId: found.companyId ?? was?.companyId ?? null }, teams };
}

// Stores what acceptToken accepted.
export async function rememberIdentity(store: AdapterStore, identity: Identity): Promise<void> {
  await store.putMeta(IDENTITY_META, JSON.stringify(identity));
}

// Each tick: another account stops the sync (state error) and deletes nothing.
export async function checkTickIdentity(ninety: NinetyClient, store: AdapterStore, email: string, todos: NinetyTodo[]) {
  return check(store, await resolveIdentity(ninety, email, todos), "identity_mismatch" as const);
}
