// How a mutation's result reads: applied, rejected (with the error), or
// neither (failed, not tried), which is sent again later.

import type { MutationResult } from "./ports";

export type Outcome = { ok: true } | { ok: false; rejected: string | null };

// A `duplicate` carries the stored result, which may be a rejection.
export function outcome(r: MutationResult | undefined): Outcome {
  if (!r) return { ok: false, rejected: null };
  if (r.status === "applied") return { ok: true };
  if (r.status === "duplicate") {
    const inner = r.result as { status?: unknown; error?: unknown } | null;
    if (inner && inner.status === "rejected") return { ok: false, rejected: typeof inner.error === "string" ? inner.error : "rejected" };
    return { ok: true };
  }
  if (r.status === "rejected") return { ok: false, rejected: r.error };
  return { ok: false, rejected: null };
}

export function errorCode(e: string): string {
  return e.split(":")[0];
}
