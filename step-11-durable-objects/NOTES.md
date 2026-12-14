https://learn-mcp-step-11.owais-automates.workers.dev/mcp

# Step 11: Per-User State with Durable Objects

The step 10 server now keeps per-user state in a Durable Object that is bound in the same Worker. The `UserState` object is one per person, named from the tenant helper from the verified company and user IDs, and it holds that user's draft order plus a per-user write limit of 20 write calls a minute. An object can also set an alarm for itself, so a draft that was never submitted is cleared after 24 hours without a touch.

## What was built

- **The `UserState` Durable Object** (`src/user-state.ts`), exported through `worker.exports` in `cloudflare.config.ts` with `storage: "sqlite"`. It stores the draft (lines, customer) and the write count, allows at most 20 write calls a minute (read-only tools are not limited), and sets a self alarm that clears a draft that has not been submitted for 24 hours.
- **The draft tools** in `src/index.ts`: `add_to_draft` (add a product, or more of one already there), `view_draft` (read the draft), `clear_draft` (empty it) and `submit_draft` (turn the draft into a real order with `create_order`, then clear the draft). `submit_draft` needs a customer and at least one line, and passes the draft's ID as the order's `orderId`, so a retry after a failure sees the order already saved instead of creating it twice. `create_order` is idempotent through the same `orderId`.
- **The write limit** (`checkWriteLimit`) on every write tool (`add_to_draft`, `clear_draft`, `submit_draft`, `create_order` and the order form's create), so a user cannot exceed 20 write calls a minute; the read tools skip it.
- **The object is reached per request** through `exports.UserState.getByName(userObjectName(tenant))`, so whichever copy of the Worker answers finds the same object for that person.
- **Tests**, `test/user-state.test.ts` (7 tests) plus the tenancy test extended for the new name helpers: per-person isolation, cross-company same-userId isolation, the submit token is hidden and stable, the draft is kept until it is saved, 25 simultaneous calls allow exactly 20, a stale alarm clears the draft and a fresh alarm reschedules it.

## Which prompt gives which tool

| Prompt | Tool |
| --- | --- |
| "Using the Stockroom drafts connector, start a draft order for customer c-1 by adding 2 of product p-1." | `add_to_draft` (start the draft) |
| "Add 3 of product p-2 to the same draft." | `add_to_draft` |
| "Show me what is in the draft now." | `view_draft` |
| "Submit the draft order now." | `submit_draft` |
| "Call add_to_draft 25 times at once, 1 unit of product p-1 each, customer c-1. Do not stop on errors." | `add_to_draft`, 20 of the 25 allowed, 5 rate-limited |

## Tenant isolation

The Durable Object is named with the tenant helpers from the verified IDs, never from tool input: per-person objects use `org:<orgId>:user:<userId>`, company-wide objects use the company ID alone. The cross-tenant suite still passes, so no company can reach another company's draft or quota.

## Evidence

| Check | Result |
| --- | --- |
| `npm run typecheck` | Pass, no type errors |
| `npm test` | 62 of 62 pass in 7 files (5 routing and schema, database, retrieval, skills, the 7 new user-state tests, cross-tenant) |
| `npm run eval:retrieval` | 10 of 10 retrieval questions found the right passage, both unanswerable questions abstained |
| Deployed | `https://learn-mcp-step-11.owais-automates.workers.dev/mcp` (Worker `learn-mcp-step-11`), version `cc2c430a-acc4-4dec-9c0a-dc89896e3411`; Durable Object namespace `learn-mcp-step-11_UserState` = `d0af4feec5c34ff688995d6d7e9de4b7` |
| Claude | The custom connector "Stockroom drafts" (server URL `https://learn-mcp-step-11.owais-automates.workers.dev/mcp`) worked for the signed-in company: a draft for customer c-1 with 2 barcode scanners (p-1) and 3 handheld scanners (p-2), viewed and submitted into order `o-1119887e-57ec-40be-bbd8-935628baf9e2` (30,600); 25 `add_to_draft` calls at once gave 20 working calls and 5 `RATE_LIMITED` errors |
| ChatGPT | The plugin "Stockroom drafts" (permission set to allow all tools) worked: the draft was updated with 2 more units of p-1 and 3 of p-2, then submitted into order `o-d673c0b0-cfe4-4358-a64f-4390f0ce970f` (180,600). ChatGPT split the 25-call burst into batches of five, so all 25 calls succeeded there; the rate limit itself is covered by the tests and the Claude run |

## Practice questions

Practice: 1 A, 2 D, 3 B, 4 C, 5 B, 6 D, 7 A, 8 B, 9 C, 10 C, 11 D, 12 B, 13 A, 14 C, 15 D.

## Project defence

Not recorded yet (this step is a milestone: the short video is still to be recorded).

## Reflection

What I learned: a Durable Object gives strongly consistent, per-key state, so the draft for one user is found by a fixed name and the write limit can admit exactly 20 of 25 simultaneous calls. An object can also clean up after itself with an alarm, which is the only feature that clears a draft that was never submitted.

What was hard and how I got past it: making `submit_draft` idempotent. The order is saved first and the draft cleared after, so a retry after a network error must not create a second order; passing the draft's ID as the order's `orderId` fixed it. The other hard part was naming the objects: names must come from the tenant helper and the verified IDs, not from tool input, or one user could reach another user's draft.

What I will learn next on my own: how the alarms behave across object restarts and idle eviction, and how to test that an alarm in the past is not resurrected for a long-idle draft.
