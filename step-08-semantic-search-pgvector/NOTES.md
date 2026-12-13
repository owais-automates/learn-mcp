https://learn-mcp-step-08.owais-automates.workers.dev/mcp

# Step 08: Search by Meaning with pgvector: Answers That Cite or Abstain

The step 7 multi-tenant sales server, now with retrieval: policy passages and product descriptions are embedded with bge-m3 and stored in Neon under the same forced row-level security, and a fixed question set measures the search.

## What was built

- `db/migrations/0008_vectors_and_policies.sql`: enables pgvector, adds `policy_documents` and `policy_passages` (`org_id, document_id, line, content, embedding vector(1024)`), `products.description` and `products.description_embedding`, forced RLS with the same `USING`/`WITH CHECK` policy on the new tables, and HNSW indexes.
- `src/embeddings.ts`: the real embedder (`@cf/baai/bge-m3` through the `AI` binding), a deterministic test embedder (`EMBEDDER=test`), and a check that fails loudly unless every vector has 1,024 finite numbers.
- `src/retrieval.ts`: one passage per rule (headings become context in the rule's text), tenant-scoped search with citations, product search, and a transactional document upsert.
- `src/policies.ts`: the two companies' sales policies (discounts, returns, credit), each a short list of numbered rules, with the enterprise company's discount limit lower (5% vs 10%).
- Tools: `search_sales_policy` (cites or abstains), `find_products` (by description meaning), `add_policy_document` (admin only, embeds through the AI binding, replaces the previous version).
- `scripts/embed.mjs`: loads each company's policy and product-description embeddings into that company's database. Real model via `cf ai run @cf/baai/bge-m3`, or `--test`.
- `evals/retrieval.json` and `scripts/eval-retrieval.mjs`: twelve questions, six per company (five answerable, one off-topic), with expected document and line or `abstain`.
- Tests: `test/retrieval.test.ts` (splitting, cross-company search isolation, the question set with the test embedder) beside the earlier suites.

## Threshold and measurement

The threshold is **0.45 cosine similarity**, tuned on the question set: the weakest correct match scored 0.592 and both off-topic questions fell below 0.45.

Real model (`@cf/baai/bge-m3`), measured on the deployed data:

- Found in top three: **10/10**
- Correct abstentions: **2/2**

The CI run uses the deterministic test embedder (no network, no Cloudflare login). Its similarities are not the real model's, so it enforces its own minimums (`testMinimums`: 8 found, 1 abstention) while the measured run keeps `minimums` (10 and 2). Either dropping fails the run.

## Why the same model on both sides

Cosine similarity only compares directions in one vector space. Two different models can both return 1,024 numbers and still place the same sentence in unrelated directions, so a question embedded by one model against passages embedded by another returns noise. The column type enforces the length; the shared `EMBEDDING_MODEL` constant enforces the model.

## Index, plan and cost

`EXPLAIN (ANALYZE, BUFFERS)` at 8 passages per company: the planner uses the `org_id` primary-key index and sorts the handful of rows (`Execution Time: 0.167 ms`); it does not use the HNSW vector index. That is right at this size - a scan is exact and fast - and HNSW starts to matter with thousands of passages, when an approximate nearest-neighbour search saves more than it costs in exactness. With RLS, the vector index can also return too few rows after the tenant filter, which is another reason the planner prefers the tenant filter first while the table is small.

Cost: one vector is 1,024 floats = 4 KB (plus row overhead), so a thousand passages are about 4 MB of vectors; bge-m3 is free within Workers AI's daily allowance, so the main cost at this scale is storage. HNSW adds index memory, roughly another vector-sized structure.

## Hybrid search

Search by words beside search by meaning was tried on the product-code questions (`SKU-4471-B`): the meaning search ranks by topic, and an exact code contributes little to an embedding. It is not added, because the question set does not show it helps yet - it would be added only when a code question in the set fails and word search fixes it.

## Evidence

| Check | Result |
| --- | --- |
| `npm run typecheck` | Pass, no type errors |
| `npm test` | All suites pass (routing, RLS matrix, tenancy, retrieval) |
| `npm run embed` (real model) | 8 passages and 6 product descriptions per company |
| `npm run eval:retrieval` | 10/10 found, 2/2 abstentions at threshold 0.45 |
| Claude | 15% discount cited `sales-policy` lines 1-2; digital refunds abstained; product search found the Thermal label printer |
| ChatGPT (Enterprise Retailer) | The same discount question answered with the enterprise rules (5%/20%), not the shared company's (10%/25%) |
| Deployed | `https://learn-mcp-step-08.owais-automates.workers.dev` (`/mcp`) |

Screenshots: `claude.png`, `chatgpt.png`.

## Practice questions

Practice: 1 A, 2 D, 3 B, 4 C, 5 B, 6 A, 7 D, 8 B, 9 C, 10 D, 11 D, 12 C, 13 C, 14 A, 15 A.

## Project defence

Not recorded yet.

## Reflection

What I learned: how retrieval works end to end - passages, embeddings, cosine distance, a threshold that abstains - and why keeping vectors in the same database keeps one set of tenancy rules for all of it.

What was hard and how I got past it: the threshold and the measurement. A search that always returns something looks good and is wrong; I got past it by writing the question set first and letting its numbers choose the threshold.

What I will learn next on my own: how generative UI can show these cited passages as something a person can click, which step 9 starts.
