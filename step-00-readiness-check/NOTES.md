# Step 00 — Readiness Check: Notes

**Live `/mcp` URL:** none — step 00 deploys nothing.

**Done when:** my fork is cloned and clean, every tool prints a version, all seven checks pass (or the reading is recorded), and this file is committed, tagged `step-00-done` and pushed.

## Environment

| Tool | Version | Notes |
| --- | --- | --- |
| OS | Windows 10 Pro 22H2 (19045) | PowerShell 5.1 |
| Git | 2.55.0.windows.1 | `C:\Program Files\Git\cmd\git.exe` |
| Node.js | 24.22.3 | upgraded from 24.17.0 on 2026-12-11; step 00 needs 24.22.1+ because the MCP Inspector refuses older 24.x |
| npm | 12.0.2 | |
| GitHub CLI | 2.106.0 | signed in as `owais-automates` |
| Cloudflare CLI (`cf`) | not installed yet | deliberately deferred: `cf` is a per-project dev dependency (~280 MB) that step 01's `npm install` brings in. Verify with `npx cf --version` there |

**Repository state at the start of step 00:** `origin` = `https://github.com/owais-automates/learn-mcp.git` (my fork), branch `main` tracking `origin/main`, working tree clean, local HEAD identical to `panaversity/learn-mcp` main (`923eb7d`).

## The seven checks

| Check | Passed? | What I read / evidence |
| --- | --- | --- |
| 1. Git and GitHub | Yes | Forked `panaversity/learn-mcp` to `owais-automates`, cloned it, verified `origin` is my fork and the tree is clean. Commit, tag and push are done by me in GitHub Desktop; the agent never commits. |
| 2. The terminal | Yes | `node --version`, `npm --version`, `git --version` all print. Set `$env:STOCKROOM_ENV = "dev"` and read it back; a new shell prints nothing, because an environment variable belongs to one process, not the machine. Read Book 13.2 and F0. |
| 3. Reading TypeScript | Yes | Predict-then-check test passed: `quantity: 2.5` fails `.int()` so `safeParse` fails and the function returns before any request; `await` waits on `fetch`'s promise before reading `res.ok`/`res.status`; a 404 returns `res.ok === false` and therefore the `Stock service answered 404` message. |
| 4. HTTP, JSON and APIs | Yes | A successful request is `200 OK`, a JSON body carries `content-type: application/json`, and a missing repository is `404 Not Found`. Also checked live from this machine: npm registry `200`, Cloudflare `200`. |
| 5. SQL basics | Yes | Predicted one row, `Karachi Foods \| 500`: `WHERE o.total > 100` removes the 50 order before grouping, so customer 2 has no rows left and does not appear. `orders.customer_id` is a foreign key to `customers.id`. |
| 6. Keeping secrets safe | Yes | Locally a Worker reads `NEON_URL` from `.dev.vars` (git-ignored; commit `.dev.vars.example` with placeholders). In production it is a Worker secret — `npx cf workers secrets update NEON_URL` on the current Cloudflare CLI (`npx wrangler secret put` is the older equivalent). If a key reaches the public fork, **rotate it first**, then clean up; deleting the commit is not enough. |
| 7. Working with the agent | Yes | This fork is driven by **OpenCode** (the zero-cost route in `docs/quratulain-zero-cost-ai-workflow.md`) rather than a Claude project. Rules live in `~/.config/opencode/opencode.json` (68 permission rules): routine commands are allowed, deploys and remote D1 migrations ask, and `git commit`, `git tag`, `git push`, `cf workers secrets`/`wrangler secret put`, reading `.dev.vars`/`.env`, and editing bootcamp-owned files are denied. Verified: `git push --dry-run` and `git commit --dry-run` are both refused by the permission layer with `permission.rejected`, not merely discouraged by a prompt. |

## Work done by hand

- Installed the Node 24 LTS upgrade myself (`winget upgrade OpenJS.NodeJS.24`).
- The commit, tag and push for this step are done by me in GitHub Desktop, not by the agent.
- The agent may read Git status and diffs, but has no permission to commit, tag or push. Proof: the deny rules above, tested.

## Reflection

- **What I learned:** I learned how to verify my development environment, understand Zod validation, asynchronous fetch requests, HTTP responses, SQL filtering and aggregation, and how local and production secrets are managed.
- **What was hard and how I got past it:** Understanding some of the TypeScript and SQL behaviour was challenging initially. I worked through practical examples and checked what the code would actually return instead of just memorizing the concepts.
- **What I will learn next on my own:** I want to understand how MCP servers work, how to create and expose MCP tools, and how to deploy a working MCP server using Cloudflare Workers.
