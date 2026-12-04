// The ids the Ninety adapter sends: the sid of a task it creates, and its
// mutation ids. Both must match the server's grammars (core
// sync/mutations.ts SID_RE and ID_RE; held by inbound.test.ts).

import { sha256Hex } from "../sha256";

export const ADAPTER = "ninety";

// A UUID (version 8: custom, RFC 9562) from SHA-256 of `ninety|<seed>`. The
// server takes any lowercase 8-4-4-4-12 hex sid; the version and variant bits
// only keep it a well-formed UUID.
//
// `salt` is the install id (installSalt): created sids and the fixed mutation
// ids are derived from the snapshot id alone, so without it a second install
// (remove, then enable again) would re-send ids the server has already
// answered, and its creates would come back `duplicate` for tasks that were
// since deleted. An install that has no install id (one made before it
// existed) keeps the empty salt, and so the ids it already used.
export function uuidFrom(seed: string, salt = ""): string {
  const h = sha256Hex(`${ADAPTER}|${salt ? `${salt}|` : ""}${seed}`).slice(0, 32).split("");
  h[12] = "8";
  h[16] = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  const s = h.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

// The sid of the task a create makes for a snapshot id.
export const createdSid = (snapId: string, salt = ""): string => uuidFrom(snapId, salt);
// The salt, when there is one, comes right after the kind ("ninety-create-")
// or after "ninety-": no unsalted id has twelve hex digits in that place (the
// words there are todo, rock, milestone, create, adopt, list, warning, remove
// and a snapshot id).
const salted = (kind: string, salt: string) => (salt ? `${ADAPTER}-${kind}${salt}-` : `${ADAPTER}-${kind}`);
export const mutationId = (snapId: string, counter: number, salt = ""): string => `${salt ? `${ADAPTER}-${salt}-` : `${ADAPTER}-`}${snapId}-${counter}`;
// The fixed ids of a create and an adoption; `suffix` is "-r<n>" after a refusal (and "-step" for a step).
export const createId = (snapId: string, suffix: string, salt = ""): string => `${salted("create-", salt)}${snapId}${suffix}`;
export const adoptId = (snapId: string, suffix: string, salt = ""): string => `${salted("adopt-", salt)}${snapId}${suffix}`;

// A snapshot's mutation ids carry its form: a milestone kept as a step and
// the same milestone later kept as a task (its rock reassigned) share a
// snapshot id but not a counter, so the step's ids must never come back.
export const snapMutationId = (s: { id: string; step?: string }, counter: number, salt = ""): string => mutationId(`${s.id}${s.step ? "-step" : ""}`, counter, salt);

// Meta keys per snapshot: the mutations stored before sending, and the
// record of refused fixed ids (inbound.ts Rejection).
export const pendingKey = (snapId: string) => `pending:${snapId}`;
export const rejectionsKey = (snapId: string) => `rejections:${snapId}`;

// The adapter's own state (AdapterStateName), kept in meta; "off" when unset.
export const STATE_META = "state";

// The install id: made when an enable starts a fresh install, kept in meta
// (so the store's wipe() takes it with everything else) and read as the empty
// salt where an install has none.
export const INSTALL_ID_META = "install_id";
export async function installSalt(store: { getMeta(k: string): Promise<string | null> }): Promise<string> {
  const v = await store.getMeta(INSTALL_ID_META);
  return v !== null && /^[0-9a-f]{12}$/.test(v) ? v : "";
}
