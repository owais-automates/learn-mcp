https://learn-mcp-step-01.owais-automates.workers.dev/mcp

# Step 01 — Hello World: Notes

**Done when:** a Worker named `learn-mcp-step-01` is deployed, its `/mcp` URL answers `tools/list` and calls `greet`, the same connector works in Claude and ChatGPT, and this step is committed and tagged `step-01-done`.

## What this server is

A minimal remote MCP server on Cloudflare Workers, served over Streamable HTTP at `/mcp` by Cloudflare's stateless `createMcpHandler` (`agents/mcp/server`) with MCP SDK v2 (`@modelcontextprotocol/server`).

Two tools:

| Tool | Input | Output | Annotation |
| --- | --- | --- | --- |
| `greet` | required `name` (1–100 chars) | text + `structuredContent.greeting` | `readOnlyHint: true` |
| `get_time` | optional IANA `timezone` | text + `structuredContent.{time,timezone,iso}` | `readOnlyHint: true` |

An unknown timezone returns `isError: true` with a message naming the expected format, instead of throwing.

## How it is built

The handler is created **once** per isolate, but the `McpServer` is built **inside the factory**, once per request:

```ts
const handler = createMcpHandler(createServer);

export default {
	fetch(request, env, ctx) {
		return handler(request, env, ctx);
	},
} satisfies ExportedHandler<Env>;
```

A module-level `McpServer` would be shared by every request the isolate serves, so one caller's arguments could appear in another caller's reply. `test/index.test.ts` proves this by sending 20 concurrent `greet` calls and asserting each reply contains only its own name.

## Run, test, deploy

```bash
cd step-01-hello-world
npm install
npm run typecheck   # cf workers types && vp check --no-fmt --no-lint
npm test            # Vitest in the Workers runtime
npm run dev         # cf dev, serves http://localhost:5173/mcp
npm run deploy      # cf deploy
```

## Evidence (11 December 2026)

| Check | Result |
| --- | --- |
| `npm run typecheck` | pass, no type errors in 5 files |
| `npm test` | 4 passed (tool list, 20 concurrent greetings, named timezone, bad timezone) |
| Local `POST http://localhost:5173/mcp` `tools/list` | 200, returned `greet` and `get_time` |
| Live `POST …/mcp` `tools/list`, `greet`, `get_time` | 200, 200, 200 — `"Hello, Owais! Welcome to Stockroom."`, `"…22:47:10 GMT+5 (Asia/Karachi)"` |
| Worker | `learn-mcp-step-01`, upload 747 KiB, startup 155 ms |
| Claude | `claude.png` — "Loaded tools, used Owais-automates MCP integration"; greet returned `Hello, Owais! Welcome to Stockroom.` |
| ChatGPT | `chatgpt.png` — Plugins custom connector on the Free plan; replied `Hello, Owais! 👋 Welcome to Stockroom!` |

## Decisions and deviations (and why)

- **`@modelcontextprotocol/server@2.4.0`, not `2.3.1`.** The Cloudflare handler docs still show `2.3.1`, but `agents@0.36.0` declares `2.4.0` as its peer dependency and npm refused the install with `ERESOLVE`. The installed `agents` release is authoritative.
- **`compatibilityDate` is `2026-12-11`** (today in UTC), replacing the `2026-12-08` that `cf init` writes. A local date ahead of UTC is rejected.
- **No `@types/node`.** The current `cf init` scaffold type-checks without it, and Node globals conflict with Workers types. Added only if a real build error needs it.
- **Kept the scaffold's `typecheck` script** (`cf workers types && vp check --no-fmt --no-lint`) rather than replacing it with `tsc`. `cf` 1.1.0 generates Vite+ (`vp check`) and it runs TypeScript in `noEmit` mode.
- **Removed the template's `WORLD` text binding**, which existed only for the "Hello World" sample response.
- **`workers.dev` subdomain `owais-automates`** was created through the Cloudflare API because `cf` 1.1.0 has no command for it. New `workers.dev` certificates take about a minute to provision: the first requests after deploy failed the TLS handshake with alert 40, then started returning 200.
- **Windows 10 `schannel` and Node both initially failed the TLS handshake** on the fresh hostname. That was the certificate, not the server: `speed.cloudflare.com` answered 200 throughout.

## Connecting the clients

The server URL to add is the line at the top of this file.

- **Claude:** Customize → Connectors → add a custom connector with that URL. A connector belongs to the account, so it also appears in Claude Desktop and mobile. The Free plan allows **one** custom connector, so remove the previous step's before adding the next.
- **ChatGPT:** Settings → Connectors (Plugins, formerly developer mode) → add a custom MCP server with that URL. Then mention the server or use `@` to call its tools.

## Practice questions

Practice: _(write your answers here, e.g. `1 B, 2 D, 3 A, …`, before opening the answers)_

## Reflection

- **What I learned:** A remote MCP server is just an HTTP endpoint that speaks JSON-RPC, and the model never reads my code — it only sees tool names, descriptions and schemas. On Workers any copy can answer the next request, so the handler is created once but a fresh server is built for every call.
- **What was hard and how I got past it:** Right after the first deploy the live URL failed the TLS handshake and looked like a broken server. It was Cloudflare still provisioning the certificate for a brand-new `workers.dev` subdomain; I proved that by retrying until it returned 200 and by checking that `speed.cloudflare.com` worked the whole time, instead of changing code that was never wrong.
- **What I will learn next on my own:** How to word tool names and descriptions so the model picks the right one, and how to store data in Workers KV so notes survive when a different copy of the Worker answers.
