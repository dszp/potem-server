// The mark grammar for a linked resource's external_id: `<adapter id>:<id in that adapter>`.
//
// Ownership is the task_source row, never the mark: the link's external_id is the visible
// copy of it and the recovery key if the row is lost. parseMark is syntax only and must not
// be used to decide that a task or link belongs to an adapter. No survey of existing links
// runs in the build (owner gate G2).

import { ADAPTER_ID_PATTERN, AdaptersConfigError, parseAdapters, type AdapterEntry } from "./registry";

export const MARK_RE = /^([a-z][a-z0-9_]{1,31}):(.{1,200})$/;

export function parseMark(externalId: string | null): { adapter: string; external_id: string } | null {
  if (externalId === null) return null;
  const m = MARK_RE.exec(externalId);
  return m ? { adapter: m[1]!, external_id: m[2]! } : null;
}

export function formatMark(adapter: string, externalId: string): string {
  return `${adapter}:${externalId}`;
}

// True when v starts with a configured adapter id and a colon. Ids are lowercase by grammar,
// but a value differing only by case or leading whitespace ("Ninety:x") counts too, so a
// look-alike cannot pass a refusal by capitalisation.
export function isReservedExternalId(v: string, adapters: readonly AdapterEntry[]): boolean {
  const s = v.trimStart();
  const colon = s.indexOf(":");
  if (colon < 0) return false;
  const prefix = s.slice(0, colon).toLowerCase();
  return adapters.some((a) => a.id === prefix);
}

// Whether `writer` may not store `v` as a link's external_id: v carries a
// configured adapter's prefix, and the writer isn't that adapter writing its own
// (writer is the adapter's id, or undefined for the owner: the apps, MCP, link
// rules). With no adapters configured nothing is reserved.
export function refusesExternalId(v: string | null | undefined, adapters: readonly AdapterEntry[], writer?: string): boolean {
  if (v == null) return false;
  if (writer !== undefined && v.startsWith(`${writer}:`)) return false;
  return isReservedExternalId(v, adapters);
}

// refusesExternalId over the raw ADAPTERS value, for the link guards. When the
// value doesn't parse, which prefixes are adapters can't be known, so a value
// shaped like `<id>:...` (any adapter id's grammar, case and leading
// whitespace ignored) is refused, and nothing else is: a broken ADAPTERS must
// not stop the owner's ordinary links, nor let a look-alike mark through.
export function externalIdRefused(rawAdapters: string | undefined, v: string | null | undefined, writer?: string): boolean {
  if (v == null) return false;
  try {
    return refusesExternalId(v, parseAdapters(rawAdapters), writer);
  } catch (e) {
    if (!(e instanceof AdaptersConfigError)) throw e;
    if (writer !== undefined && v.startsWith(`${writer}:`)) return false;
    const s = v.trimStart();
    const colon = s.indexOf(":");
    return colon > 0 && ADAPTER_ID_PATTERN.test(s.slice(0, colon).toLowerCase());
  }
}
