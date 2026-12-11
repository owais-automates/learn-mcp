import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const GreetInput = z.object({
	name: z
		.string()
		.min(1)
		.max(100)
		.describe("The name of the person to greet, for example Owais."),
});

const GreetOutput = z.object({
	greeting: z.string().describe("The greeting that was returned to the user."),
});

const GetTimeInput = z.object({
	timezone: z
		.string()
		.min(1)
		.max(64)
		.optional()
		.describe(
			"An IANA timezone name such as Asia/Karachi or Europe/London. Defaults to UTC.",
		),
});

const GetTimeOutput = z.object({
	time: z.string().describe("The current date and time, formatted for humans."),
	timezone: z.string().describe("The timezone the time was formatted in."),
	iso: z.string().describe("The same instant in ISO 8601 format (UTC)."),
});

/**
 * Build a fresh MCP server for one request.
 *
 * The factory must not reuse module-level state: an isolate serves many
 * requests, so anything shared here could leak one caller's data into
 * another caller's response.
 */
function createServer() {
	const server = new McpServer({
		name: "learn-mcp-step-01",
		version: "1.0.0",
	});

	server.registerTool(
		"greet",
		{
			description:
				"Return a friendly greeting for a person. Use this when the user asks to be greeted, says hello, or asks for a welcome message.",
			inputSchema: GreetInput,
			outputSchema: GreetOutput,
			annotations: { readOnlyHint: true },
		},
		async ({ name }) => {
			const greeting = `Hello, ${name}! Welcome to Stockroom.`;

			return {
				content: [{ type: "text", text: greeting }],
				structuredContent: { greeting },
			};
		},
	);

	server.registerTool(
		"get_time",
		{
			description:
				"Return the current date and time, optionally in a named timezone. Use this for any question about what time or date it is now.",
			inputSchema: GetTimeInput,
			outputSchema: GetTimeOutput,
			annotations: { readOnlyHint: true },
		},
		async ({ timezone }) => {
			// An unknown timezone makes Intl throw a RangeError, so validate it
			// and return a recoverable message instead of an opaque failure.
			const zone = timezone ?? "UTC";
			let formatted: string;

			try {
				formatted = new Intl.DateTimeFormat("en-GB", {
					dateStyle: "full",
					timeStyle: "long",
					timeZone: zone,
				}).format(new Date());
			} catch {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `I could not use "${zone}" as a timezone. Please use an IANA name such as Asia/Karachi.`,
						},
					],
				};
			}

			return {
				content: [{ type: "text", text: `${formatted} (${zone})` }],
				structuredContent: {
					time: formatted,
					timezone: zone,
					iso: new Date().toISOString(),
				},
			};
		},
	);

	return server;
}

// Created once per isolate, but it holds no request data: every call runs the
// factory above and gets its own server instance.
const handler = createMcpHandler(createServer);

export default {
	fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		return handler(request, env, ctx);
	},
} satisfies ExportedHandler<Env>;
