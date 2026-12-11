import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";

const MCP_URL = "https://example.com/mcp";

type JsonRpcResponse = {
	jsonrpc: string;
	id: number;
	result?: {
		content?: Array<{ type: string; text?: string }>;
		structuredContent?: Record<string, unknown>;
		tools?: Array<{ name: string }>;
	};
	error?: { code: number; message: string };
};

/**
 * Send one JSON-RPC request to the Worker's /mcp endpoint and return the
 * reply. Streamable HTTP may answer as JSON or as a single SSE event, so
 * both shapes are handled.
 */
async function mcpRequest(body: unknown): Promise<JsonRpcResponse> {
	const response = await exports.default.fetch(MCP_URL, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
		},
		body: JSON.stringify(body),
	});

	const text = await response.text();
	const contentType = response.headers.get("content-type") ?? "";

	if (!response.ok) {
		throw new Error(`HTTP ${response.status}: ${text}`);
	}

	if (contentType.includes("text/event-stream")) {
		const data = text
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trim())
			.filter(Boolean);

		if (data.length === 0) {
			throw new Error(`No SSE data in response: ${text}`);
		}

		return JSON.parse(data[data.length - 1]) as JsonRpcResponse;
	}

	return JSON.parse(text) as JsonRpcResponse;
}

function callGreet(name: string): Promise<JsonRpcResponse> {
	return mcpRequest({
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: { name: "greet", arguments: { name } },
	});
}

describe("hello-world MCP server", () => {
	it("lists the greet and get_time tools", async () => {
		const reply = await mcpRequest({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/list",
			params: {},
		});

		const names = (reply.result?.tools ?? []).map((tool) => tool.name).sort();
		expect(names).toEqual(["get_time", "greet"]);
	});

	it("returns the caller's own name in every concurrent greeting", async () => {
		// Zero-padded so that no name is a substring of another ("Caller 01"
		// is not inside "Caller 10"), which keeps the negative check honest.
		const names = Array.from(
			{ length: 20 },
			(_, index) => `Caller ${String(index + 1).padStart(2, "0")}`,
		);

		const replies = await Promise.all(names.map((name) => callGreet(name)));

		replies.forEach((reply, index) => {
			const expected = names[index];
			const text = reply.result?.content?.[0]?.text ?? "";
			const structured = reply.result?.structuredContent?.greeting ?? "";

			expect(text).toBe(`Hello, ${expected}! Welcome to Stockroom.`);
			expect(structured).toBe(`Hello, ${expected}! Welcome to Stockroom.`);
		});

		// No reply may contain another caller's name.
		replies.forEach((reply, index) => {
			const text = reply.result?.content?.[0]?.text ?? "";
			const others = names.filter((_, other) => other !== index);
			for (const other of others) {
				expect(text).not.toContain(other);
			}
		});
	});

	it("returns a time for a named timezone", async () => {
		const reply = await mcpRequest({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "get_time", arguments: { timezone: "Asia/Karachi" } },
		});

		expect(reply.result?.structuredContent?.timezone).toBe("Asia/Karachi");
		expect(reply.result?.content?.[0]?.text).toContain("Asia/Karachi");
	});

	it("returns a recoverable error for an unknown timezone", async () => {
		const reply = await mcpRequest({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "get_time", arguments: { timezone: "Mars/Olympus" } },
		});

		const text = reply.result?.content?.[0]?.text ?? "";
		expect(text).toContain("IANA");
	});
});
