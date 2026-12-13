https://learn-mcp-step-07.owais-automates.workers.dev/mcp

# Step 07: Multi-Tenant MCP Servers and Databases

The step 6 sales server, made multi-tenant by design: one tenant context per request, a router between the shared database and an enterprise company's own database, per-company settings, member management and a cross-tenant test suite.

See `TENANCY.md` for the isolation-model comparison, the decision and the test results.

## Resources

| Thing | ID or value |
| --- | --- |
| Auth D1 | `learn-mcp-step-07-auth`, `4598797c-a3a0-4fe9-80fd-cd9eb6f81f64` |
| Settings KV | `learn-mcp-step-07-settings`, `9461d6d0921d499a96181178434feea8` |
| Shared database | Neon branch `step-07` (dev: `step-07-dev`) |
| Enterprise database | Neon branch `step-07-enterprise` |
| Shared Hyperdrive | `cbada8dbab844e1587429d51d9d0d0cb` (caching disabled) |
| Enterprise Hyperdrive | `fe55c738134e44ee8dda276df23d3d56` (caching disabled) |

## What was built

- `src/tenant.ts`: the `Tenant` type (company, user, role, tier), `TenantEnvelope`, `tenantKey`, `tenantObjectName`, the router (`companyDatabase`, `forCompany`) and `resolveTenant`.
- `db/migrations/0007_tenants_and_settings.sql`: the `tenants` routing table and `company_settings`, both under row-level security.
- Company tools: `list_my_companies`, `get_company_settings`, `update_company_settings` (admin only, KV-cached under `org:<orgId>:settings`, cache cleared on update), `invite_member` and `remove_member` (admin only).
- `/accept-invitation`: the signed-in page where an invitee accepts, only when their email matches the invitation's.
- The consent page lists the person's companies when they have more than one, so reconnecting is how you switch company.
- Everything from step 6 (orders, summaries, a transactional write, RLS) now goes through the tenant router.

## Accounts used for the browser tests

- The personal company (shared tier): `TEst's company` (`C8TVINPsDwa2FiwcvluZKgfUv6PJF5VW`), created at sign-up.
- The enterprise company: `Enterprise Retailer` (`EntCo7Xk2mNpQ9f3kLm2Qx7Zp1Rt5Vb8Wn`), added in D1 with the same person as admin, so one person belongs to two companies and can pick each in turn when connecting.

## Evidence

| Check | Result |
| --- | --- |
| `npm run typecheck` | Pass, no type errors in 17 files |
| `npm test` | 24/24 pass, including `test/tenancy/tenancy.test.ts` |
| Cross-tenant suite | Every attempt across the line fails: guessed IDs, no-WHERE query, KV key, other company's customer, company you don't belong to, access after removal |
| Migrations | 7 applied in order on `step-07-dev`, `step-07` and `step-07-enterprise` |
| Hyperdrive | Both configs bound, caching disabled on both |
| Claude | Companies, orders and settings of the personal company |
| ChatGPT | Picked Enterprise Retailer at consent; orders came from the enterprise database; admin changed settings; member was refused |
| Deployed | `https://learn-mcp-step-07.owais-automates.workers.dev` (`/mcp`) |

Screenshots: `claude.png`, `chatgpt.png`, `chatgpt-member-refused.png`.

## Practice questions

Practice: 1 D, 2 B, 3 A, 4 C, 5 B, 6 D, 7 C, 8 A, 9 B, 10 C, 11 A, 12 B, 13 D, 14 A, 15 D.

## Reflection

What I learned: how to make tenancy an architecture rather than a habit - one tenant context from the token, one router, and helpers for every store, so each later feature is multi-tenant from its first line.

What was hard and how I got past it: keeping the tool code ignorant of the tier while still testing routing; I got past it by making `companyDatabase` a pure function of the tenant and the bindings, so it can be tested with fake bindings while the tools only ever see a scoped transaction.

What I will learn next on my own: how per-company limits and a dedicated tier protect against noisy neighbours, which step 11's Durable Objects and step 20's billing build on.
