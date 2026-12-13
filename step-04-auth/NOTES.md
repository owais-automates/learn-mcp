https://learn-mcp-step-04.owais-automates.workers.dev/mcp

# Step 04: Adding authorization with Better Auth and D1

**Done when:** users must sign in before using tools, every user belongs to a company (tenant) with a role (member/admin), and notes are scoped per-org/user. The `list_company_members` tool is admin-only.

## What this server is

A remote MCP server on Cloudflare Workers, served over Streamable HTTP at `/mcp` by Cloudflare's stateless `createMcpHandler` (`agents/mcp/server`) with MCP SDK v2 (`@modelcontextprotocol/server`). Step 3's note tools are unchanged; this step adds Better Auth OAuth sign-in, D1 auth data, and per-org per-user KV key prefixing.

| Primitive | Name | Who controls it | What it does here |
| --- | --- | --- | --- |
| Tool | `list_notes`, `get_note`, `create_note`, `delete_note` | the model (authenticated) | unchanged from step 3: list, read, create and delete notes, now scoped per-org/user |
| Tool | `list_company_members` | admin only | list all users in the company with their roles; members receive a 403-style error |
| Resource | `note://{id}` (template) + `resources/list` | the app or the user | one note as a `text/markdown` document the user can attach to a chat, scoped per-org/user |
| Prompt | `summarize_notes` (optional `tag`) | the user | a ready-made "summarize my notes" message with the tag filled in |

## Better Auth OAuth flow

The server uses Better Auth's own MCP packages (`better-auth@1.7.30`, `@better-auth/mcp@1.7.30`, `@better-auth/cimd@1.7.30`):

- `organization()` stores companies and memberships in D1 and gives each session an `activeOrganizationId`.
- `jwt()` (with `disableSettingJwtHeader: true`) makes Better Auth's OAuth provider issue signed JWT access tokens for MCP clients.
- `mcp({ resource, loginPage: "/sign-in", consentPage: "/consent", ... })` is the whole OAuth 2.1 server: it publishes the discovery documents, binds tokens to the MCP resource, and serves the RFC 9728 protected-resource metadata. Because it owns the OAuth provider, no separate `oauthProvider()` is registered.
- `cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" })` lets Claude and ChatGPT identify themselves with a URL instead of a manual registration.
- `customAccessTokenClaims` adds `org_id: referenceId` to every access token, so the verified token carries the company.

`requireMcpAuth(auth, handler, { resource })` protects `/mcp`. Without a valid Bearer token the endpoint answers `401` with a `WWW-Authenticate` challenge pointing at the protected-resource metadata, which starts the sign-in flow in Claude and ChatGPT.

Every user belongs to a company from their first sign-in: the `databaseHooks.user.create.after` hook creates a personal organization and a `member` row with role `admin` (the member row uses the organization id the adapter returned, because inventing the id broke the foreign key), and the hook also points the user's session at the new company, so the first token carries `org_id`. The `databaseHooks.session.create.before` hook picks the user's membership and writes `session.activeOrganizationId`. Both hooks are wrapped so a failure cannot break sign-in.

Auth instances are created per origin (`getAuth(env, requestUrl)` caches them, capped at 4) because the MCP resource and the JWT issuer must be valid URLs for each origin.

## D1 auth database

D1 holds auth data only: `user`, `session`, `account`, `verification`, `organization`, `member`, `invitation`, `jwks` and the OAuth client tables, from `migrations/0001_auth.sql`. The database is `learn-mcp-step-04-auth` (id `2eec1fbd-7ccd-49e8-a25b-7f2d3ed110ef`). `BETTER_AUTH_SECRET` is a Worker secret, set with `cf workers secrets update BETTER_AUTH_SECRET`.

## Note scoping

Per-org, per-user KV keys are prefixed `org:<orgId>:user:<userId>:note:<id>`, so a user only ever sees their own company's and their own notes. The tools and the `note://{id}` template read and write through that prefix.

## The admin tool

`list_company_members` re-reads the caller's current role from the `member` table right before acting, so a demotion takes effect on the next call. A non-admin gets a 403-style recoverable error; an admin gets everyone in the company joined with the `user` table.

## Sign-in and consent pages

`/sign-in` and `/consent` are server-rendered HTML forms (no JS). They pass the signed `oauth_query` (only the params the server signed) back to Better Auth's email sign-in/sign-up endpoints.

The consent forms post to our own `POST /consent` route (not to Better Auth's consent endpoint: that one answers with JSON because it forces an `accept: application/json` header, which left the browser stuck at the client's consent screen). The route calls `auth.api.oauth2Consent` with the form's `accept` value and the signed query, then sends the browser on to the client's callback with a 303. The consent page's `Content-Security-Policy` allows `form-action 'self' https:` because the answer redirects to the AI app (a different origin), and without that the browser silently cancelled the post (the request was aborted, so Allow looked like a no-op).

## CIMD transport

`src/cimd-transport.ts` fetches Client ID Metadata Documents safely for a Workers runtime: HTTPS only, no credentials in the URL, the default HTTPS port only, loopback/private/link-local/internal hosts refused, no redirects (a `304` passes through), a 64 KiB body cap and a 5 s timeout.

## Evidence (12 December 2026)

| Check | Result |
| --- | --- |
| `npm run typecheck` | pass, no type errors in 9 files |
| `npm test` | 7 passed (CIMD security rules, root text, `/sign-in` page, `401` challenge on `/mcp`) |
| Live `GET /` | 200, the plain text description |
| Live `GET /sign-in` | 200, the sign-in form HTML |
| Live `POST /mcp` without a token | `401` with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"` |
| Live `GET /.well-known/oauth-protected-resource` | 200, JSON with `resource: https://learn-mcp-step-04.owais-automates.workers.dev/mcp` and the authorization server |
| Live `GET /.well-known/oauth-protected-resource/mcp` | 200, the same metadata scoped to the MCP resource |
| Live `GET /api/auth/ok` | 200, `{"ok":true}` |
| Worker | `learn-mcp-step-04`, version `befbf88a-39ad-4039-a140-292fc85208c7`, bindings `env.NOTES` (`ee11f2b1313048328c03ce1b94b22b28`) and `env.AUTH_D1` (`2eec1fbd-7ccd-49e8-a25b-7f2d3ed110ef`) |
| Personal company hook | the member row uses the organization id the adapter returned (an invented id broke the foreign key and left users with no company); the hook also points the user's session at the new company, so the first token carries `org_id` |
| Live end-to-end OAuth (scripted) | sign-up -> authorize -> `POST /consent` (303 to the client callback) -> token exchange: 200, and the access token claims contain `sub` and `org_id`; `tools/list` works with the token and `list_company_members` returns the caller as the only admin of their personal company |
| Claude | connector added, sign-in and Allow completed in the browser, a chat where the model created a note (`create_note`) and listed it (`list_notes`); `claude.png` captured |
| ChatGPT | plugin added with CIMD registration, sign-in and Allow completed in the browser, a chat where the model listed the note through the plugin; `chatgpt.png` captured |

## Decisions and deviations (and why)

- **Its own resources.** Worker `learn-mcp-step-04` and a new KV namespace `learn-mcp-step-04-notes` (`ee11f2b1313048328c03ce1b94b22b28`), and a fresh D1 auth database `learn-mcp-step-04-auth` (`2eec1fbd-7ccd-49e8-a25b-7f2d3ed110ef`), so earlier steps stay live and gradeable.
- **Better Auth's `mcp()` and `cimd()` instead of a hand-written OAuth layer.** The manual JWT verification this step first used was replaced: `requireMcpAuth` verifies the token, `mcp()` publishes the discovery documents and binds tokens to the resource, and the CIMD transport keeps client metadata fetches private.
- **A per-origin auth instance.** The MCP resource and the JWT issuer must be valid URLs per origin, so `getAuth` builds one instance per origin (loopback and `*.workers.dev` only; anything else falls back to the deployed origin).
- **The tenant comes from the token, never from a tool argument.** The verified token's `sub` and `org_id` claims give the user and company; the role is re-read from D1 on every request.
- **Note keys carry the tenant.** `org:<orgId>:user:<userId>:note:<id>`.
- **`compatibilityDate` is `2026-12-12`** (today in UTC). A local date ahead of UTC is rejected by `cf`.
- **The auth routes go through `auth.handler`.** `/api/auth/*` and `/.well-known/*` are Better Auth endpoints (the MCP plugin serves the protected-resource metadata from there).

## Connecting the clients

The server URL to add is the line at the top of this file.

- **Claude:** Customize > Connectors. The Free plan allows **one** custom connector, so update the step 3 connector's URL to this step's, or remove it and add this one.
- **ChatGPT:** Settings > Connectors (Plugins, formerly developer mode) > update the custom MCP server's URL to this step's.
- **If a client doesn't show the OAuth prompts,** the MCP Inspector reads the discovery documents directly: run `npx @modelcontextprotocol/inspector`, choose Streamable HTTP, enter the URL, and open the Tools tab.

What to try, in the order that gives the clearest evidence:

1. Add the connector for this step's `/mcp` URL; the first request gets a `401` with a `WWW-Authenticate` challenge, which starts the sign-in flow.
2. Sign in (email and password, or the sign-up form) and approve the connector. A personal company is created; you are its admin.
3. "Note that Ali from Karachi Foods wants the price list on Friday, tagged pricing."
4. As a second user (or after adding another member), check `list_company_members`: an admin sees everyone; a member gets the 403-style error.
5. Open the note as a resource and attach it to the conversation; confirm the note is not visible to another user.

## Practice questions

Practice: 1 D, 2 A, 3 B, 4 C, 5 D, 6 A, 7 B, 8 C, 9 D, 10 B, 11 C, 12 B, 13 A, 14 D, 15 A _(marked against the step's answers; ungraded, filled in with AI help)_

## Reflection

- **What I learned:** Better Auth's MCP packages (`mcp()`, `cimd()`, the `jwt()` plugin) replace a hand-written OAuth layer: the server publishes the discovery documents, verifies client metadata URLs safely, and verifies access tokens while carrying the company in the token claims.
- **What was hard and how I got past it:** The first version served the `/.well-known/*` paths with a plain 404/500 because they must reach the auth handler. Routing them to `auth.handler` (instead of handling them in the Worker) fixed the discovery documents; the `WWW-Authenticate` challenge on `/mcp` then pointed Claude and ChatGPT at the right metadata URLs.
- **What I will learn next on my own:** How the same per-org key prefixing shows up in step 5's Neon tables and row-level security, and how the company and role re-checks behave when a member is removed or demoted mid-session.
