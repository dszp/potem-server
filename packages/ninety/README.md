# packages/ninety

Types and a client for the Ninety.io public API, used by the Ninety adapter.

`types.ts` holds hand-written TypeScript shapes for the endpoints the adapter uses. They come from Ninety's public OpenAPI document and name the DTO each one mirrors; the repository keeps no copy of that document. Ids are exposed as `id`, although some responses send `_id`.

`client.ts` is `createNinetyClient`: typed reads with paging, one retry after a 429, and a write guard. It uses only the `fetch` passed in its options, and sends nothing but `GET` and the two `…/query/paged` `POST`s unless `allowWrites` is true. `errors.ts` holds `NinetyError`, whose messages never contain the token.

This package imports nothing from Potem (`@potem/*`), `cloudflare:*`, `node:*`, `@cloudflare/*` or `agents`. `boundary.test.ts` enforces it. Import it as `@potem/ninety/<file>`.
