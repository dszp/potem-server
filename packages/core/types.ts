// Stored (encrypted) in each MCP grant when authorization completes; the host
// hands it back as the grant props on every request. `epoch` and
// `authorized_at` are checked on every /mcp request and every refresh — see
// grantRefusal() in core/auth/grant.ts.
export interface Props extends Record<string, unknown> {
  user: string;
  epoch: string;
  authorized_at: number; // epoch ms
  // Who signed in, as issuer + subject (docs/SYNC-API.md section 15.2). Set on
  // grants issued from this version on; older grants lack it.
  principal?: { iss: string; sub: string };
  // Which app install and sign-in the token is for, stamped at every token
  // issue and refresh (core/auth/client-stamp.ts), so logs can say which app
  // sent a request. Older grants gain it at their next refresh.
  client?: ClientStamp;
}

export interface ClientStamp {
  // The OAuth client: one per app install (each browser and device registers its own).
  id: string;
  // Its registered client_name, when that is short plain text.
  name?: string;
  // One sign-in on that install: a hash of the grant id, stable across refreshes.
  session: string;
}
