https://learn-mcp-step-06.owais-automates.workers.dev/mcp

# Step 06: Production Data Tools on Neon: Hyperdrive, Writes and Row-Level Security

The step 5 server made production-ready: pooled connections through Hyperdrive, a least-privilege database role, paged and summary reads, a transactional write, and row-level security on every business table.

## What is where

| Data | Store | Why |
| --- | --- | --- |
| Users, sessions, organizations, memberships, OAuth clients | D1 (`learn-mcp-step-06-auth`, id `711d8451-c72b-45d6-b2c4-58419b8440f2`) | Auth data only |
| Sales rows and staging tables | Neon Postgres, branches `step-06` (production) and `step-06-dev` | Business records |

## Hyperdrive: pooling, and why caching is off

Every Worker request may open a database connection, and Workers run in many short-lived isolates. A direct connection per request exhausts Postgres's connection limit under load. **Hyperdrive** sits in front of Neon and pools connections: many short requests share a few long-lived ones, so latency drops and the database stops refusing connections.

The Hyperdrive config for `learn-mcp-step-06` was created with **query caching disabled** (`"caching": { "disabled": true }` in the create request). A cache that keys only on the query text does not know about `app.tenant_id`, the setting row-level security reads: company A and company B run the identical text `SELECT * FROM orders LIMIT 20`, and a cached result could hand B A's rows. The tenant is in the session, not in the SQL, so the cache can't tell the two apart. Turning caching off removes that whole class of leak.

## Branches and roles

- `step-06` is production; `step-06-dev` is a branch of it for development and tests (a Neon branch is an instant copy-on-write copy).
- **Two roles.** `neondb_owner` runs migrations and owns the tables. `mcp_connector` is what the Worker connects as: it can read and write business rows, but it cannot change the schema, has no `TRUNCATE` right and has **NOBYPASSRLS**.
- The connector is created in a migration (`0005_production_roles.sql`), never in the Neon console: a console- or API-created role joins `neon_superuser` and gets `BYPASSRLS`, which skips every policy. (The owner role itself has `BYPASSRLS` on Neon - `FORCE` alone is not enough, which is exactly why the Worker must not use it.)
- Its password is set from `.dev.vars` by `scripts/set-connector-password.mjs`, so no password is ever committed.

## Row-level security

`0006_row_level_security.sql` runs `ENABLE` and `FORCE ROW LEVEL SECURITY` and creates one policy on every table with an `org_id`:

```sql
CREATE POLICY tenant_isolation ON <table> FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
```

- `USING` decides which rows a read, update or delete may see; `WITH CHECK` decides which rows an insert or update may write.
- `FORCE` applies the policies to the table owner too.
- `current_setting('app.tenant_id', true)` returns null when nothing is set, and `null = anything` is never true: a query with no company **sees no rows and can write none**. It fails closed.

`forTenant(ctx, fn)` in `src/db.ts` is the only way tools reach the database. It opens a transaction, calls `set_config('app.tenant_id', $1, true)` with the company from the verified token (a parameter, never tool input), runs the tool's queries and commits. The `true` makes the setting local to the transaction: a pooled connection never carries one company's setting into the next request.

## The tools

- `list_orders` - filters (date range, customer, product) and keyset cursor pagination, with a summary line.
- `get_sales_summary` - totals by month, product or customer; the product and customer summaries include the IDs `create_order` needs.
- `create_order` - validates input, checks the customer and products inside the same transaction that writes, inserts the order and its lines, and copies the catalog price into `unit_price` on purpose (step 5's design). A failure rolls the whole thing back.
- `describe_schema`, `answer_business_question`, `compare_designs` from step 5, now all through `forTenant`.
- `list_company_members` from step 4 (D1).

## The gaps row-level security doesn't cover, and how each is closed

| Gap | Rule here |
| --- | --- |
| Keys that don't carry the company | `org_id` is in every primary key and every foreign key |
| Error messages that reveal a row exists | One identical "not found" message whether the row is missing or another company's |
| `SECURITY DEFINER` functions | None exist in `public`/`staging`; a test checks it |
| Views that run with the owner's rights | None exist; a test fails any view that isn't `security_invoker` |
| `TRUNCATE` (RLS doesn't apply to it) | Not granted to the connector |
| Cache that ignores the company | Hyperquery caching disabled on the Hyperdrive config |
| Logs and errors holding rows | Tools log no row values, only messages |

## The data matrix, and which check catches which bug

`test/database.test.ts` acts as one company against every business table and tries every forbidden path - read, insert, update and delete of the other company's rows - while also checking the allowed path still works. It then calls the real tool code with company A's context. Fixture rows are namespaced per company and removed afterwards.

Planted bugs, run one at a time and then removed:

| Planted bug | Data matrix | Query check |
| --- | --- | --- |
| `orders` policy changed to `WITH CHECK (true)` | **Caught**: "an order for another company must be refused by WITH CHECK: expected 'allowed' to be 'refused'" | Not caught (the SQL is fine) |
| `list_orders` changed to open its own connection instead of `forTenant` | **Caught**: "list_orders should find company A's order: expected 0 to be greater than 0" - with no company set, RLS returns nothing | Not caught (the SQL still has its org filter) |
| `list_orders`' `WHERE o.org_id = $1` removed | **Not caught**: RLS still hides the other company's rows, so the results look the same | **Caught**: "a business query has no org_id = $n filter" |

The third bug is the lesson: the matrix proves the database keeps companies apart, not that the queries are right. A missing filter doesn't leak while RLS holds - but it silently returns wrong results, and it becomes a leak the moment a query runs on a connection that bypasses RLS. The query check covers what the matrix structurally cannot.

## Evidence

| Check | Result |
| --- | --- |
| `npm run typecheck` | Pass, no type errors in 16 files |
| `npm test` | 16/16 pass (routing, schemas, RLS metadata, role attributes, fail-closed, data matrix, query check) |
| Migrations on `step-06-dev` and `step-06` | 6 applied in order, once each |
| Hyperdrive | `d91659ff55b040398c614201a3e0be25`, caching disabled, bound as `HYPERDRIVE` |
| Deployed | `https://learn-mcp-step-06.owais-automates.workers.dev` (`/mcp`) |
| Claude | Listed orders, sales by product, created an order (2 x Shelving unit for Chenab, 19,600) and listed it back |
| ChatGPT | Listed orders, sales by customer, created an order (1 x Barcode scanner for Acme, 7,500) and verified it |
| Planted bugs | Each caught by the check named above, then removed |

Screenshots: `claude.png`, `chatgpt.png`.

## Practice questions

Practice: 1 B, 2 C, 3 A, 4 D, 5 B, 6 A, 7 D, 8 C, 9 C, 10 B, 11 A, 12 D, 13 D, 14 B, 15 C.

## Reflection

What I learned: how pooling, transactions and row-level security fit together - the database can enforce the tenant boundary itself, but only if the setting that names the tenant is scoped to one transaction and the role that connects can't bypass the policies.

What was hard and how I got past it: making a test that can actually fail - my first matrix passed a planted policy bug because a primary-key clash refused the write before the policy did, so I made the fixtures unique per company and accepted only an RLS error as a pass.

What I will learn next on my own: how to keep the policies honest as the schema grows, by making the matrix discover tables instead of listing them.
