// Parsing and validation of deployments/<name>/deployment.jsonc, the file that
// names what varies between deployments of this Worker. Hand-written on purpose:
// every refusal names the file and the field in one line, and the script that
// imports this runs on bare Node (type stripping), so the syntax here is erasable
// TypeScript only.
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { join } from "node:path";

export class DeploymentRefusal extends Error {
  readonly file: string;
  readonly field: string;
  constructor(file: string, field: string, reason: string) {
    super(`${file}: ${field}: ${reason}`);
    this.name = "DeploymentRefusal";
    this.file = file;
    this.field = field;
  }
}

// "server" is the MCP and sync server Worker; "web" is the web client Worker in
// workers/web; "adapter" is an adapter Worker (workers/adapter-ninety), which has
// no public address at all. A file without `kind` is a server.
export type DeploymentKind = "server" | "web" | "adapter";

export type DeploymentFile = {
  name: string;
  kind: DeploymentKind;
  account_id: string;
  worker_name: string;
  // "" for an adapter, which has none.
  base_url: string;
  workers_dev: boolean;
  preview_urls: boolean;
  custom_domains: string[];
  kv: Record<string, string>;
  r2: Record<string, string | null>;
  vars: Record<string, string>;
  op_account?: string;
  // web and adapter only: the server Worker this Worker reaches through a
  // service binding (SERVER). Required for an adapter.
  server_service?: string;
  // server only: the adapter Workers this server relays settings to, each
  // through a service binding (render.ts).
  adapters?: AdapterBinding[];
};

export type AdapterBinding = { id: string; service: string };

// The adapter id as ADAPTERS spells it: a copy of packages/core/adapters/registry.ts
// ADAPTER_ID_PATTERN, held to it by deployment-schema.test.ts (this script
// runs on bare Node and doesn't import core).
export const ADAPTER_ID = /^[a-z][a-z0-9_]{1,31}$/;

export const DEPLOYMENT_NAME = /^[a-z0-9][a-z0-9-]*$/;

// An https origin as written in a config: no path, query, trailing slash or port.
export function isHttpsOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.port === "" && url.origin === value;
  } catch {
    return false;
  }
}

const ACCOUNT_ID = /^[0-9a-f]{32}$/;
const KNOWN_KEYS = new Set([
  "kind",
  "account_id",
  "worker_name",
  "base_url",
  "workers_dev",
  "preview_urls",
  "custom_domains",
  "kv",
  "r2",
  "vars",
  "op_account",
  "server_service",
  "adapters",
]);

export function parseJsonc(text: string, file: string): unknown {
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0) {
    const e = errors[0];
    const before = text.slice(0, e.offset);
    const line = before.split("\n").length;
    const column = e.offset - before.lastIndexOf("\n");
    throw new DeploymentRefusal(file, "(syntax)", `${printParseErrorCode(e.error)} at line ${line}, column ${column}`);
  }
  return value;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function parseDeploymentFile(text: string, file: string, name: string): DeploymentFile {
  const refuse = (field: string, reason: string): never => {
    throw new DeploymentRefusal(file, field, reason);
  };
  if (!DEPLOYMENT_NAME.test(name)) refuse("name", `"${name}" must match ${DEPLOYMENT_NAME}`);

  const raw = parseJsonc(text, file);
  if (!isObject(raw)) return refuse("(root)", "must be a JSON object");

  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.has(key)) refuse(key, "unknown key");
  }

  const required = (key: string): unknown => {
    if (!(key in raw)) refuse(key, "required");
    return raw[key];
  };
  const requiredString = (key: string): string => {
    const v = required(key);
    if (typeof v !== "string" || v === "") refuse(key, "must be a non-empty string");
    return v as string;
  };
  const requiredBoolean = (key: string): boolean => {
    const v = required(key);
    if (typeof v !== "boolean") refuse(key, "must be true or false (a boolean, not a string)");
    return v as boolean;
  };
  const stringMap = <T extends string | null>(key: string, value: unknown, allowNull: boolean): Record<string, T> => {
    if (!isObject(value)) return refuse(key, "must be an object");
    for (const [k, v] of Object.entries(value)) {
      const ok = typeof v === "string" && v !== "" ? true : allowNull && v === null;
      if (!ok) refuse(`${key}.${k}`, allowNull ? "must be a non-empty string or null" : "must be a non-empty string");
    }
    return value as Record<string, T>;
  };

  let kind: DeploymentKind = "server";
  if ("kind" in raw) {
    if (raw.kind !== "server" && raw.kind !== "web" && raw.kind !== "adapter") refuse("kind", 'must be "server", "web" or "adapter"');
    kind = raw.kind as DeploymentKind;
  }
  if (kind === "server" && "server_service" in raw) refuse("server_service", 'only valid when kind is "web" or "adapter"');
  if (kind !== "server" && "adapters" in raw) refuse("adapters", 'only valid when kind is "server"');

  const account_id = requiredString("account_id");
  if (!ACCOUNT_ID.test(account_id)) refuse("account_id", "must be 32 lowercase hex characters");
  const worker_name = requiredString("worker_name");
  // An adapter is reached only through the server's service binding: it has no
  // address, so none of the fields that make one is allowed.
  let base_url = "";
  if (kind === "adapter") {
    if ("base_url" in raw) refuse("base_url", "an adapter has no public address; leave it out");
  } else {
    base_url = requiredString("base_url");
    if (!base_url.startsWith("https://")) refuse("base_url", "must be an https origin");
  }
  const workers_dev = requiredBoolean("workers_dev");
  const preview_urls = requiredBoolean("preview_urls");
  if (kind === "adapter") {
    if (workers_dev) refuse("workers_dev", "an adapter must not be public: set it to false");
    if (preview_urls) refuse("preview_urls", "an adapter must not be public: set it to false");
  }
  // A web or adapter Worker has no KV or R2 bindings; the keys may be left out or empty.
  const bindingMap = <T extends string | null>(key: string, allowNull: boolean): Record<string, T> => {
    if (kind === "server") return stringMap<T>(key, required(key), allowNull);
    if (!(key in raw)) return {};
    const v = stringMap<T>(key, raw[key], allowNull);
    if (Object.keys(v).length > 0) refuse(key, `a ${kind} deployment has no bindings of this kind; leave it out or empty`);
    return {};
  };
  const kv = bindingMap<string>("kv", false);
  const r2 = bindingMap<string | null>("r2", true);

  let custom_domains: string[] = [];
  if ("custom_domains" in raw) {
    const v = raw.custom_domains;
    if (!Array.isArray(v) || v.some((d) => typeof d !== "string" || d === "")) {
      refuse("custom_domains", "must be an array of non-empty hostnames");
    }
    custom_domains = v as string[];
    if (kind === "adapter" && custom_domains.length > 0) refuse("custom_domains", "an adapter has no public address; leave it out or empty");
  }

  let vars: Record<string, string> = {};
  if ("vars" in raw) {
    // The values are strings because wrangler vars here are strings; the render
    // step checks each key against the example's vars.
    vars = stringMap<string>("vars", raw.vars, false);
    if ("SERVICE_BASE_URL" in vars) refuse("vars.SERVICE_BASE_URL", "set base_url instead");
    if (kind === "web" && "WEB_ORIGIN" in vars) refuse("vars.WEB_ORIGIN", "set base_url instead");
  }
  if (kind === "web") {
    const origin = vars.SERVER_ORIGIN;
    if (origin === undefined) refuse("vars.SERVER_ORIGIN", "required: the https origin of the server this web client talks to");
    else if (!isHttpsOrigin(origin)) refuse("vars.SERVER_ORIGIN", "must be an https origin: no path, query, trailing slash or port");
  }

  const out: DeploymentFile = {
    name,
    kind,
    account_id,
    worker_name,
    base_url,
    workers_dev,
    preview_urls,
    custom_domains,
    kv,
    r2,
    vars,
  };
  if ("op_account" in raw) {
    if (typeof raw.op_account !== "string" || raw.op_account === "") refuse("op_account", "must be a non-empty string");
    out.op_account = raw.op_account as string;
  }
  if ("server_service" in raw) {
    const v = raw.server_service;
    if (typeof v !== "string" || !DEPLOYMENT_NAME.test(v)) {
      refuse("server_service", `must be a Worker name matching ${DEPLOYMENT_NAME}`);
    }
    // The service binding would point the Worker at itself.
    if (v === worker_name) refuse("server_service", `must name the server Worker, not this ${kind} Worker's worker_name`);
    out.server_service = v as string;
  }
  // The adapter calls the server only through this binding.
  if (kind === "adapter" && !("server_service" in raw)) refuse("server_service", "required: the server Worker this adapter calls through a service binding");
  if ("adapters" in raw) {
    const v = raw.adapters;
    if (!Array.isArray(v)) return refuse("adapters", "must be an array of { id, service }");
    const seen = new Set<string>();
    out.adapters = v.map((entry: unknown, i: number) => {
      const at = `adapters[${i}]`;
      if (!isObject(entry)) return refuse(at, "must be an object { id, service }");
      for (const key of Object.keys(entry)) {
        if (key !== "id" && key !== "service") refuse(`${at}.${key}`, "unknown key");
      }
      const { id, service } = entry;
      if (typeof id !== "string" || !ADAPTER_ID.test(id)) refuse(`${at}.id`, `must match ${ADAPTER_ID}, as in ADAPTERS`);
      if (seen.has(id as string)) refuse(`${at}.id`, `"${String(id)}" is repeated`);
      seen.add(id as string);
      if (typeof service !== "string" || !DEPLOYMENT_NAME.test(service)) {
        refuse(`${at}.service`, `must be a Worker name matching ${DEPLOYMENT_NAME}`);
      }
      if (service === worker_name) refuse(`${at}.service`, "must name the adapter Worker, not this server's worker_name");
      return { id: id as string, service: service as string };
    });
  }
  // The bindings must match ADAPTERS one for one: an adapter without a
  // binding could never be reached, and a binding for one ADAPTERS doesn't
  // list is a door to nothing. Both are refused. A file that doesn't set
  // ADAPTERS deploys the example's empty value, so it lists none.
  if (kind === "server") {
    const configured = "ADAPTERS" in vars ? adapterIds(vars.ADAPTERS, refuse) : [];
    const bound = (out.adapters ?? []).map((a) => a.id);
    bound.forEach((id, i) => {
      if (!configured.includes(id)) refuse(`adapters[${i}].id`, `"${id}" is not listed in vars.ADAPTERS`);
    });
    const unbound = configured.filter((id) => !bound.includes(id));
    if (unbound.length) refuse("vars.ADAPTERS", `${unbound.join(", ")} has no entry in adapters, so the server can't reach it`);
  }
  return out;
}

// The ids in an ADAPTERS value. Only their presence is checked here; the
// server validates the rest of each entry when it reads the variable.
function adapterIds(raw: string, refuse: (field: string, reason: string) => never): string[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return refuse("vars.ADAPTERS", "must be a JSON array of { id, name, icon, link_pattern }");
  }
  if (!Array.isArray(value) || value.some((e) => !isObject(e) || typeof e.id !== "string")) {
    return refuse("vars.ADAPTERS", "must be a JSON array of { id, name, icon, link_pattern }");
  }
  return value.map((e) => (e as { id: string }).id);
}

export function deploymentPaths(repoRoot: string, name: string) {
  const dir = join(repoRoot, "deployments", name);
  const renderDir = join(repoRoot, ".wrangler", "deployments", name);
  return {
    dir,
    file: join(dir, "deployment.jsonc"),
    devVars: join(dir, ".dev.vars"),
    lastDeployed: join(dir, "last-deployed.json"),
    renderDir,
    rendered: join(renderDir, "rendered.json"),
    resolvedDevVars: join(renderDir, ".dev.vars"),
    devLock: join(renderDir, "dev.lock"),
  };
}
