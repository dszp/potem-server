export type NinetyErrorCode =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "rate_limited"
  | "bad_request"
  | "server"
  | "network"
  | "bad_response"
  | "write_refused";

// Messages name the method, the path (no query string) and the status. They never
// carry the token, a header, or the upstream's response text.
export class NinetyError extends Error {
  readonly status: number;
  readonly code: NinetyErrorCode;
  constructor(code: NinetyErrorCode, message: string, status = 0) {
    super(message);
    this.name = "NinetyError";
    this.code = code;
    this.status = status;
  }
}

export function errorForStatus(status: number, what: string): NinetyError {
  const msg = `${what} answered ${status}`;
  if (status === 401) return new NinetyError("unauthorized", msg, status);
  if (status === 403) return new NinetyError("forbidden", msg, status);
  if (status === 404) return new NinetyError("not_found", msg, status);
  if (status === 429) return new NinetyError("rate_limited", msg, status);
  if (status >= 500) return new NinetyError("server", msg, status);
  return new NinetyError("bad_request", msg, status);
}
