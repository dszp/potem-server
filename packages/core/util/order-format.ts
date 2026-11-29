// The one form of every order value the index stores and the feed sends
// (docs/SYNC-API.md section 4.10): UTC, seven fractional digits, "Z", e.g.
// 2026-11-28T23:10:17.0000000Z. Substrate sends up to seven digits, To Do
// keeps CommittedOrder to whole seconds, and Date#toISOString gives three; in
// mixed forms text order disagrees with time order ("…:17.5Z" sorts before
// "…:17Z"), and both the server's SQL and the clients sort these as text.
//
// Exact: the fraction is copied as digits, never through a Date (which keeps
// milliseconds only). An offset is whole minutes, so it moves the seconds part
// alone. A few other ISO shapes are converted at millisecond precision
// (fromDate); anything else is returned unchanged.

const ORDER_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|[+-]\d{2}:\d{2})?$/;

export const ORDER_FRACTION_DIGITS = 7;

export function normalizeOrder(value: string): string {
  const m = ORDER_RE.exec(value);
  if (!m) return fromDate(value);
  const [, y, mo, d, h, mi, s, frac = "", zone = "Z"] = m;
  // setUTCFullYear, not Date.UTC, which reads years 0-99 as 1900-1999.
  const at = new Date(0);
  at.setUTCFullYear(+y, +mo - 1, +d);
  at.setUTCHours(+h, +mi, +s, 0);
  // Reject what Date would roll over (month 13, second 99, Feb 30).
  if (
    at.getUTCFullYear() !== +y || at.getUTCMonth() !== +mo - 1 || at.getUTCDate() !== +d ||
    at.getUTCHours() !== +h || at.getUTCMinutes() !== +mi || at.getUTCSeconds() !== +s
  ) {
    return value;
  }
  let utc = at.getTime();
  if (zone !== "Z" && zone !== "z") {
    const sign = zone[0] === "-" ? -1 : 1;
    utc -= sign * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6))) * 60_000;
  }
  return withFraction(utc, frac) ?? value;
}

// Other ISO 8601 shapes: a bare date (UTC midnight, as Date reads it), or a
// time without seconds or with a "+0500" offset, which must name its zone (a
// zoneless one would be read in the host's zone). Only these: Date.parse also
// guesses at strings like "1" or "0001". Its milliseconds are all Date keeps,
// which is all such a value carries anyway.
const LOOSE_ISO_RE = /^\d{4}-\d{2}-\d{2}(?:[Tt]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2}))?$/;

function fromDate(value: string): string {
  if (!LOOSE_ISO_RE.test(value)) return value;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return value;
  return withFraction(ms - (ms % 1000 + 1000) % 1000, String(((ms % 1000) + 1000) % 1000).padStart(3, "0")) ?? value;
}

// "YYYY-MM-DDTHH:MM:SS" of a whole-second instant plus the fraction's digits;
// null outside years 0000-9999, which have no four-digit form.
function withFraction(wholeMs: number, frac: string): string | null {
  const iso = new Date(wholeMs).toISOString();
  if (!/^\d{4}-/.test(iso)) return null;
  return `${iso.slice(0, 19)}.${frac.padEnd(ORDER_FRACTION_DIGITS, "0").slice(0, ORDER_FRACTION_DIGITS)}Z`;
}

// For nullable columns: null and undefined pass through.
export function normalizeOrderOrNull<T extends string | null | undefined>(value: T): T {
  return (typeof value === "string" ? normalizeOrder(value) : value) as T;
}
