https://learn-mcp-step-03.owais-automates.workers.dev/mcp

# Step 03 — Resources and Prompts

**Done when:** each note is also readable as a `note://{id}` resource, the server offers one `summarize_notes` prompt, clients are told when the resource list changes, and the same data is reachable as a tool, a resource and a prompt.

## What this server is

A remote MCP server on Cloudflare Workers, served over Streamable HTTP at `/mcp` by Cloudflare's stateless `createMcpHandler` (`agents/mcp/server`) with MCP SDK v2 (`@modelcontextprotocol/server`). Step 2's four notes tools are unchanged; this step adds the other two primitives over the same KV data.

| Primitive | Name | Who controls it | What it does here |
| --- | --- | --- | --- |
| Tool | `list_notes`, `get_note`, `create_note`, `delete_note` | the model | unchanged from step 2: list, read, create and delete notes |
| Resource | `note://{id}` (template) + `resources/list` | the app or the user | one note as a `text/markdown` document the user can attach to a chat |
| Prompt | `summarize_notes` (optional `tag`) | the user | a ready-made "summarize my notes" message with the tag filled in |

## Notes as resources

`registerResource` is given one `ResourceTemplate("note://{id}")` with a `list` callback, so a single note and the whole list are the same code path:

- **`resources/list`** returns one entry per note: `uri`, `name`, `title`, `description` (created date and tags) and `mimeType: "text/markdown"`. The list is built by walking KV pages and stopping at 200 records, because `resources/list` has no cursor of its own here (practice question 15).
- **`resources/read`** formats the note as markdown: title, tags, created and updated dates, then the body. The text is the note's own words, so the model must treat it as data, not instructions (practice question 9).
- **A missing note is not a crash.** The read callback throws `ResourceNotFoundError`, and the client gets a JSON-RPC error naming the URI (`-32602, No note has the ID "…"`). A URI is an address, not a permission and not a promise that the thing still exists.
- **Creating a note returns its resource URI** in the tool's text, so the model can tell the user what to attach. Nothing changes state on a read: resources stay read-only (practice question 12).

## The prompt, and why prompts are rare

`summarize_notes` takes one optional argument, `tag`. `prompts/get` returns messages, not an answer: the server fills the template and the model does the work in the chat. The message tells the model to call `list_notes`, then `get_note` for each note, to use only what the notes say, and to return at most five bullets.

Prompts are still in the 2026-07-28 spec, but few servers use them. A prompt is a fixed script the user has to find in a menu, and each client shows that menu differently. A skill served over MCP (step 10) is different in three ways: **the model loads it** when the task needs it rather than the user picking it; it loads **on demand**, so it does not sit in every conversation; and it travels as a `skill://` resource with instructions the model can follow across clients, instead of a message template one client may not display. That is why this step keeps the prompt small and step 10 does the real procedure.

## Telling clients the list changed

`create_note` and `delete_note` call `handler.notify.resourcesChanged()` after the KV write. That publishes `notifications/resources/list_changed` to every open `subscriptions/listen` stream **that opted in** and that the same handler instance holds, in the same isolate.

That is a narrower reach than it sounds. Cloudflare runs many copies of a Worker, and this handler is stateless: the listener and the note-creating call may land in different isolates, in which case the notification never arrives. It is fine for this step because a list-changed notice is an optimisation, not the source of truth: the notes live in KV, any client can call `resources/list` again and get the current list, and no data is lost if a notice is missed. Steps that need a reliable push across isolates use Queues or Durable Objects instead.

Watched locally against `npm run dev`, with a listener on one connection and the create on another:

```powershell
# terminal 1: hold the stream open (body in listen.json, below)
curl.exe -N -X POST http://localhost:5173/mcp `
  -H "content-type: application/json" `
  -H "accept: application/json, text/event-stream" `
  -H "mcp-protocol-version: 2026-07-28" `
  -H "mcp-method: subscriptions/listen" `
  --data-binary "@listen.json"

# terminal 2: create a note while it is open
curl.exe -X POST http://localhost:5173/mcp `
  -H "content-type: application/json" `
  -H "accept: application/json, text/event-stream" `
  --data-binary "@create.json"
```

`listen.json` asks for the three list changes; `_meta` is the per-request envelope the 2026-07-28 revision requires, and the two `Mcp-*` headers must agree with it or the server answers `400`:

```json
{"jsonrpc":"2.0","id":100,"method":"subscriptions/listen","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}},"notifications":{"resourcesListChanged":true,"promptsListChanged":true,"toolsListChanged":true}}}
```

```json
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"create_note","arguments":{"title":"Notification test","body":"Created while the listen stream was open.","tags":["test"]}}}
```

The stream answered `notifications/subscriptions/acknowledged`, then `notifications/resources/list_changed` when the note was created (and a second one when it was deleted, in the longer scripted run). The body files are written without a byte-order mark; an inline `-d '{…}'` is fine in an interactive terminal, but a BOM or a mangled quote makes the server answer `Parse error: Invalid JSON`.

## Tool, resource or prompt?

| Feature | Primitive | Why |
| --- | --- | --- |
| `list_notes` | tool | the model decides to look, and it needs arguments (page size, cursor) |
| `get_note` | tool | the model fetches a note mid-answer when a question needs the text |
| `create_note`, `delete_note` | tool | they change state, so they carry annotations and the model calls them deliberately |
| `note://{id}` | resource | fixed data at a stable address that the user chooses to attach |
| `summarize_notes` | prompt | a repeatable script a person picks, with an argument |

Nothing should move today. The duplication is deliberate: a note is reachable as a tool for clients that do not surface resources (`chatgpt.png`-style limits are real), and as a resource for people who want to attach it. Two things would change the answer: a search ("find notes mentioning Karachi") belongs in a tool, because the model supplies the word at the moment it searches (practice question 14), and anything that writes on read belongs in a tool, never a resource.

## Run, test, deploy

```bash
cd step-03-resources-and-prompts
npm install
npm run typecheck   # cf workers types && vp check --no-fmt --no-lint
npm test            # Vitest in the Workers runtime
npm run dev         # cf dev, serves http://localhost:5173/mcp
npm run deploy      # cf deploy
```

## Evidence (12 December 2026)

| Check | Result |
| --- | --- |
| `npm run typecheck` | pass, no type errors in 5 files |
| `npm test` | 8 passed (tools and annotations, KV round trip, pagination, recoverable errors and delete, 8 concurrent creates, resource list and read, template plus missing-note error plus delete, prompt list and fill) |
| Local `POST http://localhost:5173/mcp` | `resources/list` showed the created note with its title and tags; `resources/read note://<id>` returned markdown with the body; a missing UUID returned JSON-RPC `-32602` `No note has the ID …`; `prompts/list` showed `summarize_notes` with an optional `tag`; `prompts/get` filled the tag; after `delete_note` the resource list was empty and 0 notes were left |
| Local notification test | with a `subscriptions/listen` stream open, the create produced `notifications/resources/list_changed`, the delete produced another, and the stream was acknowledged first |
| Live `POST https://learn-mcp-step-03.owais-automates.workers.dev/mcp` | the same eight checks: four tools, `note://{id}` in `resources/templates/list`, the note listed and read as markdown, the missing-note error, the prompt listed and filled with and without a tag, the note deleted and no notes left |
| Worker | `learn-mcp-step-03`, upload 761.22 KiB, startup 50 ms, binding `env.NOTES` (`a8d7e4d2c18b41c4a5d426db8dd175f8`), version `8649c6fe-cd30-40c9-9d33-3707a6f0f00a` |
| Live state after the test | Empty. A note made during the client check (`bf3a196d-…`) stayed visible in `list_notes` on one Worker copy after `get_note` and `delete_note` on another reported it gone — KV's eventual consistency again — and the list converged to `{"notes":[],"count":0}` on a later check. |
| Claude | `claude.png` — "Show me the resources this connector offers and attach the Karachi Foods note…" showed **Used 2 tools, loaded tools** → **Searched available tools: list MCP resources and read resource link**, **Listing resources**, **Reading resource**. Claude reported that **the connector's resource list came back empty**, then read the note directly at `note://a2b88b40-…` and loaded it into the chat: "Ali from Karachi Foods wants the price list on Friday, 18 December 2026", titled "Price list for Ali (Karachi Foods)", tagged `pricing`. The URI worked even though the client's list did not show it. |
| ChatGPT | `chatgpt.png` — the pricing check returned a **Connector capabilities** table listing `list_notes`, `get_note`, `create_note`, `delete_note` (alongside `greet` and `get_time` from the chat environment), a **Karachi Foods — Price List** card tagged `pricing` with the original note text, "Friday, December 18, 2026" and "Contact: Ali", plus a green **Note content included in conversation** badge. ChatGPT said it could not attach the saved note as a separate conversation attachment, and showed no separate prompt menu. |

## Decisions and deviations (and why)

- **Its own resources.** Worker `learn-mcp-step-03` and a new KV namespace `learn-mcp-step-03-notes` (`a8d7e4d2c18b41c4a5d426db8dd175f8`), so steps 1 and 2 stay live and gradeable.
- **`compatibilityDate` is `2026-12-12`** (today in UTC). A local date ahead of UTC is rejected by `cf`.
- **Step 2's `TOOL-DESIGN.md` and `src/examples/bad-notes-tool.ts` were not carried over.** They are step 2's deliverables and are never imported here; copying them would leave dead code in a step that is graded on its own.
- **`handler.notify.resourcesChanged()` rather than `server.sendResourceListChanged()`.** The stateless handler owns the subscriptions and exposes the notifier the 2026 revision expects; the server instance inside the factory does not.
- **The resource list stops at 200 notes.** `resources/list` has no cursor of this server's own, KV pages at 1000 keys, and a smaller cap keeps the response inside a model's context. The template still reads any note by ID, which is why templates exist.
- **The resource parse-rechecks KV values** with the same Zod schema that wrote them, as the tools do: storage is not a schema.
- **The subscription needs the modern envelope.** The first attempts failed with `400`/`-32601` because `subscriptions/listen` is a 2026-only method: it needs the `MCP-Protocol-Version` header, the `Mcp-Method` header and `_meta` in `params`, all three naming `2026-07-28`. The tools keep working over the legacy stateless path, which is why the notification test is the only place this shows up.
- **KV's eventual consistency was visible with real clients, not just in theory.** After the users' `delete_note`, one Worker copy answered `get_note` with "No note has the ID" while another copy's `list_notes` still showed the note. Re-reading after a while gave an empty list. The data is in KV, not in the Worker, so a stale answer is a cache view and not lost state — one more reason not to keep it in memory.

## Connecting the clients

The server URL to add is the line at the top of this file.

- **Claude:** Customize → Connectors. The Free plan allows **one** custom connector, so update the step 2 connector's URL to this step's, or remove it and add this one. "Add custom connector" stays greyed out while another custom connector exists.
- **ChatGPT:** Settings → Connectors (Plugins, formerly developer mode) → update the custom MCP server's URL to this step's.
- **If a client doesn't show resources or prompts,** the MCP Inspector reads them directly: run `npx @modelcontextprotocol/inspector`, choose Streamable HTTP, enter the URL, and open the Resources and Prompts tabs. Client support differs, which is exactly why the notes tools stay.

What to try, in the order that gives the clearest evidence:

1. "Note that Ali from Karachi Foods wants the price list on Friday, tagged pricing."
2. Open the note as a resource and attach it to the conversation (Claude: the connector's resources; ChatGPT: the server's resources), then ask "what does this note say?"
3. Run the `summarize_notes` prompt with `tag` set to `pricing`, and check that the model calls `list_notes` and `get_note` before writing the summary.
4. "Delete the Karachi Foods note" and confirm the resource list no longer shows it.

## Practice questions

Practice: 1 D, 2 A, 3 B, 4 C, 5 D, 6 A, 7 B, 8 C, 9 D, 10 B, 11 C, 12 B, 13 A, 14 D, 15 A _(marked against the step's answers; ungraded, filled in with AI help)_

## Reflection

- **What I learned:** The three primitives are not three ways to do the same thing; they are three different owners. A tool is chosen by the model, a resource by the app or the user, a prompt by the person. Once I saw that, the design stopped being a matter of taste: a note that a rep wants to attach is a resource, a summary the manager asks for is a prompt, and a search the model runs mid-answer stays a tool.
- **What was hard and how I got past it:** The list-changed notification looked broken for a while. `subscriptions/listen` answered `404 Method not found` and then `400`, and the error text named what was missing each time: a method the legacy stateless path does not have, then the `MCP-Protocol-Version` header, then the `Mcp-Method` header, then the `_meta` envelope. Reading those errors instead of guessing turned it into an explanation I could write down, including why the notice only reaches a listener in the same isolate.
- **What I will learn next on my own:** How a resource becomes a widget: the `ui://` scheme in step 9, and why a UI resource is still just a resource with a MIME type the host recognises.
