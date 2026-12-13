https://learn-mcp-step-09.owais-automates.workers.dev/mcp

# Step 09: Generative UI with MCP Apps

The step 8 multi-tenant sales server now gives some of its tools a screen. Three React widgets (an orders table, a sales chart and an order form) are bundled into self-contained `ui://` resources that Claude and ChatGPT render in the chat, built only with the standard MCP Apps API (`@modelcontextprotocol/ext-apps`), with nothing client-specific.

## What was built

- **Three widgets** in `widgets/`, written in React:
  - `orders-table.tsx` (OrdersTable): shown with `list_orders`. A table of orders with **Previous page** and **Next page**. Next page calls `list_orders` again through the host with the cursor and the original filters.
  - `sales-chart.tsx` (SalesChart): shown with `get_sales_summary`. A bar chart drawn as an HTML table, so every bar has its label and exact amount as text. The **By month**, **By product** and **By customer** buttons call `get_sales_summary` again through the host.
  - `order-form.tsx` (OrderForm): shown with the new `open_order_form` tool. You pick a customer, add product lines and quantities, and see an estimated total. **Create order** calls `create_order` through the host, shows the saved order, and tells the model about it with `updateModelContext`.
- **The shared widget code** in `widgets/shared/`:
  - `useToolResult.ts` connects to the host with `useApp`. It sets `ontoolinput`, `ontoolresult` and `ontoolcancelled` before connecting, and applies the host's theme and style variables with `useHostStyles`.
  - `styles.ts` reads the standard host CSS variables, with light and dark fallbacks.
  - `types.ts` holds small checks on the result shapes, so a result in the wrong shape shows an error rather than a broken screen.
- **The widget build.** `scripts/build-widgets.mjs` (run with `npm run build:widgets`) bundles each widget with Vite into one minified script and inlines it into one HTML page in `widgets/dist/`, which is git-ignored. It fails if a widget produces a separate asset or goes over 600,000 bytes. `dev`, `build`, `test` and `deploy` run it first.
- **The server side.** `src/widgets.ts` registers the three pages as `ui://stockroom/*.html` resources with `registerAppResource`. Each page has the MIME type `text/html;profile=mcp-app` and a sandbox policy that allows no outside origins (empty `connectDomains` and `resourceDomains`). In `src/index.ts`:
  - `list_orders`, `get_sales_summary` and the new `open_order_form` are registered with `registerAppTool` and `_meta.ui.resourceUri`.
  - The tool descriptions now say which question each tool answers and which screen it shows, so the model picks the right one.
  - Every tool still returns a text summary as well as `structuredContent`, so apps without screens still get an answer.
- **`open_order_form`** is a read-only tool with no input. It returns this company's customers and products, at most 100 of each. Both queries filter by `org_id = $1` from the tenant context, inside the company's transaction.
- **Tests.** `test/widgets.test.ts` has 20 tests:
  - Each page is complete and self-contained: no `<script src>`, no `<link>`, no dynamic import, one `</script>` and no `window.openai`. Each stays under the size budget.
  - `tools/list` links each widget tool to its page, and no widget tool takes a company or user ID.
  - `resources/list` and `resources/read` serve each page with the MCP Apps MIME type and the block-all policy.
  - The widget tools pass only the company from the context to their queries, even when a call injects an `org_id`. `open_order_form` returns a readable error when the database fails.

## Which prompt gives which widget

| Prompt | Tool | Widget |
| --- | --- | --- |
| "Show me last month's orders" | `list_orders` | Orders table |
| "Find the orders from Acme" | `list_orders` | Orders table |
| "How much did we sell each month?" | `get_sales_summary` (by month) | Sales chart |
| "Who are our best customers?" | `get_sales_summary` (by customer) | Sales chart |
| "I want to enter a new order" | `open_order_form` | Order form |
| "Record 3 label printers for Acme" (every detail given) | `create_order` | none (a text confirmation) |

## Tenant isolation

The pages hold no data and are the same for every company. Data reaches a widget only as a tool result. When a widget calls a tool, the host makes the call over the signed-in user's connection, so the server resolves the company from the verified token and re-checks membership and role, exactly as it does for a call the model makes. The widget never holds a token, and no tool takes a company or user ID.

## Evidence

| Check | Result |
| --- | --- |
| `npm run typecheck` | Pass, no type errors in 34 files (Worker and widgets) |
| `npm run build:widgets` | orders-table 449.9 KiB, sales-chart 450.0 KiB, order-form 452.2 KiB |
| `npm test` | 47 of 47 pass in 5 files (routing and schema, widgets, database, retrieval, cross-tenant) against the step 9 Neon branch |
| `npm run build` | Worker bundle 3,706.56 kB, 939.72 kB gzipped |
| `npm run embed` | 8 policy passages and 6 product descriptions embedded per company (real bge-m3 model) |
| `npm run eval:retrieval` | 10 of 10 retrieval questions found the right passage, and both unanswerable questions abstained |
| Each bundle opened in a browser with no host | React mounts and shows its error state, with no console errors |
| Deployed | `https://learn-mcp-step-09.owais-automates.workers.dev/mcp` (Worker `learn-mcp-step-09`, own D1, KV namespace, Neon branch and two Hyperdrive configs) |
| Claude | Prompt "Show me last month's orders" rendered the orders table; "How much did we sell each month?" rendered the chart; "I want to enter a new order" opened the form, and pressing **Create order** saved the order and told the model about it |
| ChatGPT | "Show me last month's orders" rendered the orders table in the chat; "How much did we sell each month?" rendered the chart |

Screenshots: `claude.png` (orders table in Claude) and `chatgpt.png` (orders table in ChatGPT).

Tenant isolation: the widget tools were checked with a call that injects an `org_id` — the server ignores it and uses the company from the token. In the clients, the same account belongs to two companies, and each connection showed only its own company's orders. The connector role sees zero rows in Neon until the tenant is set, so row-level security holds even if a query forgot the filter.

## Practice questions

Practice: 1 C, 2 B, 3 A, 4 D, 5 B, 6 A, 7 C, 8 D, 9 B, 10 A, 11 C, 12 D, 13 B, 14 A, 15 C.

## Project defence

Not recorded yet.

## Reflection

What I learned: how a tool gets a screen. The `ui://` resource and the tool's `_meta.ui.resourceUri` are two separate registrations, the host joins them, and a click in a widget is a tool call the server checks like any other.

What was hard and how I got past it: keeping the widgets portable and safe inside the sandbox. A CDN script would render a blank box, so everything is bundled into one file, and every value is rendered as text, never as HTML.

What I will learn next on my own: how to test a widget in a local test host with sample results, before trying it in Claude and ChatGPT.
