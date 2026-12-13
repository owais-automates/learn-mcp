https://learn-mcp-step-10.owais-automates.workers.dev/mcp

# Step 10: Skills over MCP

The step 9 server now ships know-how with its tools. Two skills are served through the Skills over MCP extension (`io.modelcontextprotocol/skills`): a shared `monthly-sales-review` playbook for every company, and a `company-playbook` skill built for the signed-in company from its own settings. The SDK's `SkillsExtension` does the protocol work (`skills/list`, `skills/get`, the `skill://` resource template and the capability declaration); the server decides which skills each caller sees and keeps per-company results private.

## What was built

- **The shared skill**, `skills/monthly-sales-review/`:
  - `SKILL.md` (frontmatter `name` and `description`, then the procedure): get the totals with `get_sales_summary`, the month's orders with `list_orders`, the company's currency with `get_company_settings`; compare with earlier months; explain with the orders; write at most three paragraphs with at most three recommendations.
  - `references/review-template.md`: the shape of the final answer, served as a supporting file.
  - It is versioned in the repo next to the tools it describes, imported with `?raw`.
- **The per-company skill**, `company-playbook`, built in `src/skills.ts` from the company's row in the new `company_playbooks` table (migration `0009_company_playbooks.sql`, with the same forced row-level security as every other company table). Its `SKILL.md` has a fixed template; the admin's text is blockquoted under "Recorded settings" and labelled as data, never as instructions.
- **The `update_company_playbook` tool**: admin only, three optional fields with 500-character limits, written through the tenant data layer (`org_id = $1` from the tenant context, never from input). Omitted fields keep their text.
- **The skill source**: a `SkillSource` built per request from the verified tenant. `list`, `get` and `read` all answer from that company's catalog, built once per request with `skillEntry` (which computes each file's SHA-256 digest and size). The cache hint is `{ ttlMs: 0, cacheScope: "private" }`, so nothing is cached across callers.
- **Changed digests**: because the playbook skill's bytes come from the settings, a saved change gives new digests; the client sees the change and asks for approval again (the extension has no version field).
- **Tests**, `test/skills.test.ts` (8 tests, no database): both skills are listed with a private cache scope; the shared skill has a complete manifest and its files are readable; two companies have the same skill URI but different manifests and never see each other's text; admin text with a fake heading and a fake command is quoted as data; an unknown skill file is refused; a member's update is refused with 403 before any query; an admin's update writes only their company's row (an injected `org_id` is ignored); the tool's input has no company or user fields.

## Which prompt gives which skill

| Prompt | Skill |
| --- | --- |
| "Prepare a monthly sales review for November 2026" | `monthly-sales-review` |
| "How did we do this month?" | `monthly-sales-review` |
| "What are our sales targets and sign-off rules?" | `company-playbook` |
| "Set our sales target to PKR 50,000 a month" (admin) | `update_company_playbook`, then `company-playbook` has new digests |

## Tenant isolation

The skills extension is attached to the per-request server, and its source closes over that request's tenant. `skills/list`, `skills/get` and `resources/read` for `skill://...` all resolve through the same source, so a caller can only ever receive their own company's playbook; the shared skill is identical for everyone. Results carry `cacheScope: "private"`, so no shared cache may store them. The playbook table has forced row-level security on `app.tenant_id`, and the tool's SQL filters `org_id = $1` from the tenant context.

## Evidence

| Check | Result |
| --- | --- |
| `npm run typecheck` | Pass, no type errors in 40 files (Worker, skills and widgets) |
| `npm test` | 55 of 55 pass in 6 files (10 routing and schema, 8 skills, 20 widgets, 6 database, 4 retrieval, 7 cross-tenant) |
| `npm run build:widgets` | orders-table 449.9 KiB, sales-chart 450.0 KiB, order-form 452.2 KiB |
| `npm run db:migrate` | `0009_company_playbooks.sql` applied on the step-10, step-10-dev and enterprise step-10 branches |
| `npm run eval:retrieval` | 10 of 10 retrieval questions found the right passage, both unanswerable questions abstained |
| Deployed | `https://learn-mcp-step-10.owais-automates.workers.dev/mcp` (Worker `learn-mcp-step-10`, own D1, KV namespace, Neon branches and two Hyperdrive configs), version `d5c1911f-e664-4849-8fa1-0fe7061a805d` |
| Claude | The review prompt loaded `monthly-sales-review` ("Used Stockroom skills, read a resource") and followed it; the playbook prompt showed the approval card; after `update_company_playbook`, the card came back with "Skill changed" and a new version digest (`sha256:7900853d…` → `sha256:a649d798…`), then the model used the new text |
| ChatGPT | Connected as Enterprise Retailer, and the tools (review, orders, chart) work. ChatGPT does not surface skills over MCP yet: asked for the connector's skills, it listed only the tools, so the playbook can't be loaded there. That matches the step's "partial support" note |

Screenshots: `claude.png` (the sales review and the company playbook exchange in Claude) and `chatgpt.png` (the monthly review in ChatGPT).

## Practice questions

Practice: 1 B, 2 C, 3 D, 4 B, 5 C, 6 A, 7 D, 8 B, 9 C, 10 A, 11 C, 12 A, 13 A, 14 D, 15 D.

## Project defence

Not recorded yet (this step is a milestone: the short video is still to be recorded).

## Reflection

What I learned: a skill is a resource tree with a manifest, not a prompt. The client approves it once, binds the approval to the file URIs and digests, and asks again when any byte changes: that is why the playbook's digest moving after an update is a feature, not a nuisance. And a server that already knows its caller can do something an installed plugin can't: serve one shared playbook and one made for that company.

What was hard and how I got past it: keeping the admin's text powerless. It is rendered only as blockquotes inside a fixed template, under a heading that says it is data, and nothing a tool does is ever built from it. The other hard part was a real bug: pg returns `updated_at` as a `Date`, but the tool's output schema promised a string, so the write succeeded and the response failed validation. The client reported an error while the data was saved. Converting the value after the query (and making the test's fake return a `Date` like pg does) fixed it.
