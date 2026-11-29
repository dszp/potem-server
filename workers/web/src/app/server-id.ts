// The server's id (GET /sync/info server_id) names the web app's database,
// potem-<server_id>, so it must be a safe database-name fragment. The loader
// and the web host's storage both check it here.

const SERVER_ID = /^[A-Za-z0-9-]{1,64}$/;

export function isServerId(id: unknown): id is string {
  return typeof id === "string" && SERVER_ID.test(id);
}
