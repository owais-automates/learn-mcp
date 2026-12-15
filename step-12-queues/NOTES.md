https://learn-mcp-step-12.owais-automates.workers.dev/mcp

# Step 12: Background Work with Queues

The step 11 server can still answer a tool call in a second, but an import of thousands of orders has to start before the call can return. This step adds two queues and makes the Worker's queue consumer write the rows into Neon in the background, retrying messages that fail and moving the ones that keep failing to a dead-letter queue. A CSV is read by the `bulk_import_orders` tool, split into batches of 50, and put on the queue; the consumer then validates each row, writes the good ones as orders, records the bad ones as failed rows, and `get_import_status` reports the progress of the import, counts coming from the rows themselves.

## What was built

- **Two queues and their config** in `cloudflare.config.ts`: `learn-mcp-step-12-order-imports` (id `0a25e3cfba124453bdae623abf23c6f4`) and its dead-letter queue `learn-mcp-step-12-order-imports-dlq`. The Worker binds the first as the producer (`bindings.queue`) and consumes both: `triggers.queue` for the imports queue with batch size 10, a 5-second batch timeout, max retries 3 and a 60-second retry delay, and a second `triggers.queue` for the dead-letter queue.
- **The producer side** (`bulk_import_orders` in `src/index.ts`): it checks the step 11 write limit first, parses and shape-checks the CSV (header exactly `customer_email,ordered_on,product_id,quantity`, at most 100,000 characters and 2,000 rows), records one `imports` row for the signed-in user's company in Neon, splits the rows into batches of 50 and sends one queue message per batch. Each message carries the step 7 tenant envelope (`orgId`, `userId`, `requestId`) plus the `importId` and the rows, so the background work knows who started it. The tool answers with the `importId` at once, before any row is written.
- **The consumer** (`src/imports.ts`): the Worker's `queue()` handler dispatches on `batch.queue` to the import consumer or the dead-letter consumer. The import consumer re-checks that the user in the message envelope is still a member of the company (a removal mid-import refuses the remaining rows instead of writing them), checks that the import belongs to that company and that the envelope user owns it, then processes each batch in one transaction: a row already in `import_rows` is skipped (a repeated delivery does nothing), a bad row is recorded as `failed` with its reason, and a good row is written as an order with the deterministic ID `imp-<importId>-<rowNumber>` (an order and its line are saved together). The dead-letter consumer marks the rows of a message that ran out of retries as failed, so an import always finishes.
- **`get_import_status`** in `src/index.ts`: reads the imports of the signed-in user only, with done/failed counts and reasons from `import_rows`, and names the first few failed rows.
- **Migration `db/migrations/0010_imports.sql`**: `imports` and `import_rows` with row-level security, like every other business table.
- **Tests**, `test/imports.test.ts` (14 tests): CSV shape checks and batching; a message that arrives twice writes one order and one progress row; a bad row is reported as failed while good rows in the same batch are saved; a removed member makes the consumer refuse the import; the dead-letter consumer marks rows failed; import status is tenant-scoped. The database matrix now covers the two new tables too.

## Which prompt gives which tool

| Prompt | Tool |
| --- | --- |
| "Using the Stockroom imports connector, import these order rows (CSV): …" | `bulk_import_orders` |
| "Is my import done?" | `get_import_status` |

## Tenant isolation

Every queue message carries the tenant envelope set from the verified token, and the consumer reads the company and user from that envelope, never from the rows: a message for another company's import is dropped, and the import is only written in the company's own database through the step 7 tenant router. `get_import_status` lists only the signed-in user's imports in that company. The cross-tenant suite still passes, so no company can reach another company's imports or rows.

## Authority at run time

A test removes the user mid-import; the remaining batches are refused and the import is marked refused with a reason, and no row of that import is written.

## Evidence

| Check | Result |
| --- | --- |
| `npm run typecheck` | Pass, no type errors |
| `npm test` | 76 of 76 pass in 8 files (routing and schema, database, retrieval, skills, the new user-state tests, cross-tenant, the 14 new import tests) |
| Deployed | `https://learn-mcp-step-12.owais-automates.workers.dev/mcp` (Worker `learn-mcp-step-12`), version `4920921f-f35f-4a2e-85f6-444e3da51b4d`; queues `learn-mcp-step-12-order-imports` (id `0a25e3cfba124453bdae623abf23c6f4`) and `learn-mcp-step-12-order-imports-dlq` (id `33ce747e96064c87a2faa173eb6eedee`) |
| Claude | The custom connector "Stockroom imports" (server URL `https://learn-mcp-step-12.owais-automates.workers.dev/mcp`) worked: the demo CSV was imported with 7 rows, 4 good and 3 deliberately bad (an impossible date, an unknown product ID and an unknown customer email); the import ID was returned at once, then the status showed 4 of 7 rows done, 3 failed, and the three failures with their reasons (rows 3, 4 and 5). `claude.png` shows the import being started and its status |
| ChatGPT | The plugin "Stockroom imports" (permission set to allow all tools) worked the same way: a second import with the same CSV, then the status of it (4 done, 3 failed with reasons); `chatgpt.png` shows the import being started and its status |

## Practice questions

Practice: 1 B, 2 D, 3 A, 4 C, 5 D, 6 B, 7 A, 8 C, 9 D, 10 A, 11 B, 12 A, 13 B, 14 D, 15 C.

## Project defence

Not recorded yet (this step's defence video is still to be recorded).

## Reflection

What I learned: a queue turns work that is too big for one tool call into many messages, and because delivery is at least once, every write is idempotent - each CSV row gets the order ID `import ID plus row number`, so a retried message finds the row already done and does nothing.

What was hard and how I got past it: making the consumer safe to repeat was the hard part - the order, its lines and the `import_rows` progress row are written in one transaction per batch, and the order ID is derived from the import ID and row number, so a duplicate delivery cannot create a second order or double-count a row in the status.

What I will learn next on my own: how the dead-letter path behaves when a message fails for a reason that retries cannot fix, and how to observe the queue backlog with `cf queues metrics`.

## Looking ahead: file uploads

In this step the CSV travels as text inside the tool call, so it passes through the model's context and is limited to 100,000 characters and 2,000 rows. Once the MCP File Uploads extension ships in clients, `bulk_import_orders` would change so the client sends the file to storage first: the server would give a pre-signed upload target (for example to Cloudflare R2 under an `org:<orgId>:` key, from the verified company), the rows would then arrive as data without passing through the model's context, and the step's size and row limits could be relaxed.
