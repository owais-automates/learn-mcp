import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * DELIBERATELY BAD, FOR COMPARISON ONLY.
 *
 * This file is never imported by src/index.ts, so the tool is never offered to
 * a model. It exists so step 02's before/after comparison is concrete: vague
 * name, no description, one loose schema for four jobs, no annotations, and a
 * raw JSON error that reads like a crash.
 *
 * See TOOL-DESIGN.md for what the registered tools do differently.
 */

// Free text for everything: the model has to guess which verbs and which data
// shape the handler accepts, and a wrong guess fails deep inside the handler.
const ManageNotesInput = z.object({
	action: z.string(),
	data: z.string().optional(),
});

export function registerBadNotesTool(server: McpServer) {
	server.registerTool(
		"manage_notes",
		{
			// No description at all, so the model has nothing to choose by.
			inputSchema: ManageNotesInput,
			// No annotations either, so a host cannot tell a read from a delete.
		},
		async ({ action, data }) => {
			if (action === "list") {
				return {
					content: [{ type: "text", text: '{"error":"ERR_404"}' }],
				};
			}

			return {
				content: [
					{
						type: "text",
						text: JSON.stringify({ action, data, ok: true, notes: [] }),
					},
				],
			};
		},
	);
}
