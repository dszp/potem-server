// The ADAPTERS variable: which adapters this server knows. A JSON array of
// { id, name, icon, link_pattern }; empty or unset means none, and then every
// adapter path stays off. Parsed where it is needed, not at startup, so a bad
// value fails the adapter paths with an error naming ADAPTERS instead of
// stopping the server.

export interface AdapterEntry {
  id: string;
  name: string;
  icon: string;
  // Matches the URLs of the adapter's own records (a task's link), compiled from link_pattern.
  linkPattern: RegExp;
}

export const ADAPTER_STATES = ["off", "enabling", "active", "paused", "error", "removing"] as const;
export type AdapterStateName = (typeof ADAPTER_STATES)[number];

export function isAdapterState(v: unknown): v is AdapterStateName {
  return typeof v === "string" && (ADAPTER_STATES as readonly string[]).includes(v);
}

// Also the shape of the adapter_id column; credentials, scope and state refuse anything else.
export const ADAPTER_ID_PATTERN = /^[a-z][a-z0-9_]{1,31}$/;

export function isAdapterId(v: unknown): v is string {
  return typeof v === "string" && ADAPTER_ID_PATTERN.test(v);
}

export class AdaptersConfigError extends Error {
  constructor(reason: string) {
    super(`Invalid configuration ADAPTERS: ${reason}`);
  }
}

const KEYS = ["id", "name", "icon", "link_pattern"];

export function parseAdapters(raw: string | undefined): AdapterEntry[] {
  if (raw === undefined || raw.trim() === "") return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new AdaptersConfigError("not valid JSON");
  }
  if (!Array.isArray(value)) throw new AdaptersConfigError("must be a JSON array");
  const seen = new Set<string>();
  return value.map((item, i) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new AdaptersConfigError(`entry ${i} is not an object`);
    }
    const extra = Object.keys(item).filter((k) => !KEYS.includes(k));
    if (extra.length) throw new AdaptersConfigError(`entry ${i} has unknown keys: ${extra.join(", ")}`);
    const { id, name, icon, link_pattern } = item as Record<string, unknown>;
    if (!isAdapterId(id)) throw new AdaptersConfigError(`entry ${i}: id must match ${ADAPTER_ID_PATTERN}`);
    if (seen.has(id)) throw new AdaptersConfigError(`entry ${i}: id "${id}" is repeated`);
    seen.add(id);
    for (const [key, v] of [["name", name], ["icon", icon], ["link_pattern", link_pattern]] as const) {
      if (typeof v !== "string" || v === "") throw new AdaptersConfigError(`entry ${i} (${id}): ${key} must be a non-empty string`);
    }
    let linkPattern: RegExp;
    try {
      linkPattern = new RegExp(link_pattern as string);
    } catch {
      throw new AdaptersConfigError(`entry ${i} (${id}): link_pattern is not a valid regular expression`);
    }
    return { id, name: name as string, icon: icon as string, linkPattern };
  });
}

// Adapter ids to display names, for a task's `source.name`. A value that
// doesn't parse names none (each adapter is then named by its id): a bad
// ADAPTERS fails the adapter paths, not the owner's feed.
export function adapterNames(raw: string | undefined): Record<string, string> {
  try {
    return Object.fromEntries(parseAdapters(raw).map((a) => [a.id, a.name]));
  } catch (e) {
    if (e instanceof AdaptersConfigError) return {};
    throw e;
  }
}
