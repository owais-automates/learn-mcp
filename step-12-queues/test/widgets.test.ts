import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { createMcpHandler } from "agents/mcp/server";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { createServer, type ToolContext } from "../src/index";
import { WIDGETS } from "../src/widgets";

// The widget suite. It needs no database: the server runs in-process with
// a stand-in data layer that records every query, so the tests check what
// the MCP Apps host sees (tools/list, resources/read, tools/call) and that
// the widget tools stay scoped to the tenant from the context.

const ORG = "widget-company-a";

type Recorded = { sql: string; params: unknown[] };

/** A ToolContext whose data layer answers from fixed rows and records each query. */
function fakeContext(answer: (sql: string) => unknown[] = () => []): {
	ctx: ToolContext;
	queries: Recorded[];
} {
	const queries: Recorded[] = [];
	const client = {
		query: async (sql: string, params: unknown[] = []) => {
			queries.push({ sql, params });
			return { rows: answer(sql) };
		},
	} as unknown as Client; // only query() is used by the tools under test
	const ctx = {
		tenant: { orgId: ORG, userId: "widget-user", role: "member" },
		companyData: async <T>(work: (client: Client) => Promise<T>) => work(client),
		// This suite never reaches the rate limit; the stand-in always allows.
		userState: { takeWriteSlot: async () => ({ allowed: true, remaining: 19 }) },
	} as unknown as ToolContext; // the other fields are unused by these tools
	return { ctx, queries };
}

let nextId = 1;

/** Send one JSON-RPC request to a fresh stateless handler, as a host would. */
async function rpc(ctx: ToolContext, method: string, params: Record<string, unknown> = {}) {
	const handler = createMcpHandler(() => createServer(ctx));
	const response = await handler.fetch(
		new Request("https://learn-mcp-step-12.example.workers.dev/mcp", {
			method: "POST",
			headers: {
				// The handler checks Host (DNS-rebinding protection); a real
				// request always carries it.
				host: "learn-mcp-step-12.example.workers.dev",
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				"mcp-protocol-version": "2026-07-28",
				// The method (and, for a call or read, its target) is repeated
				// in headers so gateways can route without parsing the body.
				"mcp-method": method,
				...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
				...(typeof params.uri === "string" ? { "mcp-name": params.uri } : {}),
			},
			// The 2026-07-28 spec has no initialize handshake: every request
			// carries the client's version, identity and capabilities itself.
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: nextId++,
				method,
				params: {
					...params,
					_meta: {
						"io.modelcontextprotocol/protocolVersion": "2026-07-28",
						"io.modelcontextprotocol/clientInfo": { name: "widget-test-host", version: "1.0.0" },
						"io.modelcontextprotocol/clientCapabilities": {},
					},
				},
			}),
		}),
	);
	const text = await response.text();
	// The answer may come as JSON or as one server-sent event.
	const json = text.trimStart().startsWith("{")
		? text
		: (text
				.split("\n")
				.find((line) => line.startsWith("data:"))
				?.slice(5) ?? text);
	const message = JSON.parse(json) as { result?: Record<string, unknown>; error?: unknown };
	if (message.error) throw new Error(`${method} failed: ${JSON.stringify(message.error)}`);
	return message.result as Record<string, unknown>;
}

type ListedTool = { name: string; _meta?: { ui?: { resourceUri?: string }; [key: string]: unknown } };

describe("Widget pages", () => {
	for (const widget of Object.values(WIDGETS)) {
		describe(widget.uri, () => {
			it("is a complete HTML page with a root element", () => {
				expect(widget.html.startsWith("<!doctype html>")).toBe(true);
				expect(widget.html).toContain('<div id="root"></div>');
			});

			it("is self-contained: no outside scripts, styles or dynamic imports", () => {
				expect(widget.html).not.toMatch(/<script[^>]*\ssrc=/i);
				expect(widget.html).not.toMatch(/<link\b/i);
				expect(widget.html).not.toMatch(/\bimport\(/);
				// One script tag, so no inlined "</script" ends it early.
				expect(widget.html.match(/<\/script/gi)).toHaveLength(1);
			});

			it("uses no client-specific API", () => {
				expect(widget.html).not.toContain("window.openai");
			});

			it("stays within the size budget", () => {
				expect(widget.html.length).toBeLessThan(600_000);
			});
		});
	}
});

describe("MCP Apps wiring", () => {
	it("links each widget tool to its ui:// resource", async () => {
		const { ctx } = fakeContext();
		const { tools } = (await rpc(ctx, "tools/list")) as { tools: ListedTool[] };
		const uriOf = (name: string) => tools.find((tool) => tool.name === name)?._meta?.ui?.resourceUri;

		expect(uriOf("list_orders")).toBe(WIDGETS.ordersTable.uri);
		expect(uriOf("get_sales_summary")).toBe(WIDGETS.salesChart.uri);
		expect(uriOf("open_order_form")).toBe(WIDGETS.orderForm.uri);
		// create_order has no screen of its own: the form calls it.
		expect(uriOf("create_order")).toBeUndefined();
	});

	it("keeps every widget tool's input free of company or user IDs", async () => {
		const { ctx } = fakeContext();
		const { tools } = (await rpc(ctx, "tools/list")) as {
			tools: Array<ListedTool & { inputSchema: { properties?: Record<string, unknown> } }>;
		};
		for (const name of ["list_orders", "get_sales_summary", "open_order_form", "create_order"]) {
			const properties = Object.keys(tools.find((tool) => tool.name === name)?.inputSchema.properties ?? {});
			expect(properties.filter((key) => /org|company|tenant|user/i.test(key))).toEqual([]);
		}
	});

	it("lists every widget page as a resource", async () => {
		const { ctx } = fakeContext();
		const { resources } = (await rpc(ctx, "resources/list")) as {
			resources: Array<{ uri: string; mimeType?: string }>;
		};
		for (const widget of Object.values(WIDGETS)) {
			expect(resources.find((resource) => resource.uri === widget.uri)?.mimeType).toBe(RESOURCE_MIME_TYPE);
		}
	});

	it("serves each page with the MCP Apps MIME type and a block-all sandbox policy", async () => {
		const { ctx } = fakeContext();
		for (const widget of Object.values(WIDGETS)) {
			const { contents } = (await rpc(ctx, "resources/read", { uri: widget.uri })) as {
				contents: Array<{
					uri: string;
					mimeType: string;
					text: string;
					_meta?: { ui?: { csp?: { connectDomains?: string[]; resourceDomains?: string[] } } };
				}>;
			};
			expect(contents).toHaveLength(1);
			expect(contents[0].mimeType).toBe("text/html;profile=mcp-app");
			expect(contents[0].text).toBe(widget.html);
			expect(contents[0]._meta?.ui?.csp).toEqual({ connectDomains: [], resourceDomains: [] });
		}
	});
});

describe("Widget tools stay in the signed-in company", () => {
	it("open_order_form reads only this company's customers and products", async () => {
		const { ctx, queries } = fakeContext((sql) =>
			sql.includes("FROM customers")
				? [{ customerId: "c-1", name: "Acme" }]
				: [{ productId: "p-1", name: "Label printer", unitPrice: 120 }],
		);
		const result = (await rpc(ctx, "tools/call", { name: "open_order_form", arguments: {} })) as {
			structuredContent: { customers: unknown[]; products: unknown[]; today: string };
			content: Array<{ type: string; text: string }>;
		};

		expect(result.structuredContent.customers).toEqual([{ customerId: "c-1", name: "Acme" }]);
		expect(result.structuredContent.products).toEqual([{ productId: "p-1", name: "Label printer", unitPrice: 120 }]);
		expect(result.structuredContent.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		// A text answer behind the screen, for hosts that show no widgets.
		expect(result.content[0].text).toContain("1 customer(s) and 1 product(s)");

		expect(queries).toHaveLength(2);
		for (const query of queries) {
			expect(query.sql).toContain("org_id = $1");
			expect(query.params[0]).toBe(ORG);
		}
	});

	it("list_orders (the table's Next page) passes the context's company, whatever the arguments", async () => {
		const { ctx, queries } = fakeContext();
		await rpc(ctx, "tools/call", {
			name: "list_orders",
			// An injected org_id is not part of the schema and is never used.
			arguments: { limit: 5, cursor: "2026-01-01|o-1", org_id: "someone-else" },
		});
		expect(queries).toHaveLength(1);
		expect(queries[0].params[0]).toBe(ORG);
		expect(queries[0].params).not.toContain("someone-else");
	});

	it("get_sales_summary (the chart's regroup buttons) passes the context's company", async () => {
		const { ctx, queries } = fakeContext(() => [{ month: "2026-11", revenue: 10 }]);
		const result = (await rpc(ctx, "tools/call", { name: "get_sales_summary", arguments: { by: "month" } })) as {
			structuredContent: { by: string; rows: unknown[] };
		};
		expect(result.structuredContent.by).toBe("month");
		expect(queries[0].params).toEqual([ORG]);
	});

	it("open_order_form returns a readable error when the database fails", async () => {
		const ctx = {
			tenant: { orgId: ORG, userId: "widget-user", role: "member" },
			companyData: async () => {
				throw new Error("connection refused");
			},
		} as unknown as ToolContext;
		const result = (await rpc(ctx, "tools/call", { name: "open_order_form", arguments: {} })) as {
			isError: boolean;
			content: Array<{ text: string }>;
		};
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("could not be opened");
	});
});
