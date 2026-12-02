# Security policy

## Report a vulnerability

Report security problems privately through GitHub: open the repository's **Security** tab and select
**Report a vulnerability**. Don't open a public issue, pull request or discussion for a security problem.

Include what you found, the steps to reproduce it, and the version or commit you tested. You get an
answer in the private report.

## Supported versions

Only the latest release receives security fixes. Fixes are not backported to earlier versions.

## Scope

Each deployment of this server holds its owner's Microsoft OAuth refresh token and gives its clients read
and write access to every task in that account. Reports about these parts are in scope:

- The authorization flow and the owner-identity gate, which lets only the configured owner sign in.
- How the server stores and refreshes Microsoft tokens and the OAuth grants it issues.
- The MCP server (`/mcp`) and the client sync API (`/api/v1`), including uploads and download links.
- The web client in `workers/web`, including its backend-for-frontend and the data it stores in the browser.

Out of scope:

- Microsoft Graph, Microsoft To Do and Cloudflare themselves. Report those to their vendors.
- A deployment whose operator has changed the code or weakened its configuration.
- The Potem Apple apps, which live in a separate repository.

## Fixes reach deployments through their operators

Every deployment is self-hosted, so there is no central service to patch. When a fix is released, each
operator applies it by updating their own deployment to the new release. The release notes say when a
release contains a security fix.
