# Tenancy decision record

One deployment serves many companies. This record compares the isolation models, records the choice, and lists what proves it.

## The three models

| Model | Isolation | Cost | Migrations | Noisy neighbours | Backups and compliance | Fits |
| --- | --- | --- | --- | --- | --- | --- |
| **Shared tables with row-level security** (pool) | Rows are kept apart by policies; one bug outside the policy is one bug for everyone | Lowest: one database, one Neon branch | Run once | One company's load can slow the others (mitigated with per-company limits) | One backup covers everyone; restore means careful per-company surgery | Many small companies |
| **Schema per company** (bridge) | Stronger: each company has its own tables, but the same database and role | Middle: one schema and many objects per company | Run once per schema (800 companies = 800 runs) | Still shares one database's CPU and connections | Better per-company exports; the catalog grows with every company | Dozens of companies that need clearer separation |
| **Database (or Neon project) per company** (silo) | Strongest: separate databases, separate credentials, separate compute | Highest: one database, branch and connection config per company | Run per database (a script must reach them all) | Isolated: each company has its own compute | Independent backups and restore; easiest compliance story | A few large or regulated companies |

The names are the book's: pool, bridge and silo.

## The decision

- **Shared tables with row-level security for most companies**: Stockroom's small distributors share one Neon database (branch `step-07`), one Hyperdrive config and one schema. Row-level security, forced on every business table, keeps their rows apart, and each company's settings are cached under its own KV key.
- **A dedicated Neon database for the enterprise tier**: one large retailer that requires its data in its own database gets its own Neon branch (`step-07-enterprise`) and its own Hyperdrive config. The same numbered migrations run on both.
- **A schema per company is not used**: it sits between the two, and for hundreds of small companies it multiplies migrations without giving the enterprise customer what it asked for.

The choice is per customer, not per code base: `tenants` records each company's tier, and the tenant router (`companyDatabase` in `src/tenant.ts`) is the only place that turns it into a connection. No tool knows which tier it serves.

## How the company travels

| Place | Carries the company as |
| --- | --- |
| The token | `org_id` claim, chosen when the person connects |
| The request | `Tenant { orgId, userId, role, tier }`, resolved once per request from the token, D1 membership and the `tenants` table |
| Postgres | `app.tenant_id` for one transaction, read by every RLS policy |
| KV | `org:<orgId>:settings` (`tenantKey`) |
| Durable Objects (later steps) | `org:<orgId>` (`tenantObjectName`) |
| Queues, Workflows, tasks, events (later steps) | `TenantEnvelope { orgId, userId, requestId }`, re-checked by the handler |

Membership and role are re-read from D1 on every request, so a removed member or a demoted admin loses access on the next call, not when the token expires. The company a connection speaks for is chosen at connect time: the consent page lists the person's companies and sets the session's active one. There is no `switch_company` tool, and no tool takes an `org_id` or `user_id`.

## Invitations: the limit this deployment has

The server sends no email. An invitation is accepted on the `/accept-invitation` page, signed in, and only when the signed-in account's email matches the invitation's email. This deployment does not enforce email verification (there is no mail to verify with), so the invitation link itself is the second factor: it is only given to the invitee. A deployment with a mail provider should require `emailVerified` before accepting.

## Test results

`npm test` - 24/24 pass, in `test/tenancy/tenancy.test.ts` among them:

- Tenant helpers put the company in every key and name.
- The router sends the shared tier to the shared config and the enterprise tier to the enterprise one.
- A guessed order ID returns nothing.
- A query with its `WHERE` clause removed still returns only the caller's rows (RLS blocks it).
- One company's KV cache entry is invisible to another.
- A tool asked for another company's customer returns no orders.
- Switching to a company the user does not belong to is refused.
- Access after removal is refused on the next call, with a still-valid token.

In the browser: Claude, signed in to the personal company, listed both companies, its orders and its settings. ChatGPT, reconnected and picking Enterprise Retailer on the consent page, listed orders from the enterprise database and changed its settings as admin; after the user was demoted to member, the same change was refused with a 403-style message and no settings changed.
