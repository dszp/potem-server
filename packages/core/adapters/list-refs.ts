// Where an adapter's settings name the owner's lists, and which lists they
// name. The adapter scope comes from these (api/adapters.ts): from the owner's
// own PUT body, read at the fields the adapter's form typed `list_ref`, never
// from anything the adapter answers.
//
// The form (the `schema` of GET /adapters/{id}/settings), as far as the server
// reads it:
//
//   { fields: Field[] }
//   Field = { id, type, fields?: Field[], repeat?: true, ...anything else }
//
// A field with a `fields` array is a group: its value is an object holding its
// fields' values. A group with `repeat: true` is a keyed set of rows (a row
// per team): its value is an object whose keys are row ids, each row an object
// holding the group's fields. Every other field's value sits under its id.
//
// A list_ref field is named by a path of field ids joined with ".", with "*"
// standing for a repeat group's row id: "personal.todos", "teams.*.todos",
// "unmapped_teams". A list_ref value is a list sid, or { new: "<name>" } for a
// list the adapter will create (scope only once it does, through its own
// list.create), or null for none.

// A field id is one path segment, so it can't hold "." or be "*".
const FIELD_ID = /^[A-Za-z0-9_-]{1,64}$/;
// Groups inside groups, at most this deep.
const MAX_DEPTH = 4;
const MAX_FIELDS = 500;

export type ListRefValue = { kind: "sid"; sid: string } | { kind: "new" } | { kind: "none" };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// The paths of every list_ref field in a schema, or null when the schema isn't
// one the server can read (then it can't know where lists are named).
export function listRefPaths(schema: unknown): string[] | null {
  if (!isObject(schema)) return null;
  const paths: string[] = [];
  let count = 0;
  const walk = (fields: unknown, prefix: string, depth: number): boolean => {
    if (!Array.isArray(fields) || depth > MAX_DEPTH) return false;
    const ids = new Set<string>();
    for (const f of fields) {
      if (++count > MAX_FIELDS || !isObject(f) || typeof f.id !== "string" || !FIELD_ID.test(f.id) || ids.has(f.id)) return false;
      ids.add(f.id);
      if (typeof f.type !== "string") return false;
      if (f.fields !== undefined) {
        if (f.repeat !== undefined && f.repeat !== true) return false;
        if (!walk(f.fields, `${prefix}${f.id}.${f.repeat ? "*." : ""}`, depth + 1)) return false;
      } else if (f.type === "list_ref") {
        paths.push(`${prefix}${f.id}`);
      }
    }
    return true;
  };
  return walk(schema.fields, "", 0) ? paths : null;
}

// Every list_ref value in `values` at `paths`, each with the concrete field it
// sits in ("teams.<row id>.todos"). A value missing along the way (a group
// that isn't an object, a field left out) is no reference.
export function listRefValues(values: unknown, paths: readonly string[]): { field: string; value: unknown }[] {
  const found: { field: string; value: unknown }[] = [];
  const walk = (v: unknown, segments: string[], at: string[]): void => {
    if (segments.length === 0) {
      found.push({ field: at.join("."), value: v });
      return;
    }
    if (!isObject(v)) return;
    const [head, ...rest] = segments;
    if (head === "*") {
      for (const key of Object.keys(v)) walk(v[key], rest, [...at, key]);
    } else if (Object.hasOwn(v, head)) {
      walk(v[head], rest, [...at, head]);
    }
  };
  for (const p of paths) walk(values, p.split("."), []);
  return found;
}

// One list_ref value, read; null when it is none of the three shapes.
export function readListRef(value: unknown): ListRefValue | null {
  if (value === null || value === undefined) return { kind: "none" };
  if (typeof value === "string") return value === "" ? null : { kind: "sid", sid: value.toLowerCase() };
  if (isObject(value) && Object.keys(value).length === 1 && typeof value.new === "string" && value.new.trim() !== "") {
    return { kind: "new" };
  }
  return null;
}
