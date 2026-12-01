import type { FeedStep } from "./feed";
import type { Position } from "./mutation";

// To Do's manual order: an instant, where later is nearer the top. The feed
// writes keys in mixed forms (no fraction, three digits, the server's seven);
// they are read as 100-ns ticks since 1970, exactly, which a number can't hold.
//
// The client makes keys only as stand-ins while a reorder is unsent; the
// server computes the real value from the neighbours (SYNC-API 5.2). A copy
// of the Apple app's OrderKey (SyncKit Model/OrderKey.swift).

const SECOND = 10_000_000n;

/** A key as 100-ns ticks since 1970; null when unreadable. */
export function instantKey(s: string): bigint | null {
  const dot = s.indexOf(".");
  const ms = Date.parse(dot === -1 ? s : `${s.slice(0, dot)}Z`);
  if (Number.isNaN(ms)) return null;
  let t = BigInt(Math.floor(ms / 1000)) * SECOND;
  if (dot !== -1) t += BigInt(/^\d*/.exec(s.slice(dot + 1))![0].slice(0, 7).padEnd(7, "0"));
  return t;
}

/** Ticks as the server writes them: `2026-05-19T16:42:59.6090000Z`. */
export function formatKey(t: bigint): string {
  const r = ((t % SECOND) + SECOND) % SECOND; // floor, so instants before 1970 format too
  const seconds = Number((t - r) / SECOND);
  return `${new Date(seconds * 1000).toISOString().slice(0, 19)}.${r.toString().padStart(7, "0")}Z`;
}

/**
 * A key that sorts between `above` (later) and `below` (earlier): their
 * midpoint, one second below `above`, the later of one second above `below`
 * and `now`, or `now`. A missing or unreadable key counts as an open end.
 */
export function orderBetween(above: string | null, below: string | null, now: Date): string {
  const a = above === null ? null : instantKey(above);
  const b = below === null ? null : instantKey(below);
  const n = BigInt(now.getTime()) * 10_000n;
  if (a !== null && b !== null) return formatKey(b + (a - b) / 2n);
  if (a !== null) return formatKey(a - SECOND);
  if (b !== null) return formatKey(b + SECOND > n ? b + SECOND : n);
  return formatKey(n);
}

/** Latest first; a missing or unreadable key last; 0 when tied. */
export function compareKeysDesc(a: string | null, b: string | null): number {
  const x = a === null ? null : instantKey(a);
  const y = b === null ? null : instantKey(b);
  if (x !== null && y !== null) return x > y ? -1 : x < y ? 1 : 0;
  if (x !== null) return -1;
  if (y !== null) return 1;
  return 0;
}

/**
 * Where a `position` puts the moved item among `shown`, the container in
 * display order without that item: its index after insertion. Null without a
 * position, or when the neighbour it names isn't shown.
 */
export function insertionIndex(shown: readonly { id: string }[], position: Position | undefined): number | null {
  if (position === undefined) return null;
  if ("top" in position) return 0;
  if ("bottom" in position) return shown.length;
  const anchor = "after" in position ? position.after : position.before;
  const i = shown.findIndex((x) => x.id === anchor);
  if (i < 0) return null;
  return "after" in position ? i + 1 : i;
}

/** Steps as To Do shows them: ordered ones latest first, then the rest by creation. */
export function orderedSteps<S extends FeedStep>(steps: readonly S[]): S[] {
  return steps
    .map((s, i) => ({ s, i }))
    .sort((a, b) => {
      const x = a.s.created_at, y = b.s.created_at;
      const byCreated = x !== null && y !== null && x !== y ? (x < y ? -1 : 1) : 0;
      return compareKeysDesc(a.s.order, b.s.order) || byCreated || a.i - b.i;
    })
    .map(({ s }) => s);
}

/**
 * The sidebar's order for lists and groups (app/model.ts sidebarTree): latest
 * key first, ties and missing keys by name. The list overlay places stand-ins
 * by the same comparison, so a pending move lands where the sidebar shows it.
 */
export function compareSidebarOrder(a: { key: string | null; name: string }, b: { key: string | null; name: string }): number {
  return compareKeysDesc(a.key, b.key) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
}
