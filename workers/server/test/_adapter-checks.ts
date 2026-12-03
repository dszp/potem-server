// Adapter credential, scope and state checks, run on both hosts' SQLite through
// IndexCore. `make` builds an IndexCore over empty storage each call. Returns
// named facts.
import type { IndexCore } from "@potem/core/index/index-core";
import type { SqlDb } from "@potem/core/ports";
import { parseAdapters } from "@potem/core/adapters/registry";

type Make = () => Promise<{ core: IndexCore; sql: SqlDb }>;

function throwsNamingAdapters(raw: string): boolean {
  try {
    parseAdapters(raw);
    return false;
  } catch (e) {
    return String(e).includes("ADAPTERS");
  }
}

// Every value in every readable table, as text. Tables the host keeps for
// itself (Cloudflare's _cf_*) and SQLite's own are not readable and hold no
// adapter data.
function everyStoredValue(sql: SqlDb): string[] {
  const tables = sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
    )
    .toArray()
    .map((r) => r.name);
  const out: string[] = [];
  for (const t of tables) {
    for (const row of sql.exec(`SELECT * FROM "${t}"`).toArray()) {
      for (const v of Object.values(row)) if (v !== null) out.push(typeof v === "string" ? v : String(v));
    }
  }
  return out;
}

function adapterRowCount(sql: SqlDb): number {
  return ["adapter_credentials", "adapter_scopes", "adapter_state"]
    .map((t) => sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${t}`).one().n)
    .reduce((a, b) => a + b, 0);
}

export async function runAdapterChecks(make: Make): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};

  // -- ADAPTERS ---------------------------------------------------------------
  const parsed = parseAdapters(
    JSON.stringify([{ id: "example", name: "Example", icon: "star", link_pattern: "^https://app\\.example\\.com/" }]),
  );
  out["parseAdapters accepts the documented shape"] =
    parsed.length === 1 &&
    parsed[0].id === "example" &&
    parsed[0].name === "Example" &&
    parsed[0].icon === "star" &&
    parsed[0].linkPattern.test("https://app.example.com/x") &&
    !parsed[0].linkPattern.test("https://other.example.com/");
  out["parseAdapters reads empty as no adapters"] =
    parseAdapters("").length === 0 && parseAdapters(undefined).length === 0 && parseAdapters("  ").length === 0;
  const entry = (id: string) => ({ id, name: "Example", icon: "star", link_pattern: "^https://" });
  out["parseAdapters rejects a bad id"] =
    throwsNamingAdapters(JSON.stringify([entry("Example")])) &&
    throwsNamingAdapters(JSON.stringify([entry("x")])) &&
    throwsNamingAdapters(JSON.stringify([entry("9lives")])) &&
    throwsNamingAdapters(JSON.stringify([entry("a".repeat(33))]));
  out["parseAdapters rejects malformed values"] =
    throwsNamingAdapters("not json") &&
    throwsNamingAdapters("{}") &&
    throwsNamingAdapters(JSON.stringify([{ id: "example", name: "Example", icon: "star" }])) &&
    throwsNamingAdapters(JSON.stringify([{ ...entry("example"), link_pattern: "(" }])) &&
    throwsNamingAdapters(JSON.stringify([{ ...entry("example"), extra: 1 }])) &&
    throwsNamingAdapters(JSON.stringify([{ ...entry("example"), name: "" }])) &&
    throwsNamingAdapters(JSON.stringify([entry("example"), entry("example")]));

  // -- Credentials -------------------------------------------------------------
  {
    const { core, sql } = await make();
    const before = adapterRowCount(sql);
    const { token, pendingHash } = await core.mintAdapterCredential("example");
    out["mint returns a pad_ token of 32 random bytes"] = /^pad_[A-Za-z0-9_-]{43}$/.test(token);
    out["mint stores nothing until commit"] =
      before === 0 && adapterRowCount(sql) === 0 && (await core.adapterForCredential(token)) === null;

    await core.commitAdapterCredential("example", pendingHash);
    const values = everyStoredValue(sql);
    out["commit stores only a hash"] =
      values.includes(pendingHash) && !values.some((v) => v.includes(token) || v.includes(token.slice(4)));
    out["adapterForCredential returns the id"] = (await core.adapterForCredential(token)) === "example";
    out["adapterForCredential refuses another token"] =
      (await core.adapterForCredential(`${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`)) === null &&
      (await core.adapterForCredential(pendingHash)) === null &&
      (await core.adapterForCredential("")) === null;

    const second = await core.mintAdapterCredential("example");
    out["a minted credential leaves the committed one working"] = (await core.adapterForCredential(token)) === "example";
    await core.commitAdapterCredential("example", second.pendingHash);
    out["committing again invalidates the previous credential"] =
      (await core.adapterForCredential(token)) === null && (await core.adapterForCredential(second.token)) === "example";

    await core.deleteAdapterCredential("example");
    out["adapterForCredential returns null after delete"] = (await core.adapterForCredential(second.token)) === null;

    let refused = 0;
    for (const bad of [() => core.commitAdapterCredential("example", second.token), () => core.mintAdapterCredential("Bad Id")]) {
      try {
        await bad();
      } catch {
        refused++;
      }
    }
    out["commit refuses anything but a hash, and mint a bad id"] = refused === 2;
  }

  {
    const { core } = await make();
    const a = await core.mintAdapterCredential("example");
    await core.commitAdapterCredential("example", a.pendingHash);
    const b = await core.mintAdapterCredential("other_one");
    await core.commitAdapterCredential("other_one", b.pendingHash);
    out["credentials are per adapter"] =
      (await core.adapterForCredential(a.token)) === "example" && (await core.adapterForCredential(b.token)) === "other_one";

    await core.addAdapterScope("example", ["L1"]);
    await core.setAdapterState("example", { state: "active", synced_fields: ["title"] });
    await core.revokeAllGrants(); // what revoke_all_connections runs
    out["revoke_all_connections deletes adapter credentials"] =
      (await core.adapterForCredential(a.token)) === null && (await core.adapterForCredential(b.token)) === null;
    out["revoke_all_connections keeps scope and state"] =
      (await core.adapterScope("example")).length === 1 && (await core.adapterStates()).length === 1;
  }

  // -- Scope ---------------------------------------------------------------------
  {
    const { core } = await make();
    await core.addAdapterScope("example", ["L1", "L2"]);
    await core.addAdapterScope("other_one", ["L3"]);
    const byList = async (id: string) =>
      Object.fromEntries((await core.adapterScope(id)).map((r) => [r.list_sid, r.created_by_adapter]));
    out["scope is per adapter"] =
      JSON.stringify(await byList("example")) === JSON.stringify({ L1: false, L2: false }) &&
      JSON.stringify(await byList("other_one")) === JSON.stringify({ L3: false });

    await core.markListCreatedByAdapter("example", "L4");
    await core.markListCreatedByAdapter("example", "L1");
    await core.addAdapterScope("example", ["L1", "L4", "L5"]);
    const s = await byList("example");
    out["addAdapterScope never sets created_by_adapter"] = s.L5 === false && s.L2 === false;
    out["addAdapterScope leaves existing rows untouched"] = s.L1 === true && s.L4 === true;

    await core.removeAdapterScope("example", ["L1", "L5", "missing"]);
    out["removeAdapterScope removes only the named lists of that adapter"] =
      JSON.stringify(Object.keys(await byList("example")).sort()) === JSON.stringify(["L2", "L4"]) &&
      (await core.adapterScope("other_one")).length === 1;
  }

  // -- State -----------------------------------------------------------------------
  {
    const { core } = await make();
    out["no adapter has a state at first"] = (await core.adapterStates()).length === 0;
    await core.setAdapterState("example", { state: "enabling", synced_fields: [] });
    await core.setAdapterState("example", { state: "active", synced_fields: ["title", "due"] });
    await core.setAdapterState("other_one", { state: "paused", synced_fields: [] });
    const states = (await core.adapterStates()).sort((x, y) => x.id.localeCompare(y.id));
    out["setAdapterState replaces the adapter's state"] =
      JSON.stringify(states) ===
      JSON.stringify([
        { id: "example", state: "active", synced_fields: ["title", "due"] },
        { id: "other_one", state: "paused", synced_fields: [] },
      ]);
    let refused = false;
    try {
      await core.setAdapterState("example", { state: "running" as never, synced_fields: [] });
    } catch {
      refused = true;
    }
    out["setAdapterState refuses an unknown state"] = refused;
  }

  // -- deleteAdapter and resetIdentity ------------------------------------------
  {
    const { core, sql } = await make();
    for (const id of ["example", "other_one"]) {
      const c = await core.mintAdapterCredential(id);
      await core.commitAdapterCredential(id, c.pendingHash);
      await core.addAdapterScope(id, ["L1"]);
      await core.setAdapterState(id, { state: "active", synced_fields: [] });
    }
    await core.deleteAdapter("example");
    out["deleteAdapter clears that adapter's credential, scope and state only"] =
      (await core.adapterScope("example")).length === 0 &&
      (await core.adapterStates()).map((s) => s.id).join() === "other_one" &&
      (await core.adapterScope("other_one")).length === 1 &&
      sql.exec<{ n: number }>("SELECT count(*) AS n FROM adapter_credentials").one().n === 1;

    // A row whose adapter has no credential or state (as left by an adapter
    // taken out of ADAPTERS) is cleared too.
    await core.addAdapterScope("stale_one", ["L9"]);
    await core.resetIdentity();
    out["resetIdentity clears every adapter table"] = adapterRowCount(sql) === 0;
  }

  return out;
}
