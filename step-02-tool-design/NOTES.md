https://learn-mcp-step-02.owais-automates.workers.dev/mcp

# Step 02 — Tool Design: Notes

**Done when:** the step 1 server is refactored into a notes toolset stored in Workers KV, a bad design is compared with the good one, the connector works in Claude and ChatGPT, and this step is committed and tagged `step-02-done`.

## What this server is

A remote MCP server on Cloudflare Workers, served over Streamable HTTP at `/mcp` by Cloudflare's stateless `createMcpHandler` (`agents/mcp/server`) with MCP SDK v2 (`@modelcontextprotocol/server`).

Four tools, one job each:

| Tool | Input | Output | Annotation |
| --- | --- | --- | --- |
| `list_notes` | optional `limit` (1–50, default 20), optional `cursor` | page of note **summaries** (no body) + `count` + `nextCursor` | `readOnlyHint: true` |
| `get_note` | required `id` (UUID) | one full note: title, body, tags, dates | `readOnlyHint: true` |
| `create_note` | required `title` (1–120), `body` (1–5000); optional `tags` (max 5) | the created note with its new ID | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false` |
| `delete_note` | required `id` (UUID) | `{ id, title, deleted: true }` | `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: true` |

Every tool returns `content` (a short sentence for the model) **and** `structuredContent` (the same data for the model and any UI).

A missing note is not a crash: `get_note` and `delete_note` return `isError: true` with a message that names the ID and suggests `list_notes`, so the model has somewhere to go next. A malformed input never reaches the handler: Zod rejects it first and the error names the allowed shape.

## Why the notes are in KV and not in memory

Cloudflare runs many copies of a Worker and does not promise that the next request reaches the same one. A `Map` at module level would answer correctly in a test and then lose half the notes in production, because the copy that stored a note is not the copy that lists them.

So the state lives in a KV namespace bound as `NOTES`, under the key prefix `note:` (`note:<uuid>`). KV is eventually consistent — a write can take up to a minute to show in another region — which is fine for notes and is corrected in step 5, when business data moves to Postgres.

## How it is built

The handler is created **once** per isolate, and the server is built **inside the factory**, once per request:

```ts
const handler = createMcpHandler(createServer);
```

The factory receives the request context, not the Worker's `env`, so bindings are reached through the module-level export from `cloudflare:workers`:

```ts
import { env } from "cloudflare:workers";

const stored = await env.NOTES.get(noteKey(id), "json");
```

That keeps the handler at module level without passing request data through it. Values read back from KV are re-parsed with the same Zod schema that wrote them, because storage is not a schema.

`src/examples/bad-notes-tool.ts` holds a deliberately bad `manage_notes` tool (vague name, no description, one loose schema for four jobs, no annotations, raw JSON error). It is never registered; `TOOL-DESIGN.md` explains, point by point, why the good version is picked correctly more often.

## Run, test, deploy

```bash
cd step-02-tool-design
npm install
npm run typecheck   # cf workers types && vp check --no-fmt --no-lint
npm test            # Vitest in the Workers runtime
npm run dev         # cf dev, serves http://localhost:5173/mcp
npm run deploy      # cf deploy
```

## Evidence (11 December 2026)

| Check | Result |
| --- | --- |
| `npm run typecheck` | pass, no type errors in 6 files |
| `npm test` | 5 passed (tool list + annotations, create then read back from KV, paginated summaries, recoverable errors and real delete, 8 concurrent creates) |
| Local `POST http://localhost:5173/mcp` | `tools/list` → `["list_notes","get_note","create_note","delete_note"]`; create → list → get → delete all worked; missing ID returned `isError: true` |
| Live `POST https://learn-mcp-step-02.owais-automates.workers.dev/mcp` | same four tools; created `Call with Karachi Foods` (`…675e13166ecc`-style UUID), listed it as a summary with no body, read the full note back, got the recoverable error for an unknown UUID, deleted it, 0 notes left |
| Worker | `learn-mcp-step-02`, upload 751 KiB, startup 114 ms, binding `env.NOTES` (`9b56e43ae7224ede96855a03bafdfdd6`) |
| Claude | `claude.png` — "Loaded tools, used Owais-automates MCP integration"; searched available tools for **create_note** and called **Create note** `Karachi Foods - price list for Ali`. A later turn searched **delete_note**, and the reply ended "You have no notes left." |
| ChatGPT | `chatgpt.png` — prompt 3, **Read note details** (`get_note`), returning the saved note card with the original text and its fields. Prompt 1 showed "Recorded Karachi Foods price list follow-up" and a **Note saved** badge. |
| Live state after the connector test | `list_notes` returns `{"notes":[],"count":0}`: the note Claude created was the note Claude then deleted, so the namespace holds no test data |

## Decisions and deviations (and why)

- **New resources, never step 1's.** Worker `learn-mcp-step-02`, its own KV namespace `learn-mcp-step-02-notes` (`9b56e43ae7224ede96855a03bafdfdd6`), and the step number changed everywhere it appears, so step 1 stays live and gradeable.
- **`compatibilityDate` is `2026-12-11`** (today in UTC), as AGENTS.md requires; a local date ahead of UTC is rejected.
- **`import { env } from "cloudflare:workers"` rather than a closure over `env`.** The stateless handler's factory is called with the request context only, so a module-level handler cannot carry `env` through it. The module export is the documented pattern and keeps the handler at module level as the bootcamp requires.
- **KV listing is sorted by `createdAt` in the tool, not trusted from KV.** KV returns keys in lexicographic order, so "newest first" has to be computed after reading the page.
- **The cursor is KV's own.** `list_notes` passes `cursor` straight back to `env.NOTES.list()` and only exposes it once `list_complete` is false; the tool does not invent its own pagination format.
- **8 concurrent creates in the test, not 20.** It is enough to prove the tools do not share state between requests, and it keeps the test quick.
- **A UTF-8 BOM broke `cf dev` for a while.** Renaming `package.json` through PowerShell's `Set-Content -Encoding utf8` wrote a byte-order mark, which `cf` and Vite could not parse (`Unexpected token '\uFEFF'`), even though `npm install`, `npm test` and JSON.parse in Node all accepted it. The fix was to rewrite the file as UTF-8 **without** a BOM; no code changed.
- **Practice question 4 was the exact bug this step avoids:** notes in a module-level `Map` work locally and go missing once several Worker copies answer.

## Connecting the clients

The server URL to add is the line at the top of this file.

- **Claude:** Customize → Connectors → add a custom connector with that URL. The card in `claude.png` is called "Owais-automates MCP". The Free plan allows **one** custom connector, so the step 1 connector was removed first; "Add custom connector" stays greyed out until no other custom connector is left.
- **ChatGPT:** Settings → Connectors (Plugins, formerly developer mode) → add a custom MCP server with that URL.

Ten screenshots were taken, one per prompt per client; the two committed here are the clearest evidence of tool selection.

Five prompts to check tool selection, worded the way a user would:

1. "Note that Ali from Karachi Foods wants the price list on Friday."
2. "What notes do I have?"
3. "Show me everything I wrote about the Karachi Foods call."
4. "Delete the Karachi Foods note, I already sent the price list."
5. "What did I note last week?" (asks for a summary list; the model should not invent notes)

## Practice questions

Practice: _(write your answers here, e.g. `1 B, 2 D, 3 A, …`, before opening the answers)_

## Reflection

- **What I learned:** A tool definition is a prompt, not documentation. The model never reads my handler: it sees a name, a description and a schema, so a vague `manage_notes` invites guesses while `list_notes` matches the words a rep actually says. Splitting four jobs into four tools also bought four separate permission decisions, which is why `delete_note` can be marked destructive while `list_notes` stays read-only.
- **What was hard and how I got past it:** `cf dev` refused to start after I renamed `package.json`, failing with a JSON parse error in a file Node itself read without complaint. It turned out PowerShell had saved the file with a byte-order mark that `cf` and Vite do not strip; I checked the first bytes, rewrote the file as UTF-8 without it, and it started. Second lesson in the same hour: the handler factory gets no `env`, so the KV binding has to come from `cloudflare:workers`.
- **What I will learn next on my own:** The other two MCP primitives — resources and prompts — and when a reusable document should be a resource instead of another tool.
