import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { checkFetchableUrl } from "../src/cimd-transport";
import main, {
	AnswerBusinessQuestionInput,
	CompareDesignsInput,
	type Bindings,
} from "../src/index";

// The fetch handler takes the bound env as its second argument. The test
// runtime provides the same bindings via `cloudflare:workers`.
const bindings = env as unknown as Bindings;

describe("CIMD Transport Security", () => {
	it("accepts valid public HTTPS URLs", () => {
		expect(checkFetchableUrl("https://chatgpt.com/oauth/client.json")).toBeNull();
		expect(checkFetchableUrl("https://claude.ai/.well-known/oauth-client")).toBeNull();
	});

	it("rejects non-HTTPS URLs", () => {
		expect(checkFetchableUrl("http://chatgpt.com/oauth/client.json")).toContain("must use https");
	});

	it("rejects URLs with credentials or non-standard ports", () => {
		expect(checkFetchableUrl("https://user:pass@example.com/client.json")).toContain(
			"must not carry credentials",
		);
		expect(checkFetchableUrl("https://example.com:8443/client.json")).toContain(
			"must use the default HTTPS port",
		);
	});

	it("rejects loopback, private IPs, and internal domains", () => {
		expect(checkFetchableUrl("https://localhost/client.json")).toContain("host is not public");
		expect(checkFetchableUrl("https://127.0.0.1/client.json")).toContain("host is not public");
		expect(checkFetchableUrl("https://192.168.1.1/client.json")).toContain("host is not public");
		expect(checkFetchableUrl("https://10.0.0.5/client.json")).toContain("host is not public");
		expect(checkFetchableUrl("https://169.254.169.254/client.json")).toContain("host is not public");
		expect(checkFetchableUrl("https://app.internal/client.json")).toContain("host is not public");
	});
});

describe("Worker Endpoints & Routing", () => {
	it("returns 200 plain text description at root", async () => {
		const req = new Request("https://learn-mcp-step-06.owais-automates.workers.dev/");
		const res = await main.fetch(req, bindings);
		expect(res.status).toBe(200);
		const text = await res.text();
		expect(text).toContain("Stockroom sales MCP server");
	});

	it("serves sign-in page at /sign-in", async () => {
		const req = new Request("https://learn-mcp-step-06.owais-automates.workers.dev/sign-in");
		const res = await main.fetch(req, bindings);
		expect(res.status).toBe(200);
		const html = await res.text();
		expect(html).toContain("Sign in to Stockroom sales");
	});

	it("unauthenticated POST to /mcp returns 401 WWW-Authenticate challenge", async () => {
		const req = new Request("https://learn-mcp-step-06.owais-automates.workers.dev/mcp", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
		});
		const res = await main.fetch(req, bindings);
		expect(res.status).toBe(401);
		expect(res.headers.get("WWW-Authenticate")).toContain("Bearer");
	});

});

describe("Tool input schemas", () => {
	it("accepts only the named business questions", () => {
		expect(AnswerBusinessQuestionInput.safeParse({ question: "monthly_revenue" }).success).toBe(true);
		expect(AnswerBusinessQuestionInput.safeParse({ question: "DROP TABLE orders" }).success).toBe(
			false,
		);
	});

	it("discards any SQL the model tries to send", () => {
		// The tool runs fixed SQL; an extra field is never part of the query.
		const parsed = AnswerBusinessQuestionInput.parse({
			question: "top_products",
			sql: "SELECT * FROM orders",
		});
		expect(parsed).toEqual({ question: "top_products" });
	});

	it("accepts only the comparable questions", () => {
		expect(CompareDesignsInput.safeParse({ question: "customer_cities" }).success).toBe(true);
		expect(CompareDesignsInput.safeParse({ question: "orders" }).success).toBe(false);
	});
});
