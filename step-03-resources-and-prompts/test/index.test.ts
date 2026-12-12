import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vite-plus/test";

const MCP_URL = "https://example.com/mcp";

type JsonRpcResponse = {
	jsonrpc: string;
	id: number;
	result?: {
		content?: Array<{ type: string; text?: string }>;
		structuredContent?: Record<string, unknown>;
		isError?: boolean;
		tools?: Array<{
			name: string;
			annotations?: Record<string, unknown>;
		}>;
		resources?: Array<{
			uri: string;
			name: string;
			title?: string;
			description?: string;
			mimeType?: string;
		}>;
		resourceTemplates?: Array<{
			uriTemplate: string;
			name: string;
			mimeType?: string;
		}>;
		contents?: Array<{ uri: string; mimeType?: string; text?: string }>;
		prompts?: Array<{
			name: string;
			description?: string;
			arguments?: Array<{ name: string; required?: boolean }>;
		}>;
		messages?: Array<{
			role: string;
			content: { type: string; text?: string };
		}>;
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

let nextId = 1;

function callTool(name: string, args: Record<string, unknown>) {
	return mcpRequest({
		jsonrpc: "2.0",
		id: nextId++,
		method: "tools/call",
		params: { name, arguments: args },
	});
}

function resourcesList() {
	return mcpRequest({ jsonrpc: "2.0", id: nextId++, method: "resources/list", params: {} });
}

function readResource(uri: string) {
	return mcpRequest({ jsonrpc: "2.0", id: nextId++, method: "resources/read", params: { uri } });
}

async function createNote(title: string, tags: string[] = []): Promise<JsonRpcResponse> {
	return callTool("create_note", { title, body: `Body for ${title}`, tags });
}

/** Start every test from an empty namespace so counts are exact. */
async function clearNotes(): Promise<void> {
	let cursor: string | undefined;

	do {
		const page = await env.NOTES.list({ prefix: "note:", cursor });
		await Promise.all(page.keys.map((key) => env.NOTES.delete(key.name)));
		cursor = page.list_complete ? undefined : page.cursor;
	} while (cursor);
}

describe("notes MCP server", () => {
	beforeEach(async () => {
		await clearNotes();
	});

	it("lists the four notes tools with their annotations", async () => {
		const reply = await mcpRequest({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/list",
			params: {},
		});

		const tools = reply.result?.tools ?? [];
		const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

		expect(Object.keys(byName).sort()).toEqual([
			"create_note",
			"delete_note",
			"get_note",
			"list_notes",
		]);

		expect(byName.list_notes?.annotations?.readOnlyHint).toBe(true);
		expect(byName.get_note?.annotations?.readOnlyHint).toBe(true);
		expect(byName.create_note?.annotations?.readOnlyHint).toBe(false);
		expect(byName.delete_note?.annotations?.destructiveHint).toBe(true);
	});

	it("stores a created note in KV and reads it back in full", async () => {
		const created = await createNote("Call with Karachi Foods");
		const id = created.result?.structuredContent?.id as string;

		// Read straight from KV: this is what a different Worker copy would do.
		const stored = await env.NOTES.get(`note:${id}`, "json");
		expect(stored).toMatchObject({ title: "Call with Karachi Foods" });

		const fetched = await callTool("get_note", { id });
		expect(fetched.result?.structuredContent).toMatchObject({
			id,
			title: "Call with Karachi Foods",
			body: "Body for Call with Karachi Foods",
			tags: [],
		});
	});

	it("pages list_notes with a cursor and returns summaries without bodies", async () => {
		await createNote("First note");
		await createNote("Second note");
		await createNote("Third note");

		const firstPage = await callTool("list_notes", { limit: 2 });
		const first = firstPage.result?.structuredContent as {
			notes: Array<Record<string, unknown>>;
			count: number;
			nextCursor?: string;
		};

		expect(first.count).toBe(2);
		expect(first.nextCursor).toEqual(expect.any(String));
		for (const note of first.notes) {
			expect(note.body).toBeUndefined();
		}

		const secondPage = await callTool("list_notes", {
			limit: 2,
			cursor: first.nextCursor,
		});
		const second = secondPage.result?.structuredContent as {
			notes: Array<Record<string, unknown>>;
			count: number;
		};

		expect(second.count).toBe(1);

		const titles = [...first.notes, ...second.notes].map((note) => note.title);
		expect(titles.sort()).toEqual(["First note", "Second note", "Third note"]);
	});

	it("returns a recoverable error for an unknown note, and deletes for real", async () => {
		const missing = await callTool("get_note", {
			id: "00000000-0000-4000-8000-000000000000",
		});

		expect(missing.result?.isError).toBe(true);
		expect(missing.result?.content?.[0]?.text).toContain("list_notes");

		const created = await createNote("Delete me");
		const id = created.result?.structuredContent?.id as string;

		const deleted = await callTool("delete_note", { id });
		expect(deleted.result?.structuredContent).toMatchObject({
			id,
			title: "Delete me",
			deleted: true,
		});

		const afterDelete = await callTool("get_note", { id });
		expect(afterDelete.result?.isError).toBe(true);

		// A second delete is a recoverable error, not a crash.
		const again = await callTool("delete_note", { id });
		expect(again.result?.isError).toBe(true);
	});

	it("keeps every note when eight creates run at once", async () => {
		const titles = Array.from(
			{ length: 8 },
			(_, index) => `Concurrent ${String(index + 1).padStart(2, "0")}`,
		);

		const replies = await Promise.all(titles.map((title) => createNote(title)));
		const ids = replies.map((reply) => reply.result?.structuredContent?.id as string);

		expect(new Set(ids).size).toBe(8);

		const listed = await callTool("list_notes", { limit: 50 });
		const listedTitles = (
			listed.result?.structuredContent as { notes: Array<{ title: string }> }
		).notes.map((note) => note.title);

		for (const title of titles) {
			expect(listedTitles.filter((value) => value === title)).toHaveLength(1);
		}
	});

	it("lists each note as a note:// resource and reads it back as markdown", async () => {
		const created = await createNote("Karachi Foods call", ["pricing", "follow-up"]);
		const id = created.result?.structuredContent?.id as string;

		const list = await resourcesList();
		const resources = list.result?.resources ?? [];
		const resource = resources.find((entry) => entry.uri === `note://${id}`);

		expect(resource).toBeDefined();
		expect(resource?.title).toBe("Karachi Foods call");
		expect(resource?.mimeType).toBe("text/markdown");

		const read = await readResource(`note://${id}`);
		const text = read.result?.contents?.[0]?.text ?? "";

		expect(read.result?.contents?.[0]?.mimeType).toBe("text/markdown");
		expect(text).toContain("# Karachi Foods call");
		expect(text).toContain("Tags: pricing, follow-up");
		expect(text).toContain("Body for Karachi Foods call");
	});

	it("advertises the note://{id} template, closes the list on delete, and 404s an unknown note", async () => {
		const created = await createNote("Keeper");
		const id = created.result?.structuredContent?.id as string;

		const templates = await mcpRequest({
			jsonrpc: "2.0",
			id: nextId++,
			method: "resources/templates/list",
			params: {},
		});
		const template = (templates.result?.resourceTemplates ?? []).find(
			(entry) => entry.uriTemplate === "note://{id}",
		);
		expect(template).toBeDefined();
		expect(template?.mimeType).toBe("text/markdown");

		// A URI is an address, not a permission and not a promise: the client
		// gets a JSON-RPC error, and the server stays up.
		const missing = await readResource("note://00000000-0000-4000-8000-000000000000");
		expect(missing.error).toBeDefined();
		expect(missing.error?.message).toContain("No note has the ID");

		await callTool("delete_note", { id });

		const after = await resourcesList();
		const uris = (after.result?.resources ?? []).map((entry) => entry.uri);
		expect(uris).not.toContain(`note://${id}`);
	});

	it("offers summarize_notes as a prompt with an optional tag, and fills it in", async () => {
		const list = await mcpRequest({
			jsonrpc: "2.0",
			id: nextId++,
			method: "prompts/list",
			params: {},
		});
		const prompt = (list.result?.prompts ?? []).find((entry) => entry.name === "summarize_notes");

		expect(prompt).toBeDefined();
		expect(prompt?.arguments?.map((argument) => argument.name)).toEqual(["tag"]);
		expect(prompt?.arguments?.[0]?.required).not.toBe(true);

		const filled = await mcpRequest({
			jsonrpc: "2.0",
			id: nextId++,
			method: "prompts/get",
			params: { name: "summarize_notes", arguments: { tag: "pricing" } },
		});
		const text = filled.result?.messages?.[0]?.content?.text ?? "";

		expect(filled.result?.messages?.[0]?.role).toBe("user");
		expect(text).toContain('tagged "pricing"');
		expect(text).toContain("list_notes");

		const withoutTag = await mcpRequest({
			jsonrpc: "2.0",
			id: nextId++,
			method: "prompts/get",
			params: { name: "summarize_notes", arguments: {} },
		});
		expect(withoutTag.result?.messages?.[0]?.content?.text).toContain("Summarize my recent notes.");
	});
});
