import type { ClientStamp } from "../types";

// The client stamp a token carries (types.ts Props.client). The grant id is
// hashed: it is part of every token string (userId:grantId:secret), and a log
// needs only a stable label for the sign-in. 16 hex characters is plenty to
// tell one owner's sign-ins apart. A client chooses its own client_name at
// registration, so only a short run of printable ASCII is kept.
const NAME_RE = /^[\x20-\x7E]{1,60}$/;

export async function clientStamp(clientId: string, grantId: string, clientName: string | null | undefined): Promise<ClientStamp> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(grantId)));
  const session = Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
  const name = typeof clientName === "string" ? clientName.trim() : "";
  return { id: clientId, ...(NAME_RE.test(name) ? { name } : {}), session };
}

export function sameStamp(a: ClientStamp | undefined, b: ClientStamp): boolean {
  return !!a && a.id === b.id && a.name === b.name && a.session === b.session;
}
