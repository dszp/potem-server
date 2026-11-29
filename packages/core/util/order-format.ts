// The one form of every order value the index stores and the feed sends
// (docs/SYNC-API.md section 4.10): UTC, seven fractional digits, "Z", e.g.
// 2026-11-28T23:10:17.0000000Z. Substrate sends up to seven digits, To Do
// keeps CommittedOrder to whole seconds, and Date#toISOString gives three; in
// mixed forms text order disagrees with time order ("…:17.5Z" sorts before
// "…:17Z"), and both the server's SQL and the clients sort these as text.
//
// Exact: the fraction is copied as digits, never through a Date (which keeps
// milliseconds only). An offset is whole minutes, so it moves the seconds part
// alone. A value that isn't a full date-time is returned unchanged.

const ORDER_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|[+-]\d{2}:\d{2})?$/;

export const ORDER_FRACTION_DIGITS = 7;

export function normalizeOrder(value: string): string {
  const m = ORDER_RE.exec(value);
  if (!m) return value;
  const [, y, mo, d, h, mi, s, frac = "", zone = "Z"] = m;
  const ms = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
  const check = new Date(ms);
  // Reject what Date.UTC would roll over (month 13, second 99, Feb 30).
  if (
    check.getUTCFullYear() !== +y || check.getUTCMonth() !== +mo - 1 || check.getUTCDate() !== +d ||
    check.getUTCHours() !== +h || check.getUTCMinutes() !== +mi || check.getUTCSeconds() !== +s
  ) {
    return value;
  }
  let utc = ms;
  if (zone !== "Z" && zone !== "z") {
    const sign = zone[0] === "-" ? -1 : 1;
    utc -= sign * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6))) * 60_000;
  }
  const whole = new Date(utc).toISOString().slice(0, 19);
  return `${whole}.${frac.padEnd(ORDER_FRACTION_DIGITS, "0").slice(0, ORDER_FRACTION_DIGITS)}Z`;
}

// For nullable columns: null and undefined pass through.
export function normalizeOrderOrNull<T extends string | null | undefined>(value: T): T {
  return (typeof value === "string" ? normalizeOrder(value) : value) as T;
}
