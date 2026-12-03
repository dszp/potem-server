# packages/ninety

A small client for the Ninety.io public API, used by the Ninety adapter.

`types.ts` holds hand-written TypeScript shapes for the endpoints the adapter uses. They come from Ninety's public OpenAPI document and name the DTO each one mirrors; the repository keeps no copy of that document. Ids are exposed as `id`, although some responses send `_id`.

This package imports nothing from Potem (`@potem/*`), `cloudflare:*`, `node:*`, `@cloudflare/*` or `agents`. `boundary.test.ts` enforces it. Import it as `@potem/ninety/<file>`.
