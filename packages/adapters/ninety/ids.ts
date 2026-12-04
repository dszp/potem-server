// The ids the Ninety adapter sends: the sid of a task it creates, and its
// mutation ids. Both must match the server's grammars (core
// sync/mutations.ts SID_RE and ID_RE; held by inbound.test.ts).

import { sha256Hex } from "../sha256";

export const ADAPTER = "ninety";

// A UUID (version 8: custom, RFC 9562) from SHA-256 of `ninety|<seed>`. The
// server takes any lowercase 8-4-4-4-12 hex sid; the version and variant bits
// only keep it a well-formed UUID.
export function uuidFrom(seed: string): string {
  const h = sha256Hex(`${ADAPTER}|${seed}`).slice(0, 32).split("");
  h[12] = "8";
  h[16] = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  const s = h.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

// The sid of the task a create makes for a snapshot id.
export const createdSid = (snapId: string): string => uuidFrom(snapId);
export const mutationId = (snapId: string, counter: number): string => `${ADAPTER}-${snapId}-${counter}`;

// A snapshot's mutation ids carry its form: a milestone kept as a step and
// the same milestone later kept as a task (its rock reassigned) share a
// snapshot id but not a counter, so the step's ids must never come back.
export const snapMutationId = (s: { id: string; step?: string }, counter: number): string => mutationId(`${s.id}${s.step ? "-step" : ""}`, counter);

// Meta keys per snapshot: the mutations stored before sending, and the
// record of refused fixed ids (inbound.ts Rejection).
export const pendingKey = (snapId: string) => `pending:${snapId}`;
export const rejectionsKey = (snapId: string) => `rejections:${snapId}`;

// The adapter's own state (AdapterStateName), kept in meta; "off" when unset.
export const STATE_META = "state";
